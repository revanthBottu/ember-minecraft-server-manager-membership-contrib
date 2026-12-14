import { randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type {
  PlayitServerStatus,
  PlayitStatus,
  PlayitTunnelSlot,
  ServerRecord,
  InstallRequest,
} from '../../shared/types';
import type { Store } from '../store';
import { PlayitApi, PlayitError } from './api';
import { TunnelPool, failure } from './pool';
import { PlayitDaemon } from './daemon';
import { AgentSession, type Daemon, type Route } from './session';

export interface PlayitOptions {
  daemon?: Daemon;
  fetch?: typeof fetch;
}
interface Host {
  root: string;
  store: Store;
  version: string;
  getKey(): string | undefined;
  saveKey(key: string | undefined): void;
  open(url: string): Promise<void>;
  running(id: string): boolean;
  publish(status: PlayitStatus): void;
}
const blockedServer =
  'Public access requires online mode and a 127.0.0.1 bind. Update Server Settings and restart this server.';
const installed = (s: ServerRecord) => !['installing', 'failed'].includes(s.status);

export class PlayitManager {
  private api: PlayitApi;
  private daemon: Daemon;
  private setupJob?: { controller: AbortController; code?: string };
  private session?: AgentSession;
  private ending = Promise.resolve();
  private eligibleLaunches = new Map<string, number>();
  private pool: TunnelPool;
  private lastProviderCheck = 0;
  private error?: string;
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private dirty = false;
  private controller = new AbortController();
  private closed = false;
  private previous = '';
  private delay = 0;

  constructor(
    private host: Host,
    options: PlayitOptions = {},
  ) {
    this.api = new PlayitApi(options.fetch);
    this.pool = new TunnelPool(host.store, this.api);
    this.daemon = options.daemon ?? new PlayitDaemon(host.root);
  }
  initialize() {
    this.pool.migrate();
    // Browser approval links an agent, independently of any Minecraft server.
    // Reconnect it on launch even if there are no public routes.
    this.queue();
  }
  private get store() {
    return this.host.store;
  }
  private auto() {
    return !!this.host.getKey() && this.store.get<boolean>('playit-settings', 'auto') === true;
  }
  private allowed(server: ServerRecord) {
    return (
      server.status === 'running' &&
      server.runtimeVerified &&
      this.host.running(server.id) &&
      this.eligibleLaunches.get(server.id) === server.port &&
      (server.kind === 'velocity' || server.eulaAccepted)
    );
  }
  private describe(s: ServerRecord, slots: PlayitTunnelSlot[], linked: boolean): PlayitServerStatus {
    const share = this.pool.share(s.id);
    const slot = slots.find((t) => t.id === share?.slotId);
    const own = slot && (!slot.serverId || slot.serverId === s.id) ? slot : undefined;
    const base = { serverId: s.id, slotId: slot?.id, enabled: !!share?.enabled, address: own?.address };
    if (!share?.enabled) return { ...base, state: 'private', reserved: own?.address ? true : undefined };
    if (!linked || !installed(s)) return { ...base, state: 'waiting' };
    const error =
      (s.status === 'running' && !this.allowed(s) ? blockedServer : undefined) ??
      own?.error ??
      this.error ??
      this.pool.noSlot(s);
    if (error) return { ...base, state: 'error', error };
    if (!this.allowed(s)) return { ...base, state: 'waiting' };
    return {
      ...base,
      state: this.session?.ready(s.id) && own?.serverId === s.id && base.address ? 'ready' : 'connecting',
    };
  }
  status(): PlayitStatus {
    const linked = !!this.host.getKey(),
      servers = this.store.servers();
    const slots = linked ? this.pool.status(servers, !this.error) : [];
    return {
      state: this.setupJob
        ? this.setupJob.code
          ? 'claiming'
          : 'installing'
        : this.error
          ? 'error'
          : linked
            ? 'linked'
            : 'disconnected',
      linked,
      agent: !linked || this.error ? 'offline' : this.session?.online ? 'online' : 'connecting',
      autoShareNew: this.auto(),
      error: this.error,
      slots,
      importable: linked && !this.error ? this.pool.importable() : [],
      poolBusy: this.pool.poolBusy,
      poolError: this.pool.error,
      otherPorts: this.pool.otherPorts,
      servers: servers.map((s) => this.describe(s, slots, linked)),
    };
  }
  private notify() {
    if (this.closed) return;
    const status = this.status(),
      serialized = JSON.stringify(status);
    if (serialized === this.previous) return;
    this.previous = serialized;
    this.host.publish(status);
  }

  setup() {
    if (this.closed || this.setupJob || this.host.getKey()) return;
    const controller = new AbortController();
    this.error = undefined;
    this.setupJob = { controller };
    this.notify();
    void this.link(controller.signal).catch((error) => {
      if (controller.signal.aborted || this.closed) return;
      this.setupJob = undefined;
      this.error = failure(error);
      this.notify();
    });
  }
  private async link(signal: AbortSignal) {
    await this.ending;
    signal.throwIfAborted();
    try {
      await this.daemon.install(signal);
    } catch {
      throw new PlayitError(
        'Could not install the verified Windows playit.gg agent. Check internet access and disk space, then retry.',
      );
    }
    signal.throwIfAborted();
    const code = randomBytes(8).toString('hex');
    const deadline = Date.now() + 10 * 60_000;
    let failures = 0;
    while (Date.now() < deadline) {
      const result = await this.api.claim(code, this.host.version, signal).catch((error) => {
        if (error instanceof PlayitError && error.kind === 'temporary' && ++failures < 4) return;
        throw error;
      });
      signal.throwIfAborted();
      if (result) failures = 0;
      if (result === 'UserAccepted') {
        const key = await this.api.exchange(code, signal);
        signal.throwIfAborted();
        try {
          this.host.saveKey(key);
        } catch {
          throw new PlayitError('Windows could not securely save the playit.gg link. Retry setup.');
        }
        this.setupJob = undefined;
        this.error = undefined;
        this.queue();
        this.notify();
        return;
      }
      if (result && this.setupJob && !this.setupJob.code) {
        this.setupJob.code = code;
        this.notify();
        await this.reopen();
      }
      await pause(2000 * Math.max(1, failures), undefined, { signal });
    }
    throw new PlayitError('The approval window expired. Set up playit.gg again.');
  }
  async reopen() {
    const code = this.setupJob?.code;
    if (!code) throw new PlayitError('Start playit.gg setup first.');
    try {
      await this.host.open('https://playit.gg/claim/' + code);
    } catch {
      throw new PlayitError('Could not open playit.gg. Check your default browser and retry.');
    }
  }
  async manage() {
    await this.host.open('https://playit.gg/account/tunnels');
  }
  cancel() {
    if (!this.setupJob) return;
    this.setupJob.controller.abort();
    this.ending = this.daemon.stop().catch(() => {});
    this.setupJob = undefined;
    this.error = undefined;
    this.notify();
  }
  defaults(value: boolean) {
    if (value && !this.host.getKey())
      throw new PlayitError('Set up playit.gg before sharing new servers automatically.');
    this.store.put('playit-settings', 'auto', value);
    this.notify();
  }
  created(server: ServerRecord, request: InstallRequest) {
    if (
      request.playit ??
      (this.auto() && !request.localArchive && !request.customJar && request.kind !== 'custom')
    )
      this.setShare(server.id, true);
  }
  setShare(id: string, enabled: boolean, slotId?: string) {
    const server = this.store.server(id);
    const previous = this.pool.tunnel(id);
    if (slotId && (!this.host.getKey() || this.error))
      throw new PlayitError('Reconnect playit.gg and try again.');
    this.pool.setShare(server, enabled, slotId);
    if (!enabled || this.pool.tunnel(id)?.id !== previous?.id) this.drop(id);
    if (enabled && installed(server)) this.queue();
    this.notify();
  }
  beginLaunch(id: string, choice: string) {
    if (choice !== 'private' && (!this.host.getKey() || this.error))
      throw new PlayitError('Reconnect playit.gg or choose Private.');
    const pool = this.pool;
    const rollback = pool.beginLaunch(id, choice);
    this.notify();
    return () => {
      if (this.pool !== pool) return;
      rollback();
      this.eligibleLaunches.delete(id);
      this.notify();
    };
  }
  reserve() {
    if (!this.host.getKey()) throw new PlayitError('Set up playit.gg first.');
    this.pool.reserve();
    this.queue();
    this.notify();
  }
  importSlot(id: string) {
    if (!this.host.getKey() || this.error) throw new PlayitError('Reconnect playit.gg and try again.');
    this.pool.importSlot(id);
    this.notify();
    this.queue();
  }
  async release(id: string) {
    this.store.server(id);
    const share = this.pool.share(id);
    if (!share?.slotId || share.enabled)
      throw new PlayitError('Turn off sharing before releasing a reserved address.');
    await this.releaseSlot(share.slotId);
  }
  async releaseSlot(slotId: string) {
    const key = this.host.getKey();
    if (!key) throw new PlayitError('Set up playit.gg first.');
    try {
      const task = this.pool.release(slotId, key, this.controller.signal);
      this.notify();
      await task;
    } finally {
      this.notify();
      this.queue();
    }
  }
  // Capture authentication from the configuration read at launch, even if
  // sharing is enabled later. A file edit alone cannot make an offline JVM safe.
  beforeStart(server: ServerRecord, props: Record<string, string>) {
    if (this.host.running(server.id)) return;
    if (
      props['online-mode'] === 'true' &&
      props['server-ip'] === '127.0.0.1' &&
      Number(props['server-port']) === server.port
    )
      this.eligibleLaunches.set(server.id, server.port);
    else this.eligibleLaunches.delete(server.id);
  }
  changed(server: ServerRecord) {
    if (this.closed) return;
    if (!['starting', 'running'].includes(server.status)) this.eligibleLaunches.delete(server.id);
    this.pool.changed(server);
    const share = this.pool.share(server.id);
    if (!share?.enabled) return;
    if (!this.allowed(server)) this.drop(server.id);
    if (installed(server)) this.queue();
    this.notify();
  }
  removed(id: string) {
    this.drop(id);
    this.eligibleLaunches.delete(id);
    this.pool.removed(id);
    this.notify();
  }
  private drop(id: string) {
    this.session?.drop(id);
  }
  private closeSession() {
    if (!this.session) return;
    const session = this.session;
    this.session = undefined;
    this.ending = session.close().catch(() => {});
  }
  private valid = (route: Route) => {
    if (this.closed) return false;
    const server = this.store.get<ServerRecord>('server', route.serverId),
      share = this.pool.share(route.serverId);
    return !!(
      server &&
      share?.enabled &&
      this.pool.tunnel(route.serverId)?.id === route.tunnel.id &&
      this.allowed(server) &&
      server.port === route.gamePort
    );
  };
  private later(ms: number) {
    this.delay = this.delay ? Math.min(ms, this.delay) : ms;
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.queue(), ms);
    this.timer.unref();
  }
  retry() {
    if (!this.host.getKey()) return this.setup();
    this.error = undefined;
    this.pool.retry();
    this.queue();
    this.notify();
  }
  private queue() {
    if (this.closed || !this.host.getKey()) return;
    clearTimeout(this.timer);
    if (this.work) {
      this.dirty = true;
      return;
    }
    const { signal } = this.controller;
    this.delay = 0;
    this.work = Promise.resolve()
      .then(() => this.sync(signal))
      .catch((error) => {
        if (signal.aborted) return;
        this.pool.cancelFill();
        this.error = failure(error);
        this.closeSession();
        if (!(error instanceof PlayitError) || error.kind === 'temporary') this.later(30_000);
      })
      .finally(() => {
        this.work = undefined;
        if (this.closed) return;
        this.notify();
        if (this.dirty) {
          this.dirty = false;
          this.queue();
        } else if (!signal.aborted && this.delay) this.schedule(this.delay);
      });
  }
  private async sync(signal: AbortSignal) {
    signal.throwIfAborted();
    const key = this.host.getKey();
    if (!key) return;
    const pool = this.pool,
      version = pool.version;
    const data = await this.api.data(key, signal).catch((error) => {
      // Brief API outages should not kick players from a healthy tunnel.
      // Local stop and account revocation never use this grace period.
      if (
        error instanceof PlayitError &&
        error.kind === 'temporary' &&
        this.session?.online &&
        Date.now() - this.lastProviderCheck < 60_000
      ) {
        this.later(10_000);
        return;
      }
      throw error;
    });
    signal.throwIfAborted();
    if (!data) {
      pool.cancelFill();
      return;
    }
    if (version !== pool.version) {
      this.dirty = true;
      return;
    }
    this.lastProviderCheck = Date.now();
    this.error = undefined;
    pool.inspect(data);
    const servers = () => this.store.servers().filter((s) => installed(s) && pool.share(s.id)?.enabled);
    // Revoke stale mappings before doing slower allocation work.
    for (const s of servers()) if (!pool.tunnel(s.id)) this.drop(s.id);
    if (pool.needsQuotaCheck || servers().some((s) => !pool.share(s.id)?.slotId)) {
      await pool.checkQuota(data, key, signal);
      signal.throwIfAborted();
      if (version !== pool.version) {
        this.dirty = true;
        return;
      }
    }
    const routes: Route[] = [];
    for (const server of servers().sort(
      (a, b) => Number(this.host.running(b.id)) - Number(this.host.running(a.id)),
    )) {
      pool.assign(server);
      const tunnel = pool.tunnel(server.id);
      if (tunnel && this.allowed(server)) routes.push({ serverId: server.id, gamePort: server.port, tunnel });
    }
    const current = routes.filter(this.valid);
    if (this.session?.agentId !== data.agent_id) this.closeSession();
    await this.ending;
    signal.throwIfAborted();
    if (!this.session) {
      const session: AgentSession = new AgentSession(this.daemon, this.api, key, data, {
        changed: () => this.notify(),
        failed: (message) => {
          if (this.closed || this.session !== session) return;
          this.error = message;
          this.closeSession();
          this.notify();
          this.schedule(30_000);
        },
      });
      this.session = session;
    }
    const session = this.session;
    try {
      await session.sync(current, this.valid);
    } catch (error) {
      if (this.session !== session) return;
      throw error;
    }
    signal.throwIfAborted();
    if (await pool.provision(data, key, signal, () => this.notify())) this.later(2500);
    this.later(current.length ? 15_000 : 30_000);
  }
  private halt() {
    this.cancel();
    this.controller.abort();
    clearTimeout(this.timer);
    this.dirty = false;
    this.closeSession();
  }
  async disconnect() {
    this.halt();
    this.controller = new AbortController();
    this.store.clearPlayit();
    this.pool = new TunnelPool(this.store, this.api);
    this.error = undefined;
    try {
      this.host.saveKey(undefined);
    } finally {
      this.notify();
    }
    await this.ending;
  }
  async shutdown() {
    this.closed = true;
    this.halt();
    await Promise.allSettled([this.work, this.ending]);
  }
}
