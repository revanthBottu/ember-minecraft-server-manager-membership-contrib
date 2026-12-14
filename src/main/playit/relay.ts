import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer, createConnection, isIPv4, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import { type AgentData, type Tunnel, PlayitApi, PlayitError, unspecifiedAgent } from './api';

const host = '127.0.0.1';
async function listen(listener: Server, signal: AbortSignal) {
  signal.throwIfAborted();
  listener.listen({ host, port: 0, exclusive: true });
  try {
    await once(listener, 'listening', { signal });
  } catch (error) {
    listener.close();
    throw error;
  }
  const address = listener.address();
  if (!address || typeof address === 'string' || address.address !== host)
    throw new Error('Loopback bind failed.');
  return address.port;
}

// Each route has its own revocable listener. Keep its ephemeral port reserved
// until this daemon exits so an old routing table can never hit a new service.
export class GameRelay {
  private listener = createServer((socket) => this.accept(socket));
  private sockets = new Set<Socket>();
  private target?: number;
  port = 0;
  async open(signal: AbortSignal) {
    this.listener.maxConnections = 1024;
    this.port = await listen(this.listener, signal);
    this.listener.on('error', () => this.block());
  }
  allow(port: number) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === this.port)
      throw new Error('Invalid Minecraft server port.');
    if (this.target !== port) this.block();
    this.target = port;
  }
  block() {
    this.target = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }
  close() {
    this.block();
    this.listener.close();
  }
  private accept(client: Socket) {
    const source = client.remoteAddress;
    // playitd assigns distinct IPv4 loopback addresses to remote players.
    if (!this.target || !source || !isIPv4(source) || !source.startsWith('127.')) {
      client.destroy();
      return;
    }
    const game = createConnection({ host, port: this.target, localAddress: source });
    const end = () => {
      this.sockets.delete(game);
      this.sockets.delete(client);
      client.destroy();
      game.destroy();
    };
    for (const socket of [game, client]) {
      this.sockets.add(socket);
      socket.setNoDelay(true);
      socket.on('error', end).once('close', end);
    }
    game.setTimeout(10_000, end);
    game.once('connect', () => game.setTimeout(0));
    client.pipe(game).pipe(client);
  }
}

type Selected = { tunnel: Tunnel; port: number };
interface GatewayOptions {
  api: PlayitApi;
  key: string;
  agentId: string;
  permissions: AgentData['permissions'];
  selected: () => Selected[];
  onError: (err: PlayitError) => void;
}

// Use playitd's API_BASE option to give it a session-limited view of Ember's
// self-managed agent. Neither the account key nor arbitrary upstream origins
// reach playitd. It can only register, get routes and read approved mappings.
export class AgentGateway {
  readonly token = randomBytes(32).toString('hex');
  private abort = new AbortController();
  private server = createHttpServer(
    { maxHeaderSize: 4096, requestTimeout: 6000, headersTimeout: 5000 },
    (req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
    },
  );
  private origin = '';
  constructor(private opts: GatewayOptions) {}
  async open() {
    this.server.maxConnections = 12;
    const port = await listen(this.server, this.abort.signal);
    this.origin = host + ':' + port;
    return 'http://' + this.origin;
  }
  close() {
    this.abort.abort();
    this.server.close();
    this.server.closeAllConnections();
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const { api, key, agentId, permissions } = this.opts;
    const { signal } = this.abort;
    const auth = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Agent-Key ' + this.token);
    if (
      signal.aborted ||
      req.method !== 'POST' ||
      req.headers.host !== this.origin ||
      req.headers.origin ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      res.writeHead(403).end();
      return;
    }
    const raw: Buffer[] = [];
    let length = 0;
    for await (const part of req) {
      length += part.length;
      if (length > 4096) {
        res.writeHead(413).end();
        return;
      }
      raw.push(part);
    }
    let data;
    try {
      switch (req.url) {
        case '/v1/agents/rundata':
          data = {
            agent_id: agentId,
            permissions,
            notices: [],
            pending: [],
            tunnels: this.opts.selected().map(({ tunnel, port }) => ({
              ...tunnel,
              tunnel_type_display: 'Minecraft Java',
              disabled_reason: null,
              agent_config: {
                fields: [
                  { name: 'local_ip', value: host },
                  { name: 'local_port', value: String(port) },
                ],
              },
            })),
          };
          break;
        case '/agents/routing/get':
          data = await api.route(key, signal);
          // playit.gg can return shared relay endpoints with a nil UUID.
          // Identity is established by the authenticated agent run data.
          if (data.agent_id !== unspecifiedAgent && data.agent_id !== agentId)
            throw new PlayitError(
              'playit.gg returned a different agent. Reconnect from Settings.',
              'account',
            );
          break;
        case '/proto/register':
          data = await api.register(key, JSON.parse(Buffer.concat(raw).toString('utf8')), signal);
          break;
        default:
          res.writeHead(404).end();
          return;
      }
    } catch (error) {
      if (!signal.aborted && error instanceof PlayitError) this.opts.onError(error);
      throw error;
    }
    signal.throwIfAborted();
    const body = JSON.stringify({ status: 'success', data }, (_, value) =>
      typeof value === 'bigint'
        ? (JSON as JSON & { rawJSON: (s: string) => unknown }).rawJSON(String(value))
        : value,
    );
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
  }
}
