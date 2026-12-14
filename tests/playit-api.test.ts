import { afterEach, describe, it, expect, vi } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { PlayitApi, joinAddress } from '../src/main/playit/api';
import { AgentGateway, GameRelay } from '../src/main/playit/relay';
import { validateCommand } from '../src/main/validation';

const ok = (data: unknown) => Response.json({ status: 'success', data });
const key = randomBytes(32).toString('hex'),
  agent_id = randomUUID(),
  id = randomUUID();
const signal = new AbortController().signal;
const permissions = {
  is_self_managed: true as const,
  account_status: 'verified' as const,
  has_premium: false,
};
const sample = {
  agent_id,
  permissions,
  pending: [],
  notices: [],
  tunnels: [
    {
      name: 'public',
      id,
      internal_id: 77,
      display_address: 'games.example.org:12345',
      port_count: 1,
      port_type: 'tcp',
      tunnel_type: 'minecraft-java',
      disabled_reason: null,
      agent_config: { fields: [{ name: 'local_ip', value: '192.0.2.4' }] },
    },
  ],
};
let gateway: AgentGateway | undefined;
afterEach(() => {
  gateway?.close();
  gateway = undefined;
});

describe('playit.gg provider boundaries', () => {
  it('uses self-managed browser approval and transmits the key only after exchange', async () => {
    const requests: Request[] = [];
    const api = new PlayitApi(async (url, opts) => {
      const req = new Request(url, opts);
      requests.push(req);
      if (requests.length === 1) return ok('WaitingForUserVisit');
      if (requests.length === 2) return ok({ secret_key: key });
      return ok(sample);
    });
    const code = randomBytes(8).toString('hex');
    await expect(api.claim(code, '0.2.0', signal)).resolves.toBe('WaitingForUserVisit');
    const result = await api.exchange(code, signal);
    expect((await api.data(result, signal)).tunnels[0]).not.toHaveProperty('agent_config');
    expect(requests.map((r) => r.url)).toEqual(
      ['/claim/setup', '/claim/exchange', '/v1/agents/rundata'].map((p) => 'https://api.playit.gg' + p),
    );
    expect(requests.every((r) => r.redirect === 'error' && r.method === 'POST')).toBe(true);
    expect(await requests[0].json()).toEqual({ code, agent_type: 'self-managed', version: 'Ember 0.2.0' });
    expect(requests.slice(0, 2).every((req) => !req.headers.has('authorization'))).toBe(true);
    expect(requests[2].headers.get('authorization') === 'Agent-Key ' + key).toBe(true);
  });
  it('supports the agent schema only after provider schema rejection', async () => {
    const bodies: unknown[] = [];
    const api = new PlayitApi(async (_, req) => {
      bodies.push(JSON.parse(String(req?.body)));
      if (bodies.length === 1)
        return Response.json(
          { status: 'error', data: { type: 'validation', message: 'missing field' } },
          { status: 400 },
        );
      return ok({ id });
    });
    await expect(api.create(key, agent_id, 'Ember', signal)).resolves.toBe(id);
    const game = { type: 'tunnel-type', details: 'minecraft-java' },
      endpoint = { type: 'region', details: { region: 'global', port: null } };
    const common = {
      name: 'Ember',
      enabled: true,
      origin: { type: 'agent', data: { agent_id, config: { fields: [] } } },
      firewall_id: null,
    };
    expect(bodies).toEqual([
      { ...common, protocol: game, endpoint },
      { ...common, ports: game, alloc: endpoint },
    ]);
  });
  it('never repeats creation on a transport failure and redacts raw error details', async () => {
    const request = vi.fn(async () => {
      throw new Error(key);
    });
    const api = new PlayitApi(request);
    await expect(api.create(key, agent_id, 'Ember', signal)).rejects.toThrow('Could not reach');
    expect(request).toHaveBeenCalledOnce();
  });
  it.each([
    ['fail', 'RequiresVerifiedAccount', 'Verify your email'],
    ['fail', 'RequiresPlayitPremium', 'limits'],
    ['error', { type: 'auth', message: 'InvalidAgentKey' }, 'no longer linked'],
    ['error', { type: 'validation', message: key }, 'validate'],
    ['error', { type: 'internal', message: key }, 'temporarily'],
  ])('maps %s to a safe user-facing error', async (status, data, part) => {
    const api = new PlayitApi(async () => Response.json({ status, data }));
    const err = await api.data(key, signal).catch((e) => e);
    expect(err.message).toContain(part);
    expect(err.message.includes(key)).toBe(false);
  });
  it('rejects an assignable agent, malformed responses and unexpected external targets', async () => {
    for (const data of [
      { ...sample, permissions: { ...permissions, is_self_managed: false } },
      {},
      { agent_id },
    ])
      await expect(new PlayitApi(async () => ok(data)).data(key, signal)).rejects.toThrow('unexpected');
    for (const address of [
      'http://example.org',
      'localhost',
      '0.0.0.0:25565',
      'test.test:1:2',
      'host.example:0',
      'host.example:65536',
      'host.example\n',
      'host.example/%20',
      'x@y.gg',
      'evil..test',
    ])
      expect(joinAddress(address)).toBeUndefined();
    expect(joinAddress('survival.example.org')).toBe('survival.example.org');
    expect(joinAddress('game.example.org:25565')).toBe('game.example.org:25565');
  });
  it('does not accept renderer-controlled destinations, URLs, IDs or credentials', () => {
    expect(validateCommand('playit.share', { id, enabled: true })).toEqual({ id, enabled: true });
    for (const [method, value] of [
      ['playit.share', { id, enabled: true, port: 80 }],
      ['playit.share', { id, enabled: 'true' }],
      ['playit.share', { id, enabled: false, slotId: randomUUID() }],
      ['playit.reserve', { count: 10 }],
      ['playit.importSlot', { candidateId: randomUUID(), origin: 'localhost:9000' }],
      ['playit.releaseSlot', { slotId: 'auto' }],
      ['playit.releaseSlot', { slotId: randomUUID(), tunnelId: randomUUID() }],
      ['server.launch', { id, port: 1023, tunnel: 'private' }],
      ['server.launch', { id, port: 65536, tunnel: 'auto' }],
      ['server.launch', { id, port: 25565, tunnel: '127.0.0.1:80' }],
      ['server.launch', { id, port: 25565, tunnel: 'auto', ip: '0.0.0.0' }],
      ['playit.setup', { url: 'https://example.org' }],
      ['playit.reopen', { code: 'abc' }],
      ['playit.release', { id, tunnelId: randomUUID() }],
      ['playit.defaults', { autoShareNew: 1 }],
      ['playit.manage', { agent_id }],
      ['playit.disconnect', { key }],
      ['playit.delete', undefined],
    ] as const)
      expect(() => validateCommand(method, value)).toThrow();
  });
  it('limits clipboard writes to join addresses and bounded logs and has no read command', () => {
    for (const text of [
      'localhost:25565',
      '127.0.0.1:65535',
      '[2001:db8::42]:25672',
      'friends.example.org',
      'play.example.org:34567',
    ])
      expect(validateCommand('app.copy', { kind: 'address', text })).toEqual({ kind: 'address', text });
    for (const text of [
      'localhost',
      'a.example.org:65536',
      '256.0.0.1:34567',
      '[beef]:123',
      'friends.example.org\nother',
      'https://friends.example.org',
      'server.example.org\0',
    ])
      expect(() => validateCommand('app.copy', { kind: 'address', text })).toThrow();
    for (const text of ['', 'a\0b', 'x'.repeat(8388609)])
      expect(() => validateCommand('app.copy', { kind: 'logs', text })).toThrow();
    expect(() => validateCommand('app.paste', undefined)).toThrow();
    expect(() =>
      validateCommand('app.copy', { kind: 'address', text: 'friends.example.org', html: 'markup' }),
    ).toThrow();
  });
  it('isolates the real key, preserves 64-bit IDs and injects only Ember-selected loopback origins', async () => {
    const large = '18446744073709551613';
    const api = new PlayitApi(
      async () =>
        new Response(
          JSON.stringify({ status: 'success', data: sample }).replace(
            '"internal_id":77',
            '"internal_id":' + large,
          ),
        ),
    );
    const tunnel = (await api.data(key, signal)).tunnels[0];
    gateway = new AgentGateway({
      api,
      key,
      agentId: agent_id,
      permissions,
      selected: () => [{ tunnel, port: 42542 }],
      onError: () => {},
    });
    const base = await gateway.open();
    const post = (path: string, token?: string, origin?: string) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          Authorization: 'Agent-Key ' + token,
          ...(origin ? { Origin: origin } : {}),
        },
        body: '{}',
      });
    for (const secret of [undefined, key, randomBytes(32).toString('hex')])
      expect((await post('/v1/agents/rundata', secret)).status).toBe(403);
    expect((await post('/v1/agents/rundata', gateway.token, 'https://example.org')).status).toBe(403);
    for (const endpoint of ['/tunnels/delete', '/login/guest', '/v1/tunnels/create', '/v1/agents/rundata?x'])
      expect((await post(endpoint, gateway.token)).status).toBe(404);
    const body = await (await post('/v1/agents/rundata', gateway.token)).text();
    expect(body).toContain('"internal_id":' + large);
    expect(body.includes(key) || body.includes(gateway.token)).toBe(false);
    expect(body).not.toContain('192.0.2.4');
    expect(JSON.parse(body).data.tunnels[0].agent_config.fields).toEqual([
      { name: 'local_ip', value: '127.0.0.1' },
      { name: 'local_port', value: '42542' },
    ]);
  });
  it('accepts a shared routing response but never a nil agent identity or a different agent', async () => {
    const nil = '00000000-0000-0000-0000-000000000000';
    let routeId: string = nil;
    const api = new PlayitApi(async (url) =>
      new URL(String(url)).pathname === '/v1/agents/rundata'
        ? ok({ ...sample, agent_id: nil })
        : ok({ agent_id: routeId, targets4: ['192.0.2.3'], targets6: [], disable_ip6: false }),
    );
    await expect(api.data(key, signal)).rejects.toThrow('unexpected');
    const onError = vi.fn();
    gateway = new AgentGateway({ api, key, agentId: agent_id, permissions, selected: () => [], onError });
    const base = await gateway.open();
    const getRoute = () =>
      fetch(base + '/agents/routing/get', {
        method: 'POST',
        body: '{}',
        headers: { Authorization: 'Agent-Key ' + gateway!.token },
      });
    const shared = await getRoute();
    expect(shared.ok).toBe(true);
    expect((await shared.json()).data.targets4).toEqual(['192.0.2.3']);
    expect(onError).not.toHaveBeenCalled();
    routeId = randomUUID();
    expect((await getRoute()).status).toBe(502);
    expect(onError).toHaveBeenCalledOnce();
  });
  it('restricts registration and routing to the two daemon requests', async () => {
    const paths: string[] = [];
    const reply = randomBytes(32).toString('hex');
    const api = new PlayitApi(async (url) => {
      paths.push(new URL(String(url)).pathname);
      return paths.length === 1
        ? ok({ agent_id, targets4: ['192.0.2.1'], targets6: [], disable_ip6: false })
        : ok({ key: reply });
    });
    gateway = new AgentGateway({
      api,
      key,
      agentId: agent_id,
      permissions,
      selected: () => [],
      onError: () => {},
    });
    const base = await gateway.open();
    const post = (path: string, obj: unknown) =>
      fetch(base + path, {
        method: 'POST',
        headers: { Authorization: 'Agent-Key ' + gateway!.token },
        body: JSON.stringify(obj),
      });
    const route = await (await post('/agents/routing/get', {})).json();
    expect(route.data.agent_id).toBe(agent_id);
    expect((await post('/proto/register', { url: 'https://example.org' })).status).toBe(502);
    const res = await post('/proto/register', {
      agent_version: null,
      proto_version: 2,
      platform: 'windows',
      client_addr: '192.0.2.4:41222',
      tunnel_addr: '192.0.2.1:5525',
      version: { variant_id: randomUUID(), version_major: 2, version_minor: 1, version_patch: 0 },
    });
    expect((await res.json()).data.key === reply).toBe(true);
    expect(paths).toEqual(['/agents/routing/get', '/proto/register']);
  });
  it('retains distinct player loopback sources and closes active connections on demand', async () => {
    const relay = new GameRelay();
    const echo = createServer((s) => {
      s.on('error', () => {});
      s.pipe(s);
    });
    echo.listen(0, '127.0.0.1');
    await once(echo, 'listening');
    try {
      const { port } = echo.address() as { port: number };
      await relay.open(signal);
      const closed = createConnection({ host: '127.0.0.1', port: relay.port });
      await once(closed, 'close');
      relay.allow(port);
      const accepted = once(echo, 'connection');
      const c = createConnection({ host: '127.0.0.1', port: relay.port, localAddress: '127.25.0.99' });
      const msg = once(c, 'data');
      c.write('ping');
      expect((await msg)[0].toString()).toBe('ping');
      expect((await accepted)[0].remoteAddress).toBe('127.25.0.99');
      const end = once(c, 'close');
      relay.block();
      await end;
    } finally {
      relay.close();
      echo.close();
    }
  });
});
