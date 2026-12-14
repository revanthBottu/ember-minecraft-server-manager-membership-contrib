import { z } from 'zod';

// Public agent API used by playit-cloud's Minecraft plugin. Only send the
// agent key to the fixed HTTPS origin, never to redirects or the renderer.
const service = 'https://api.playit.gg';
const uuid = z.guid();
export const unspecifiedAgent = '00000000-0000-0000-0000-000000000000';
const tunnel = z.object({
  id: uuid,
  name: z.string().max(512),
  port_type: z.string(),
  port_count: z.number().int(),
  tunnel_type: z.string().nullish(),
});
const snapshot = z.object({
  agent_id: uuid.refine((id) => id !== unspecifiedAgent),
  permissions: z.object({
    is_self_managed: z.literal(true),
    has_premium: z.boolean(),
    account_status: z.enum(['guest', 'email-not-verified', 'verified']),
  }),
  tunnels: z
    .array(
      tunnel.extend({
        internal_id: z.union([
          z.number().int().nonnegative(),
          z.bigint().nonnegative().max(18446744073709551615n),
        ]),
        display_address: z.string().max(512),
        disabled_reason: z.string().nullish(),
      }),
    )
    .max(1024),
  pending: z.array(tunnel).max(1024),
});
export type AgentData = z.infer<typeof snapshot>;
export type Tunnel = AgentData['tunnels'][number];

export function joinAddress(value: string) {
  // Accept provider hostnames and optional non-default Minecraft ports only.
  const [host, port, extra] = value.split(':');
  if (
    extra !== undefined ||
    !host ||
    host.length > 253 ||
    !host.includes('.') ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
    !/^[a-z]{2,63}$/i.test(host.split('.').at(-1)!) ||
    (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535))
  )
    return;
  return value;
}
export function javaTunnel(t: Pick<Tunnel, 'tunnel_type' | 'port_type' | 'port_count'>) {
  return t.tunnel_type === 'minecraft-java' && t.port_type === 'tcp' && t.port_count === 1;
}

export class PlayitError extends Error {
  constructor(
    message: string,
    readonly kind: 'temporary' | 'validation' | 'account' | 'rejected' | 'invalid' = 'temporary',
  ) {
    super(message);
  }
}

const invalid = () =>
  new PlayitError('playit.gg returned an unexpected response. Try again or check your account.', 'invalid');
function providerError(status: unknown, data: unknown) {
  // Never surface an untrusted error string, raw response, key or claim code.
  const detail = data as { type?: unknown; message?: unknown } | null;
  const code = typeof data === 'string' ? data : detail?.message;
  if (status === 'error' && detail?.type === 'validation')
    return new PlayitError('playit.gg could not validate this tunnel request.', 'validation');
  switch (code) {
    case 'InvalidAgentKey':
    case 'InvalidSignature':
    case 'AgentNotSelfManaged':
    case 'AgentNotFound':
    case 'NoLongerValid':
    case 'AuthRequired':
    case 'InvalidAgentId':
      return new PlayitError(
        'The Ember agent is no longer linked. Disconnect and set up playit.gg again.',
        'account',
      );
    case 'CodeExpired':
    case 'InvalidCode':
    case 'CodeNotFound':
    case 'UserRejected':
      return new PlayitError(
        'This playit.gg approval expired or was declined. Start setup again.',
        'rejected',
      );
    case 'EmailMustBeVerified':
    case 'RequiresVerifiedAccount':
    case 'GuestAccountNotAllowed':
      return new PlayitError('Verify your email on playit.gg, then retry.', 'account');
    case 'AgentDisabledOverLimit':
    case 'RequiresPlayitPremium':
    case 'PortLimitReached':
    case 'AccountPortLimitReached':
    case 'PortAllocLimitReached':
    case 'TooManyTunnels':
      return new PlayitError(
        'Check your agent and tunnel limits on playit.gg. Free an unused allocation, then retry.',
        'account',
      );
    case 'AgentVersionTooOld':
    case 'UnknownPlayitVersion':
      return new PlayitError(
        'playit.gg requires an updated agent. Check for a newer version of Ember.',
        'account',
      );
    case 'DisabledByUser':
    case 'AccountBanned':
    case 'AccountNotAuthorized':
      return new PlayitError('This agent is disabled. Check the account on playit.gg.', 'account');
    default:
      if (status === 'fail' || detail?.type === 'auth')
        return new PlayitError(
          'playit.gg declined the request. Check account limits and agent settings, then retry.',
          'rejected',
        );
      return new PlayitError('playit.gg is temporarily unavailable. Retry in a moment.');
  }
}

type Endpoint =
  | '/claim/setup'
  | '/claim/exchange'
  | '/v1/agents/rundata'
  | '/v1/tunnels/list'
  | '/v1/tunnels/create'
  | '/tunnels/delete'
  | '/agents/routing/get'
  | '/proto/register';
