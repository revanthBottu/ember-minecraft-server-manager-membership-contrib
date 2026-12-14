import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PlayitStatus, ServerRecord } from '../src/shared/types';
import { PlayitManager } from '../src/main/playit/manager';
import { Store } from '../src/main/store';
import type { Daemon } from '../src/main/playit/session';

const token = () => randomBytes(32).toString('hex');
const ok = (data: unknown) => Response.json({ status: 'success', data });
const wait = (fn: () => void) => vi.waitFor(fn, { interval: 15, timeout: 6500 });
type RecordData = {
  id: string;
  name: string;
  display_address: string;
  internal_id: number;
  port_count: number;
  port_type: string;
  tunnel_type: string;
  disabled_reason: string | null;
};
class Fixture {
  key: string | undefined = token();
  agent = randomUUID();
  requests: string[] = [];
  events: PlayitStatus[] = [];
  opens: string[] = [];
  tunnels: RecordData[] = [];
  state = 'UserAccepted';
  installs = 0;
  starts = 0;
  stops = 0;
  exchange = token();
  linked = true;
  createError?: string;
  loseReply = false;
  offline = false;
  browserFailure = false;
  installFailure = false;
  held?: Promise<void>;
  connection?: { base: string; token: string; listener: Parameters<Daemon['start']>[2] };
  provider: typeof fetch = async (url, opts) => {
    const req = new Request(url, opts);
    const endpoint = new URL(req.url).pathname;
    this.requests.push(endpoint);
    const input = (await req.json()) as { name: string; tunnel_id: string };
    if (endpoint === '/claim/setup') {
      await this.held;
      return ok(this.state);
    }
    if (endpoint === '/claim/exchange') return ok({ secret_key: this.exchange });
    if (!this.key || req.headers.get('Authorization') !== 'Agent-Key ' + this.key)
      throw new Error('Wrong agent');
    if (this.offline) throw new Error('Temporary outage');
    if (endpoint === '/v1/agents/rundata')
      return ok({
        agent_id: this.agent,
        permissions: { is_self_managed: this.linked, account_status: 'verified', has_premium: false },
        tunnels: this.tunnels,
        pending: [],
      });
    if (endpoint === '/v1/tunnels/create') {
      if (this.createError) return Response.json({ status: 'fail', data: this.createError });
      const id = randomUUID();
      this.tunnels.push({
        name: input.name,
        id,
        internal_id: this.tunnels.length + 12,
        port_type: 'tcp',
        port_count: 1,
        display_address: 'world-' + this.tunnels.length + '.example.org',
        tunnel_type: 'minecraft-java',
        disabled_reason: null,
      });
      if (this.loseReply) throw Error('Timeout');
      return ok({ id });
    }
    if (endpoint === '/tunnels/delete') {
      const index = this.tunnels.findIndex((t) => t.id === input.tunnel_id);
      if (index < 0) return Response.json({ status: 'fail', data: 'TunnelNotFound' });
      this.tunnels.splice(index, 1);
      return ok(null);
    }
    throw new Error('Unexpected endpoint');
  };
  daemon: Daemon = {
    install: async () => {
      this.installs++;
      if (this.installFailure) throw new Error(this.exchange);
    },
    start: async (base, token, listener) => {
      this.starts++;
      this.connection = { base, token, listener };
    },
    stop: async () => {
      this.stops++;
      this.connection = undefined;
    },
  };
  async poll() {
    const current = this.connection!;
    const res = await fetch(current.base + '/v1/agents/rundata', {
      method: 'POST',
      headers: { Authorization: 'Agent-Key ' + current.token },
      body: '{}',
    });
    const result = (await res.json()) as {
      data: { tunnels: { id: string; agent_config: { fields: { name: string; value: string }[] } }[] };
    };
    return result.data.tunnels.map((t) => ({
      id: t.id,
      destination: '127.0.0.1:' + t.agent_config.fields.find((f) => f.name === 'local_port')!.value,
    }));
  }
  // The daemon is already running before the first game is ready. Wait for
  // the gateway's actual routing table, independently of the child lifecycle.
  async routes(count: number) {
    return vi.waitFor(
      async () => {
        expect(this.connection !== undefined).toBe(true);
        const routes = await this.poll();
        expect(routes).toHaveLength(count);
        return routes;
      },
      { interval: 15, timeout: 6500 },
    );
  }
}
let root: string, store: Store, manager: PlayitManager, f: Fixture;
function open() {
  return new PlayitManager(
    {
      root,
      store,
      version: '0.2.0',
      getKey: () => f.key,
      saveKey: (value) => {
        f.key = value;
      },
      open: async (url) => {
        f.opens.push(url);
        if (f.browserFailure) throw new Error(url);
      },
      running: (id) => store.server(id).status === 'running',
      publish: (data) => f.events.push(data),
    },
    { fetch: f.provider, daemon: f.daemon },
  );
}
function server(port = 25565) {
  const s: ServerRecord = {
    id: randomUUID(),
    name: 'Private world name',
    port,
    kind: 'vanilla',
    minecraftVersion: '1.21.1',
    directory: root,
    eulaAccepted: true,
    runtimeVerified: false,
    status: 'stopped',
    maxMemory: 1024,
    minMemory: 512,
    jvmArgs: [],
    createdAt: new Date().toISOString(),
  };
  store.put('server', s.id, s);
  return s;
}
function change(s: ServerRecord, status: ServerRecord['status']) {
  s.status = status;
  store.put('server', s.id, s);
  manager.changed(s);
}
function run(s: ServerRecord, props: Record<string, string> = {}) {
  manager.beforeStart(s, {
    'server-ip': '127.0.0.1',
    'server-port': String(s.port),
    'online-mode': 'true',
    ...props,
  });
  s.runtimeVerified = true;
  change(s, 'running');
}
const view = (s: ServerRecord) => manager.status().servers.find((row) => row.serverId === s.id)!;
beforeEach(async () => {
  const parent = path.resolve('.local/playit/unit');
  await fs.mkdir(parent, { recursive: true });
  root = await fs.mkdtemp(path.join(parent, 'manager-'));
  store = await Store.open(root);
  f = new Fixture();
  manager = open();
});
afterEach(async () => {
  await manager.shutdown();
  store.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe('playit.gg setup', () => {
  it('opens only the generated claim, supports reopening and never leaves keys or claim codes in events or SQLite', async () => {
    f.key = undefined;
    f.state = 'WaitingForUserVisit';
    manager.setup();
    manager.setup();
    await wait(() => expect(f.opens.length).toBe(1));
    expect(manager.status().state).toBe('claiming');
    expect(f.starts).toBe(0);
    await manager.reopen();
    expect(f.opens[1] === f.opens[0] && /^https:\/\/playit\.gg\/claim\/[a-f\d]{16}$/.test(f.opens[0])).toBe(
      true,
    );
    expect(f.installs).toBe(1);
    f.state = 'UserAccepted';
    await wait(() => expect(manager.status().linked).toBe(true));
    expect(f.key === f.exchange).toBe(true);
    const idle = await f.routes(0);
    expect(f.starts).toBe(1);
    expect(manager.status()).toMatchObject({ linked: true, agent: 'connecting', servers: [] });
    f.connection!.listener(true, undefined, idle);
    expect(manager.status()).toMatchObject({ linked: true, agent: 'online', servers: [] });
    expect(f.events.at(-1)?.agent).toBe('online');
    expect(f.requests).not.toContain('/v1/tunnels/create');
    const disk = await fs.readFile(path.join(root, 'state.sqlite'));
    for (const value of [f.exchange, f.opens[0].split('/').pop()!]) {
      expect(JSON.stringify(f.events).includes(value) || disk.includes(value)).toBe(false);
    }
    await manager.manage();
    expect(f.opens.at(-1)).toBe('https://playit.gg/account/tunnels');
  });
  it('cancel during a pending approval prevents a late exchange', async () => {
    f.key = undefined;
    let complete!: () => void;
    f.held = new Promise<void>((resolve) => {
      complete = resolve;
    });
    manager.setup();
    await wait(() => expect(f.requests.length).toBe(1));
    manager.cancel();
    complete();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(f.key).toBeUndefined();
    expect(f.requests).toEqual(['/claim/setup']);
    expect(manager.status().state).toBe('disconnected');
    expect(manager.status().agent).toBe('offline');
    expect(f.starts).toBe(0);
    await expect(manager.reopen()).rejects.toThrow('setup');
  });
  it.each(['browser', 'download', 'rejection'])('safely handles %s errors and can retry', async (failure) => {
    f.key = undefined;
    f.browserFailure = failure === 'browser';
    f.installFailure = failure === 'download';
    f.state = failure === 'rejection' ? 'UserRejected' : 'WaitingForUserVisit';
    manager.setup();
    await wait(() => expect(manager.status().state).toBe('error'));
    const events = JSON.stringify(f.events);
    expect(events.includes(f.exchange) || events.includes('/claim/')).toBe(false);
    expect(f.key).toBeUndefined();
    f.state = 'UserAccepted';
    f.browserFailure = f.installFailure = false;
    manager.retry();
    await wait(() => expect(manager.status().state).toBe('linked'));
  });
  it('does not allow implicit public defaults without a linked account', () => {
    f.key = undefined;
    expect(() => manager.defaults(true)).toThrow();
    const a = server();
    manager.setShare(a.id, true);
    run(a);
    expect(view(a).state).toBe('waiting');
    expect(f.requests).toEqual([]);
  });
});

describe('playit.gg idle agent lifecycle', () => {
  it('leaves an unlinked profile offline without installing, calling the provider or opening a browser', async () => {
    f.key = undefined;
    manager.initialize();
    await manager.shutdown();
    expect(manager.status()).toMatchObject({ linked: false, agent: 'offline' });
    expect(f.installs).toBe(0);
    expect(f.starts).toBe(0);
    expect(f.requests).toEqual([]);
    expect(f.opens).toEqual([]);
  });
  it('connects a saved link on launch without any games, ignores other tunnels and stops on quit', async () => {
    f.tunnels.push({
      id: randomUUID(),
      name: 'Unrelated',
      internal_id: 80,
      port_type: 'tcp',
      port_count: 1,
      display_address: 'unrelated.example.org',
      tunnel_type: 'minecraft-java',
      disabled_reason: null,
    });
    manager.initialize();
    const idle = await f.routes(0);
    expect(f.starts).toBe(1);
    expect(manager.status().agent).toBe('connecting');
    const old = f.connection!.listener;
    old(true, undefined, idle);
    expect(manager.status()).toMatchObject({ linked: true, agent: 'online', servers: [] });
    expect(f.requests).toEqual(['/v1/agents/rundata']);
    expect(f.opens).toEqual([]);
    await manager.shutdown();
    expect(f.stops).toBe(1);
    expect(f.connection === undefined).toBe(true);
    const updates = f.events.length;
    old(true, undefined, []);
    expect(f.events).toHaveLength(updates);
  });
  it('keeps a verified but private game inaccessible through connection changes and late callbacks', async () => {
    const s = server();
    run(s);
    manager.initialize();
    const idle = await f.routes(0);
    const report = f.connection!.listener;
    report(true, undefined, idle);
    expect(manager.status().agent).toBe('online');
    expect(view(s)).toMatchObject({ enabled: false, state: 'private' });
    report(false);
    expect(manager.status()).toMatchObject({ linked: true, agent: 'connecting' });
    report(true, undefined, idle);
    expect(manager.status().agent).toBe('online');
    expect(await f.poll()).toEqual([]);
    expect(f.starts).toBe(1);
    expect(f.tunnels).toEqual([]);
    await manager.disconnect();
    report(true, undefined, idle);
    expect(manager.status()).toMatchObject({ linked: false, agent: 'offline' });
    expect(view(s)).toMatchObject({ enabled: false, state: 'private' });
    expect(f.stops).toBe(1);
    expect(store.server(s.id).status).toBe('running');
  });
  it('can retry a provider outage and restart a failed idle agent without another approval', async () => {
    f.offline = true;
    manager.initialize();
    await wait(() => expect(manager.status().state).toBe('error'));
    expect(manager.status()).toMatchObject({ linked: true, agent: 'offline' });
    expect(f.starts).toBe(0);
    f.offline = false;
    manager.retry();
    await f.routes(0);
    const old = f.connection!.listener;
    old(true, undefined, []);
    expect(manager.status().agent).toBe('online');
    old(false, f.exchange);
    await wait(() => expect(f.stops).toBe(1));
    expect(manager.status()).toMatchObject({ linked: true, agent: 'offline', state: 'error' });
    expect(JSON.stringify(f.events).includes(f.exchange)).toBe(false);
    manager.retry();
    await wait(() => expect(f.starts).toBe(2));
    old(true, undefined, []);
    expect(manager.status().agent).toBe('connecting');
    f.connection!.listener(true, undefined, await f.routes(0));
    expect(manager.status()).toMatchObject({ linked: true, agent: 'online', state: 'linked' });
    expect(f.requests.every((path) => path === '/v1/agents/rundata')).toBe(true);
    expect(f.opens).toEqual([]);
  });
});

describe('per-server sharing and cleanup', () => {
  it('leaves existing servers, imported content and opt-outs private and remembers a selected default', async () => {
    const existing = server();
    manager.defaults(true);
    const cases = [
      [{}, true],
      [{ playit: false }, false],
      [{ provider: 'modrinth' as const }, true],
      [{ localArchive: 'local.zip' }, false],
      [{ kind: 'custom' as const }, false],
      [{ customJar: 'local.jar' }, false],
      [{ localArchive: 'local.zip', playit: true }, true],
    ] as const;
    for (const [input, enabled] of cases) {
      const s = server();
      change(s, 'installing');
      manager.created(s, { name: s.name, kind: s.kind, minecraftVersion: s.minecraftVersion, ...input });
      expect(view(s).enabled).toBe(enabled);
    }
    expect(view(existing).enabled).toBe(false);
    await manager.shutdown();
    manager = open();
    expect(manager.status().autoShareNew).toBe(true);
    expect(manager.status().servers.filter((s) => s.enabled)).toHaveLength(3);
    expect(f.requests).toEqual([]);
    await manager.disconnect();
    expect(manager.status().autoShareNew).toBe(false);
    expect(manager.status().servers.every((s) => !s.enabled)).toBe(true);
  });
  it('reserves on installation, never exposes an unverified launch, and ignores stale agent status', async () => {
    const s = server();
    change(s, 'installing');
    manager.created(s, { ...s, playit: true });
    change(s, 'awaiting-eula');
    await wait(() => expect(f.tunnels.length).toBe(1));
    expect(f.tunnels[0].name.includes(s.name)).toBe(false);
    manager.retry();
    await wait(() => expect(view(s).address).toBe('world-0.example.org'));
    const idle = await f.routes(0);
    f.connection!.listener(true, undefined, idle);
    expect(manager.status().agent).toBe('online');
    change(s, 'starting');
    expect(view(s).state).toBe('waiting');
    expect(await f.poll()).toEqual([]);
    run(s);
    const active = await f.routes(1),
      old = f.connection!;
    expect(view(s).state).toBe('connecting');
    old.listener(true, undefined, [{ id: active[0].id, destination: '127.0.0.1:1' }]);
    expect(view(s).state).toBe('connecting');
    old.listener(true, undefined, active);
    expect(view(s).state).toBe('ready');
    change(s, 'stopping');
    expect(f.stops).toBe(0);
    expect(await f.poll()).toEqual([]);
    old.listener(true, undefined, active);
    expect(view(s).state).toBe('waiting');
    expect(manager.status().agent).toBe('online');
    expect(await f.poll()).toEqual([]);
    expect(f.tunnels.length).toBe(1);
  });
  it('withdraws the last route immediately without logging the idle agent out', async () => {
    const s = server();
    run(s);
    manager.setShare(s.id, true);
    const active = await f.routes(1);
    const report = f.connection!.listener;
    report(true, undefined, active);
    expect(view(s).state).toBe('ready');
    manager.setShare(s.id, false);
    expect(view(s)).toMatchObject({ enabled: false, reserved: true, state: 'private' });
    expect(await f.poll()).toEqual([]);
    report(true, undefined, active);
    expect(await f.poll()).toEqual([]);
    expect(manager.status().agent).toBe('online');
    expect(store.server(s.id).status).toBe('running');
    expect(f.starts).toBe(1);
    expect(f.stops).toBe(0);
    report(true, undefined, []);
    manager.setShare(s.id, true);
    const restored = await f.routes(1);
    expect(restored[0].id).toBe(active[0].id);
    expect(view(s).state).toBe('connecting');
    report(true, undefined, restored);
    expect(view(s).state).toBe('ready');
    expect(f.starts).toBe(1);
    expect(f.tunnels).toHaveLength(1);
  });
  it.each<[string, string]>([
    ['server-ip', ''],
    ['online-mode', 'false'],
    ['server-ip', '0.0.0.0'],
    ['server-port', '29001'],
  ])('blocks unsafe or mismatched launch properties %s=%s', async (key, value) => {
    const s = server();
    run(s, { [key]: value });
    manager.setShare(s.id, true);
    expect(view(s).state).toBe('error');
    await f.routes(0);
    expect(f.starts).toBe(1);
    expect(view(s).state).toBe('error');
  });
  it('requires EULA consent even for a verified game, but supports a verified Velocity proxy separately', async () => {
    const game = server(),
      proxy = server(25577);
    game.eulaAccepted = false;
    proxy.eulaAccepted = false;
    proxy.kind = 'velocity';
    for (const s of [game, proxy]) {
      manager.setShare(s.id, true);
      run(s);
    }
    await wait(() => expect(f.tunnels.length).toBe(2));
    manager.retry();
    const routes = await f.routes(1);
    f.connection!.listener(true, undefined, routes);
    expect(view(proxy).state).toBe('ready');
    expect(view(game).state).toBe('error');
  });
  it('shares only selected Minecraft tunnels, keeps the other server up and revokes both on disconnect', async () => {
    const a = server(),
      b = server(25566);
    for (const s of [a, b]) {
      run(s);
      manager.setShare(s.id, true);
    }
    await wait(() => expect(f.tunnels).toHaveLength(2));
    f.tunnels.push({ ...f.tunnels[0], id: randomUUID(), name: 'unrelated', internal_id: 100 });
    manager.retry();
    const routes = await f.routes(2);
    expect(routes[0].destination).not.toBe(routes[1].destination);
    const listener = f.connection!.listener;
    listener(true, undefined, routes);
    expect(view(a).state).toBe('ready');
    expect(view(b).state).toBe('ready');
    manager.setShare(a.id, false);
    expect(view(a)).toMatchObject({ state: 'private', reserved: true });
    expect(view(b).state).toBe('ready');
    expect(await f.poll()).toHaveLength(1);
    manager.setShare(a.id, true);
    await wait(() => expect(view(a).state).toBe('ready'));
    expect(f.starts).toBe(1);
    await manager.disconnect();
    listener(true, undefined, routes);
    expect(f.stops).toBe(1);
    expect(f.key).toBeUndefined();
    expect(f.tunnels).toHaveLength(3);
    expect(view(a).enabled || view(b).enabled).toBe(false);
    expect(manager.status().agent).toBe('offline');
  });
  it('requires local opt-out and verified ownership before releasing an allocation', async () => {
    const s = server();
    manager.setShare(s.id, true);
    await wait(() => expect(f.tunnels).toHaveLength(1));
    manager.retry();
    await wait(() => expect(view(s).address).toBeDefined());
    await expect(manager.release(s.id)).rejects.toThrow('Turn off');
    manager.setShare(s.id, false);
    const label = f.tunnels[0].name;
    f.tunnels[0].name = 'changed';
    await expect(manager.release(s.id)).rejects.toThrow('changed');
    expect(f.tunnels).toHaveLength(1);
    f.tunnels[0].name = label;
    await manager.release(s.id);
    expect(f.tunnels).toHaveLength(0);
    expect(view(s).reserved).toBeUndefined();
  });
  it('recovers a lost create response by name without duplicate allocation', async () => {
    const s = server();
    f.loseReply = true;
    manager.setShare(s.id, true);
    await wait(() => expect(view(s).state).toBe('error'));
    manager.retry();
    await wait(() => expect(view(s).address).toBe('world-0.example.org'));
    expect(f.tunnels.length).toBe(1);
  });
  it('surfaces account limits and retry without changing the private game process', async () => {
    f.createError = 'RequiresPlayitPremium';
    const s = server();
    manager.setShare(s.id, true);
    run(s);
    await wait(() => expect(view(s).error).toMatch(/limits/));
    await f.routes(0);
    const previous = f.requests.length;
    manager.changed(s);
    await wait(() => expect(f.requests.length).toBeGreaterThan(previous));
    expect(f.requests.filter((p) => p === '/v1/tunnels/create')).toHaveLength(1);
    f.createError = undefined;
    manager.retry();
    await wait(() => expect(f.tunnels.length).toBe(1));
    manager.retry();
    await f.routes(1);
    f.connection!.listener(false, f.exchange);
    expect(view(s).state).toBe('error');
    expect(view(s).error?.includes(f.exchange)).toBe(false);
    expect(store.server(s.id).status).toBe('running');
  });
  it('keeps a verified tunnel on one transient failure but closes on an agent identity change', async () => {
    const s = server();
    run(s);
    manager.setShare(s.id, true);
    await wait(() => expect(f.tunnels.length).toBe(1));
    manager.retry();
    const routes = await f.routes(1);
    f.connection!.listener(true, undefined, routes);
    const count = f.requests.length;
    f.offline = true;
    manager.retry();
    await wait(() => expect(f.requests.length).toBeGreaterThan(count));
    expect(view(s).state).toBe('ready');
    f.offline = false;
    f.agent = randomUUID();
    manager.retry();
    await wait(() => expect(f.stops).toBe(1));
    expect(view(s).error).toMatch(/another playit/);
  });
  it('revokes an externally disabled or repurposed address immediately on refresh', async () => {
    const s = server();
    run(s);
    manager.setShare(s.id, true);
    await wait(() => expect(f.tunnels.length).toBe(1));
    manager.retry();
    const routes = await f.routes(1);
    f.connection!.listener(true, undefined, routes);
    expect(view(s).state).toBe('ready');
    f.tunnels[0].disabled_reason = 'suspended';
    manager.retry();
    await wait(() => expect(view(s).state).toBe('error'));
    expect(await f.poll()).toEqual([]);
    expect(f.stops).toBe(0);
    f.tunnels[0].disabled_reason = null;
    f.tunnels[0].tunnel_type = 'minecraft-bedrock';
    manager.retry();
    await wait(() => expect(view(s).error).toMatch(/Java TCP/));
    expect(f.starts).toBe(1);
    expect(await f.poll()).toEqual([]);
  });
  it('drops the sharing preference when the local server is archived and restored', async () => {
    const s = server();
    manager.setShare(s.id, true);
    store.archiveServer(s);
    manager.removed(s.id);
    store.restoreServer(s, []);
    expect(view(s).enabled).toBe(false);
    expect(f.starts).toBe(0);
  });
});
