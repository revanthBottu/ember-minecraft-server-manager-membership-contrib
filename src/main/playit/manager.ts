import { randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { PlayitServerStatus, PlayitStatus, ServerRecord, InstallRequest } from '../../shared/types';
import type { Store } from '../store';
import { type AgentData, javaTunnel, joinAddress, PlayitApi, PlayitError } from './api';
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
interface Share {
  enabled: boolean;
  name: string;
  agentId?: string;
  tunnelId?: string;
  address?: string;
  requestedAt?: number;
}
const addressWait = 120_000;
const blockedServer =
  'Public access requires online mode and a 127.0.0.1 bind. Update Server Settings and restart this server.';
const failure = (error: unknown) =>
  error instanceof PlayitError
    ? error.message
    : 'Ember could not prepare playit.gg. Check the connection and retry.';
const installed = (s: ServerRecord) => !['installing', 'failed'].includes(s.status);

export class PlayitManager {
  private api: PlayitApi;
  private daemon: Daemon;
  private setupJob?: { controller: AbortController; code?: string };
  private session?: AgentSession;
  private ending = Promise.resolve();
  private eligibleLaunches = new Map<string, number>();
  private errors = new Map<string, string>();
  private needsRetry = new Set<string>();
  private lastProviderCheck = 0;
  private releasing = new Set<string>();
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
    this.daemon = options.daemon ?? new PlayitDaemon(host.root);
  }
  private get store() {
    return this.host.store;
  }
  private share(id: string) {
    return this.store.get<Share>('playit-share', id);
  }
  private save(id: string, record: Share) {
    this.store.put('playit-share', id, record);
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
  private describe(s: ServerRecord, linked: boolean): PlayitServerStatus {
    const share = this.share(s.id);
    if (!share?.enabled)
      return {
        serverId: s.id,
        enabled: false,
        state: 'private',
        ...(linked && share?.tunnelId
          ? { reserved: true, address: share.address ? joinAddress(share.address) : undefined }
          : {}),
      };
    const base = {
      serverId: s.id,
      enabled: true,
      address: linked && share.address ? joinAddress(share.address) : undefined,
    };
    if (!linked || !installed(s)) return { ...base, state: 'waiting' };
    const error =
      (s.status === 'running' && !this.allowed(s) ? blockedServer : undefined) ??
      this.errors.get(s.id) ??
      this.error;
    if (error) return { ...base, state: 'error', error };
    if (!this.allowed(s)) return { ...base, state: 'waiting' };
    return { ...base, state: this.session?.ready(s.id) && base.address ? 'ready' : 'connecting' };
  }
  status(): PlayitStatus {
    const linked = !!this.host.getKey();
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
      autoShareNew: this.auto(),
      error: this.error,
      servers: this.store.servers().map((s) => this.describe(s, linked)),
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
  setShare(id: string, enabled: boolean) {
    const server = this.store.server(id);
    if (this.releasing.has(id))
      throw new PlayitError('Wait for the previous playit.gg address to be released.');
    const share = this.share(id);
    if (!enabled) this.drop(id);
    if (share || enabled)
      this.save(id, { ...(share ?? { name: 'Ember-' + randomBytes(10).toString('hex') }), enabled });
    this.errors.delete(id);
    this.needsRetry.delete(id);
    if (enabled && installed(server)) this.queue();
    this.notify();
  }
  async release(id: string) {
    this.store.server(id);
    const key = this.host.getKey(),
      share = this.share(id);
    if (!key || !share?.tunnelId || share.enabled || this.releasing.has(id))
      throw new PlayitError('Turn off sharing before releasing a reserved address.');
    const { signal } = this.controller;
    this.releasing.add(id);
    try {
      const data = await this.api.data(key, signal);
      signal.throwIfAborted();
      const current = this.share(id);
      const remote = [...data.tunnels, ...data.pending].find((t) => t.id === share.tunnelId);
      if (
        data.agent_id !== share.agentId ||
        current?.tunnelId !== share.tunnelId ||
        current.enabled ||
        (remote && (!javaTunnel(remote) || remote.name !== share.name))
      )
        throw new PlayitError('This tunnel has changed. Check the account on playit.gg.');
      // A locally recorded ID comes only from the agent's own creation response
      // or a matching random label. No renderer-controlled provider IDs.
      await this.api.release(key, share.tunnelId, signal);
      signal.throwIfAborted();
      if (this.share(id)?.name === share.name) this.store.remove('playit-share', id);
      this.notify();
    } finally {
      this.releasing.delete(id);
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
    const share = this.share(server.id);
    if (!share?.enabled) return;
    if (!this.allowed(server)) this.drop(server.id);
    if (installed(server)) this.queue();
    this.notify();
  }
  removed(id: string) {
    this.drop(id);
    this.eligibleLaunches.delete(id);
    this.errors.delete(id);
    this.needsRetry.delete(id);
    this.notify();
  }
  private drop(id: string) {
    this.session?.drop(id);
    if (this.session && !this.session.hasRoutes()) this.closeSession();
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
      share = this.share(route.serverId);
    return !!(
      server &&
      share?.enabled &&
      share.tunnelId === route.tunnel.id &&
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
    this.errors.clear();
    this.needsRetry.clear();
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
    const servers = this.store.servers().filter((s) => installed(s) && this.share(s.id)?.enabled);
    if (!servers.length) {
      this.closeSession();
      return;
    }
    const data = await this.api.data(key, signal).catch((error) => {
      // Brief API outages should not kick players from a healthy tunnel.
      // Local stop and account revocation never use this grace period.
      if (
        error instanceof PlayitError &&
        error.kind === 'temporary' &&
        this.session?.hasRoutes() &&
        Date.now() - this.lastProviderCheck < 45_000
      ) {
        this.later(10_000);
        return;
      }
      throw error;
    });
    signal.throwIfAborted();
    if (!data) return;
    this.lastProviderCheck = Date.now();
    this.error = undefined;
    const routes: Route[] = [];
    for (const server of servers) {
      signal.throwIfAborted();
      const share = this.share(server.id);
      if (!share?.enabled || this.needsRetry.has(server.id)) continue;
      this.errors.delete(server.id);
      try {
        const tunnel = await this.resolve(server.id, share, data, key, signal);
        if (tunnel && this.allowed(server))
          routes.push({ serverId: server.id, gamePort: server.port, tunnel });
      } catch (error) {
        signal.throwIfAborted();
        if (!this.share(server.id)?.enabled) continue;
        this.drop(server.id);
        this.errors.set(server.id, failure(error));
        if (error instanceof PlayitError && error.kind === 'temporary') this.later(30_000);
        else this.needsRetry.add(server.id);
      }
    }
    signal.throwIfAborted();
    const current = routes.filter(this.valid);
    if (!current.length) {
      this.closeSession();
      return;
    }
    if (this.session?.agentId !== data.agent_id) this.closeSession();
    await this.ending;
    signal.throwIfAborted();
    if (!current.some(this.valid)) return;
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
    if (this.session && !this.session.hasRoutes()) this.closeSession();
    this.later(15_000);
  }
  private async resolve(id: string, share: Share, data: AgentData, key: string, signal: AbortSignal) {
    const fail = (text: string) => new PlayitError(text, 'rejected');
    if (share.agentId && share.agentId !== data.agent_id)
      throw fail('This address belongs to another playit.gg agent. Disconnect and set up again.');
    const matches = [...data.tunnels, ...data.pending].filter((t) =>
      share.tunnelId ? t.id === share.tunnelId : t.name === share.name,
    );
    if (matches.length > 1) throw fail('Several tunnels match this server. Review them on playit.gg.');
    const found = matches[0];
    if (found) {
      if (!javaTunnel(found)) throw fail('The playit.gg tunnel must be a single Minecraft Java TCP tunnel.');
      const tunnel = data.tunnels.find((t) => t.id === found.id);
      if (tunnel?.disabled_reason != null)
        throw fail('This playit.gg tunnel is disabled. Check your account, then retry.');
      const address = tunnel && joinAddress(tunnel.display_address);
      if (tunnel && !address)
        throw fail('playit.gg did not supply a usable Minecraft address. Check the tunnel and retry.');
      const updated = {
        ...share,
        agentId: data.agent_id,
        tunnelId: found.id,
        address,
        requestedAt: tunnel ? undefined : (share.requestedAt ?? Date.now()),
      };
      if (
        share.address !== address ||
        share.tunnelId !== found.id ||
        share.requestedAt !== updated.requestedAt
      )
        this.save(id, updated);
      if (!tunnel) {
        if (Date.now() - updated.requestedAt! > addressWait)
          throw fail('playit.gg is still allocating an address. Check your account and retry.');
        this.later(3000);
      }
      return tunnel;
    }
    if (share.requestedAt && Date.now() - share.requestedAt < addressWait) {
      this.later(3000);
      return;
    }
    if (share.tunnelId) {
      if (share.address) this.save(id, { ...share, address: undefined });
      throw fail('The reserved tunnel is missing on playit.gg. Review the account and retry.');
    }
    // Persist the random, non-identifying label before POST. A lost response
    // can then be reconciled by name instead of consuming another allocation.
    const pending = { ...share, agentId: data.agent_id, requestedAt: Date.now() };
    this.save(id, pending);
    try {
      const tunnelId = await this.api.create(key, data.agent_id, share.name, signal);
      signal.throwIfAborted();
      const latest = this.share(id);
      if (latest?.name === share.name) this.save(id, { ...latest, tunnelId });
      this.later(2500);
    } catch (error) {
      signal.throwIfAborted();
      const latest = this.share(id);
      if (
        latest?.name === share.name &&
        error instanceof PlayitError &&
        ['validation', 'account', 'rejected'].includes(error.kind)
      )
        this.save(id, { ...latest, requestedAt: undefined });
      throw error;
    }
    return undefined;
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
    this.errors.clear();
    this.needsRetry.clear();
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
