import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { createConnection, createServer } from 'node:net';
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
  pending: Pick<RecordData, 'id' | 'name' | 'tunnel_type' | 'port_type' | 'port_count'>[] = [];
  otherAgents: Pick<RecordData, 'id' | 'port_count'>[] = [];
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
  holdDelete?: Promise<void>;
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
        pending: this.pending,
      });
    if (endpoint === '/v1/tunnels/list')
      return ok({ tunnels: [...this.tunnels, ...this.pending, ...this.otherAgents] });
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
      await this.holdDelete;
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

describe('reusable playit.gg tunnels', () => {
  const creates = () => f.requests.filter((p) => p === '/v1/tunnels/create').length;
  async function reserve(count = 4) {
    manager.reserve();
    await wait(() => expect(creates()).toBe(count));
    // Pull the allocation results now instead of waiting on the poll timer.
    manager.retry();
    await wait(() => {
      const { slots, poolBusy } = manager.status();
      expect(poolBusy).toBe(false);
      expect(slots.filter((s) => s.state === 'available')).toHaveLength(count);
    });
    return manager.status().slots;
  }

  it('coalesces concurrent reservations, reopens the same four slots and forgets them on unlink', async () => {
    manager.reserve();
    const slots = await reserve();
    expect(slots.map((s) => s.number)).toEqual([1, 2, 3, 4]);
    expect(new Set(slots.map((s) => s.id)).size).toBe(4);
    expect(slots.map((s) => s.address).sort()).toEqual(f.tunnels.map((t) => t.display_address).sort());
    expect(await f.routes(0)).toEqual([]);
    await manager.shutdown();
    manager = open();
    manager.initialize();
    await wait(() => expect(manager.status().slots).toEqual(slots));
    await f.routes(0);
    expect(creates()).toBe(4);
    const events = JSON.stringify(f.events);
    for (const value of [f.agent, f.exchange, ...f.tunnels.flatMap((t) => [t.id, t.name])])
      expect(events.includes(value)).toBe(false);
    await manager.disconnect();
    expect(manager.status().slots).toEqual([]);
    expect(store.all('playit-slot')).toEqual([]);
    expect(f.tunnels).toHaveLength(4);
  });

  it('counts unrelated multi-port and pending allocations without importing or deleting them', async () => {
    const external = {
      id: randomUUID(),
      name: 'Unrelated',
      internal_id: 90,
      port_type: 'tcp',
      port_count: 2,
      display_address: 'external.example.org',
      tunnel_type: 'tcp',
      disabled_reason: null,
    };
    f.tunnels.push(external);
    f.pending.push({
      id: randomUUID(),
      name: 'Pending',
      tunnel_type: 'minecraft-java',
      port_type: 'tcp',
      port_count: 1,
    });
    const [slot] = await reserve(1);
    expect(manager.status().otherPorts).toBe(3);
    expect(manager.status().slots).toHaveLength(1);
    expect(slot.address).not.toBe(external.display_address);
    await expect(manager.releaseSlot(external.id)).rejects.toThrow();
    expect(() => manager.beginLaunch(server().id, external.id)).toThrow();
    await manager.releaseSlot(slot.id);
    expect(f.tunnels).toEqual([external]);
    expect(f.pending).toHaveLength(1);
  });

  it('counts ports assigned to other agents without offering those tunnels to a game', async () => {
    const foreign = { id: randomUUID(), port_count: 3 };
    f.otherAgents.push(foreign);
    const [slot] = await reserve(1);
    expect(manager.status().otherPorts).toBe(3);
    expect(manager.status().slots).toHaveLength(1);
    expect(slot.address).toBe(f.tunnels[0].display_address);
    expect(JSON.stringify(f.events).includes(foreign.id)).toBe(false);
    await expect(manager.releaseSlot(foreign.id)).rejects.toThrow();
    expect(f.requests).not.toContain('/tunnels/delete');
    expect(creates()).toBe(1);
  });

  it('requires opt-in to reuse a manual Java tunnel on the same agent and never deletes it remotely', async () => {
    const manual = {
      id: randomUUID(),
      name: 'Manual',
      port_count: 1,
      port_type: 'tcp',
      tunnel_type: 'minecraft-java',
      display_address: 'example.test:30001',
      internal_id: 46,
      disabled_reason: null,
    };
    f.tunnels.push(manual, { ...manual, id: randomUUID(), name: 'Private', disabled_reason: 'disabled' });
    manager.initialize();
    await f.routes(0);
    expect(manager.status().slots).toEqual([]);
    const [candidate] = manager.status().importable;
    expect(manager.status().importable).toHaveLength(1);
    expect(candidate.address).toBe(manual.display_address);
    expect(JSON.stringify(f.events)).not.toContain(manual.id);
    expect(() => manager.importSlot(manual.id)).toThrow();
    expect(() => manager.beginLaunch(server().id, candidate.id)).toThrow();
    manager.importSlot(candidate.id);
    expect(() => manager.importSlot(candidate.id)).toThrow();
    await wait(() => expect(manager.status().slots[0]).toMatchObject({ state: 'available', imported: true }));
    const [slot] = manager.status().slots,
      game = server();
    manager.beginLaunch(game.id, slot.id);
    run(game);
    expect((await f.routes(1))[0].id).toBe(manual.id);
    await expect(manager.releaseSlot(slot.id)).rejects.toThrow();
    change(game, 'stopped');
    await manager.releaseSlot(slot.id);
    await wait(() => expect(manager.status().importable).toHaveLength(1));
    expect(manager.status().slots).toHaveLength(0);
    expect(f.requests).not.toContain('/tunnels/delete');
    expect(creates()).toBe(0);
    expect(view(game).enabled).toBe(false);
  });

  it('rejects an old import selection after a provider address change', async () => {
    const manual = {
      id: randomUUID(),
      name: 'Manual',
      port_count: 1,
      port_type: 'tcp',
      tunnel_type: 'minecraft-java',
      display_address: 'example.test:30001',
      internal_id: 46,
      disabled_reason: null,
    };
    f.tunnels.push(manual);
    manager.initialize();
    await f.routes(0);
    const [candidate] = manager.status().importable;
    manual.display_address = 'different.example.test';
    manager.retry();
    await wait(() => expect(manager.status().importable[0].address).toBe(manual.display_address));
    expect(() => manager.importSlot(candidate.id)).toThrow();
    expect(manager.status().slots).toEqual([]);
  });

  it('stops reserving on a provider quota error without dropping an existing game', async () => {
    const a = server();
    run(a);
    manager.setShare(a.id, true);
    await wait(() => expect(f.tunnels).toHaveLength(1));
    manager.retry();
    const active = await f.routes(1);
    f.connection!.listener(true, undefined, active);
    const { address } = view(a);
    f.createError = 'RequiresPlayitPremium';
    manager.reserve();
    await wait(() => expect(manager.status().poolError).toMatch(/limits/));
    expect(manager.status()).toMatchObject({ poolBusy: false, agent: 'online' });
    expect(view(a)).toMatchObject({ state: 'ready', address });
    expect(await f.poll()).toEqual(active);
    expect(creates()).toBe(2);
    expect(f.tunnels).toHaveLength(1);
  });

  it('leases a slot before startup, rejects a competing launch and rolls back a failed start', async () => {
    const [slot] = await reserve();
    const a = server(),
      b = server(25566);
    const rollback = manager.beginLaunch(a.id, slot.id);
    expect(manager.status().slots[0]).toMatchObject({ state: 'in-use', serverId: a.id });
    expect(() => manager.beginLaunch(b.id, slot.id)).toThrow();
    expect(view(b).enabled).toBe(false);
    await expect(manager.releaseSlot(slot.id)).rejects.toThrow();
    expect(f.requests).not.toContain('/tunnels/delete');
    rollback();
    expect(view(a).enabled).toBe(false);
    expect(manager.status().slots[0].state).toBe('available');
    manager.beginLaunch(b.id, slot.id);
    // A launch with a new port persists it while the JVM is still stopped.
    b.port = 31455;
    change(b, 'stopped');
    expect(() => manager.beginLaunch(a.id, slot.id)).toThrow();
    change(b, 'starting');
    expect(await f.routes(0)).toEqual([]);
    run(b);
    await f.routes(1);
    expect(manager.status().slots[0]).toMatchObject({ state: 'in-use', serverId: b.id, port: b.port });
    await expect(manager.releaseSlot(slot.id)).rejects.toThrow();
    expect(creates()).toBe(4);
  });

  it('reuses a stopped game’s address on a different port only after the new relay is confirmed', async () => {
    // Keep both local destinations listening. A stale route must reach neither one.
    async function game(label: string) {
      const listener = createServer((socket) => socket.on('error', () => {}).end(label));
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      onTestFinished(() => {
        listener.close();
      });
      return server((listener.address() as { port: number }).port);
    }
    async function probe(destination: string) {
      const port = Number(destination.split(':')[1]);
      const socket = createConnection({ host: '127.0.0.1', port });
      let reply = '';
      socket.on('data', (data) => {
        reply += data.toString();
      });
      try {
        await once(socket, 'close', { signal: AbortSignal.timeout(2500) });
      } catch (error) {
        // Windows may report a reset when a blocked relay closes the socket.
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') throw error;
      } finally {
        socket.destroy();
      }
      return reply;
    }
    const [slot] = await reserve();
    const a = await game('first'),
      b = await game('second');
    manager.beginLaunch(a.id, slot.id);
    run(a);
    const old = await f.routes(1);
    const report = f.connection!.listener;
    report(true, undefined, old);
    expect(view(a)).toMatchObject({ state: 'ready', address: slot.address });
    expect(await probe(old[0].destination)).toBe('first');
    change(a, 'stopping');
    expect(await f.poll()).toEqual([]);
    change(a, 'stopped');
    expect(manager.status().slots[0].state).toBe('available');
    manager.beginLaunch(b.id, slot.id);
    run(b);
    const current = await f.routes(1);
    expect(current[0].id).toBe(old[0].id);
    expect(current[0].destination).not.toBe(old[0].destination);
    report(true, undefined, old);
    expect(view(b).state).toBe('connecting');
    expect(view(a).address).toBeUndefined();
    expect(await probe(current[0].destination)).toBe('');
    report(true, undefined, current);
    expect(view(b)).toMatchObject({ slotId: slot.id, state: 'ready', address: slot.address });
    expect(await probe(old[0].destination)).toBe('');
    expect(await probe(current[0].destination)).toBe('second');
    expect(manager.status().slots[0]).toMatchObject({ port: b.port, serverId: b.id });
    expect(creates()).toBe(4);
    expect(f.starts).toBe(1);
  });

  it('prefers the previous address for Automatic, skips busy slots and honors Private on the next start', async () => {
    const slots = await reserve();
    const preferred = slots[2],
      a = server(),
      b = server(25566);
    manager.beginLaunch(a.id, preferred.id);
    run(a);
    await f.routes(1);
    change(a, 'stopped');
    manager.beginLaunch(a.id, 'auto');
    run(a);
    await f.routes(1);
    expect(view(a).slotId).toBe(preferred.id);
    change(a, 'stopped');
    manager.beginLaunch(b.id, preferred.id);
    run(b);
    manager.beginLaunch(a.id, 'auto');
    run(a);
    const active = await f.routes(2);
    f.connection!.listener(true, undefined, active);
    expect(view(a).state).toBe('ready');
    expect(view(b).state).toBe('ready');
    expect(view(a).address).not.toBe(preferred.address);
    expect(view(b).address).toBe(preferred.address);
    change(a, 'stopped');
    manager.beginLaunch(a.id, 'private');
    run(a);
    f.connection!.listener(true, undefined, active);
    expect(view(a)).toMatchObject({ enabled: false, state: 'private' });
    expect(view(b).state).toBe('ready');
    expect(await f.poll()).toHaveLength(1);
    expect(creates()).toBe(4);
  });

  it('handles all four slots in use without exceeding the limit and permits another private launch', async () => {
    const slots = await reserve();
    for (const slot of slots) {
      const s = server(26000 + slot.number);
      manager.beginLaunch(s.id, slot.id);
      run(s);
    }
    const active = await f.routes(4);
    expect(new Set(active.map((route) => route.id)).size).toBe(4);
    const fifth = server(26005);
    expect(() => manager.beginLaunch(fifth.id, 'auto')).toThrow();
    manager.beginLaunch(fifth.id, 'private');
    run(fifth);
    expect(view(fifth).enabled).toBe(false);
    expect(await f.poll()).toHaveLength(4);
    expect(creates()).toBe(4);
  });

  it.each(['pending', 'unallocated'])(
    'allows only one Automatic launch on the last %s port',
    async (state) => {
      f.pending.push({
        id: randomUUID(),
        name: 'External',
        port_type: 'tcp',
        tunnel_type: 'tcp',
        port_count: 3,
      });
      if (state === 'pending') {
        f.pending.push({
          id: randomUUID(),
          name: 'Ember-' + randomBytes(10).toString('hex'),
          port_type: 'tcp',
          tunnel_type: 'minecraft-java',
          port_count: 1,
        });
      }
      manager.initialize();
      await f.routes(0);
      expect(manager.status().otherPorts).toBe(3);
      const a = server(),
        b = server(25566);
      const rollback = manager.beginLaunch(a.id, 'auto');
      expect(() => manager.beginLaunch(b.id, 'auto')).toThrow();
      expect(view(b).enabled).toBe(false);
      rollback();
      const cancel = manager.beginLaunch(b.id, 'auto');
      cancel();
      expect(creates()).toBe(0);
    },
  );

  it('rejects a busy live selection without disrupting either route and switches to an idle slot safely', async () => {
    const [first, second, spare] = await reserve();
    const a = server(),
      b = server(25567);
    run(a);
    run(b);
    manager.setShare(a.id, true, first.id);
    manager.setShare(b.id, true, second.id);
    const active = await f.routes(2);
    const report = f.connection!.listener;
    report(true, undefined, active);
    expect(() => manager.setShare(a.id, true, second.id)).toThrow();
    expect(await f.poll()).toEqual(active);
    expect(view(a)).toMatchObject({ state: 'ready', address: first.address });
    expect(view(b)).toMatchObject({ state: 'ready', address: second.address });
    manager.setShare(a.id, true, spare.id);
    const current = await f.routes(2);
    report(true, undefined, active);
    expect(view(a).state).toBe('connecting');
    expect(view(b).state).toBe('ready');
    report(true, undefined, current);
    expect(view(a)).toMatchObject({ state: 'ready', address: spare.address });
    expect(manager.status().slots[0].state).toBe('available');
    expect(f.starts).toBe(1);
  });

  it('blocks launch during provider deletion and clears a released preference without refilling', async () => {
    const [slot] = await reserve();
    const a = server(),
      b = server(25566);
    manager.beginLaunch(a.id, slot.id);
    run(a);
    await f.routes(1);
    change(a, 'stopped');
    let complete!: () => void;
    f.holdDelete = new Promise((resolve) => {
      complete = resolve;
    });
    const release = manager.releaseSlot(slot.id);
    try {
      await wait(() => expect(f.requests).toContain('/tunnels/delete'));
      expect(() => manager.beginLaunch(b.id, slot.id)).toThrow();
      await expect(manager.releaseSlot(slot.id)).rejects.toThrow();
    } finally {
      complete();
      await release;
    }
    expect(view(a).slotId).toBeUndefined();
    expect(() => manager.beginLaunch(b.id, slot.id)).toThrow();
    manager.retry();
    await f.routes(0);
    expect(manager.status().slots.map((s) => s.id)).not.toContain(slot.id);
    expect(creates()).toBe(4);
    expect(f.tunnels).toHaveLength(3);
  });

  it('migrates 0.2 sharing into a stable slot that survives a server archive and restore', async () => {
    const a = server(),
      b = server(25665);
    const tunnel = {
      id: randomUUID(),
      name: 'Ember-' + randomBytes(10).toString('hex'),
      internal_id: 170,
      port_type: 'tcp',
      port_count: 1,
      display_address: 'old.example.org:27333',
      tunnel_type: 'minecraft-java',
      disabled_reason: null,
    };
    f.tunnels.push(tunnel);
    store.put('playit-share', a.id, {
      enabled: true,
      name: tunnel.name,
      agentId: f.agent,
      tunnelId: tunnel.id,
      address: tunnel.display_address,
    });
    manager.initialize();
    await f.routes(0);
    const [slot] = manager.status().slots;
    expect(slot).toMatchObject({ state: 'available', address: tunnel.display_address });
    expect(view(a)).toMatchObject({ enabled: true, slotId: slot.id, address: tunnel.display_address });
    store.archiveServer(a);
    manager.removed(a.id);
    store.restoreServer(a, []);
    expect(view(a).enabled).toBe(false);
    expect(manager.status().slots).toEqual([slot]);
    manager.beginLaunch(b.id, 'auto');
    run(b);
    expect((await f.routes(1))[0].id).toBe(tunnel.id);
    expect(creates()).toBe(0);
    expect(f.requests).not.toContain('/tunnels/delete');
  });
});