export class PlayitApi {
  constructor(private request: typeof fetch = fetch) {}
  private async post(path: Endpoint, body: unknown, signal: AbortSignal, key?: string): Promise<unknown> {
    let payload: unknown;
    try {
      const result = await this.request(service + path, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(key ? { Authorization: 'Agent-Key ' + key } : {}),
        },
        body: JSON.stringify(body),
      });
      if (result.status === 429)
        throw new PlayitError('playit.gg is rate limiting requests. Wait a minute, then retry.');
      if (!result.body) throw invalid();
      const chunks: Buffer[] = [];
      let length = 0;
      const reader = result.body.getReader();
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.byteLength;
        if (length > 2 * 1024 * 1024) {
          await reader.cancel();
          throw invalid();
        }
        chunks.push(Buffer.from(item.value));
      }
      // Rust's internal tunnel IDs are u64. Keep their exact digits even above
      // Number.MAX_SAFE_INTEGER, including on the return trip to playitd.
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'), (k, v, ctx?: { source?: string }) =>
        k === 'internal_id' &&
        typeof v === 'number' &&
        !Number.isSafeInteger(v) &&
        ctx?.source &&
        /^\d{1,20}$/.test(ctx.source)
          ? BigInt(ctx.source)
          : v,
      );
      if (!result.ok && (payload as { status?: string })?.status === 'success') throw invalid();
    } catch (error) {
      if (error instanceof PlayitError) throw error;
      throw new PlayitError('Could not reach playit.gg. Check your internet connection and retry.');
    }
    signal.throwIfAborted();
    if (!payload || typeof payload !== 'object' || !('status' in payload) || !('data' in payload))
      throw invalid();
    if (path === '/tunnels/delete' && payload.status === 'fail' && payload.data === 'TunnelNotFound')
      return null;
    if (payload.status !== 'success') throw providerError(payload.status, payload.data);
    return payload.data;
  }
  async claim(code: string, version: string, signal: AbortSignal) {
    const state = await this.post(
      '/claim/setup',
      { code, agent_type: 'self-managed', version: ('Ember ' + version).slice(0, 64) },
      signal,
    );
    if (state === 'UserRejected') throw providerError('fail', state);
    if (state !== 'WaitingForUserVisit' && state !== 'WaitingForUser' && state !== 'UserAccepted')
      throw invalid();
    return state;
  }
  async exchange(code: string, signal: AbortSignal) {
    const parsed = z
      .object({ secret_key: z.string().regex(/^(?:[a-f0-9]{2}){16,256}$/i) })
      .safeParse(await this.post('/claim/exchange', { code }, signal));
    if (!parsed.success) throw invalid();
    return parsed.data.secret_key;
  }
  async data(key: string, signal: AbortSignal): Promise<AgentData> {
    const parsed = snapshot.safeParse(await this.post('/v1/agents/rundata', {}, signal, key));
    if (!parsed.success) throw invalid();
    return parsed.data;
  }
  // Some agent scopes only show their own tunnels. Never use an account-wide
  // listing to select a tunnel or its destination, only to count other ports.
  async accountPorts(key: string, signal: AbortSignal) {
    const data = z.object({
      tunnels: z.array(z.object({ id: uuid, port_count: z.number().int().positive() })).max(1024),
    }).safeParse(await this.post('/v1/tunnels/list', {}, signal, key));
    if (!data.success) throw invalid();
    return data.data.tunnels;
  }
  async create(key: string, agentId: string, name: string, signal: AbortSignal) {
    const protocol = { type: 'tunnel-type', details: 'minecraft-java' };
    const endpoint = { type: 'region', details: { region: 'global', port: null } };
    const common = {
      name,
      enabled: true,
      firewall_id: null,
      origin: { type: 'agent', data: { agent_id: agentId, config: { fields: [] } } },
    };
    // The official Minecraft plugin and older agent releases name these two fields
    // differently. Only retry an explicit schema rejection, never a timeout.
    const data = await this.post('/v1/tunnels/create', { ...common, protocol, endpoint }, signal, key).catch(
      (error) => {
        if (!(error instanceof PlayitError) || error.kind !== 'validation') throw error;
        return this.post('/v1/tunnels/create', { ...common, ports: protocol, alloc: endpoint }, signal, key);
      },
    );
    const parsed = z.object({ id: uuid }).safeParse(data);
    if (!parsed.success) throw invalid();
    return parsed.data.id;
  }
  async route(key: string, signal: AbortSignal) {
    const parsed = z
      .object({
        agent_id: uuid,
        targets4: z.array(z.ipv4()),
        targets6: z.array(z.ipv6()),
        disable_ip6: z.boolean(),
      })
      .safeParse(await this.post('/agents/routing/get', { agent_id: null }, signal, key));
    if (!parsed.success) throw invalid();
    return parsed.data;
  }
  async release(key: string, tunnelId: string, signal: AbortSignal) {
    if (!uuid.safeParse(tunnelId).success) throw invalid();
    await this.post('/tunnels/delete', { tunnel_id: tunnelId }, signal, key);
  }
  async register(key: string, request: unknown, signal: AbortSignal) {
    const socket = z
      .string()
      .max(90)
      .regex(/^[a-fA-F0-9.:\[\]]+:[0-9]{1,5}$/);
    const args = z
      .object({
        agent_version: z.null().optional(),
        proto_version: z.literal(2),
        platform: z.literal('windows'),
        version: z.object({
          variant_id: uuid,
          version_major: z.number().int(),
          version_minor: z.number().int(),
          version_patch: z.number().int(),
        }),
        client_addr: socket,
        tunnel_addr: socket,
      })
      .safeParse(request);
    if (!args.success) throw invalid();
    const parsed = z
      .object({ key: z.string().min(1).max(8192) })
      .safeParse(await this.post('/proto/register', args.data, signal, key));
    if (!parsed.success) throw invalid();
    return parsed.data;
  }
}
