import { randomBytes, randomUUID } from 'node:crypto';
import type { PlayitTunnelSlot, ServerRecord } from '../../shared/types';
import type { Store } from '../store';
import { type AgentData, javaTunnel, joinAddress, PlayitApi, PlayitError, type Tunnel } from './api';

interface Share {
  enabled: boolean;
  slotId?: string;
}
interface Allocation {
  id: string;
  number: number;
  imported?: boolean;
  name: string;
  agentId?: string;
  tunnelId?: string;
  requestedAt?: number;
}
const limit = 4;
const addressWait = 120_000;
const selfManagedName = /^Ember-[a-f0-9]{20}$/;
const busy = (server: ServerRecord) => ['starting', 'running', 'stopping'].includes(server.status);
const full = 'No free playit.gg tunnel. Stop sharing another game or start this server privately.';
const unavailable = 'This tunnel is no longer available. Choose a free tunnel or start privately.';
const withLabel = (slot: Allocation, t: { name: string; id: string }) =>
  slot.tunnelId ? slot.tunnelId === t.id : t.name === slot.name;
export const failure = (error: unknown) =>
  error instanceof PlayitError
    ? error.message
    : 'Ember could not prepare playit.gg. Check the connection and retry.';

// Account allocations persist. Preferences can point at the same address, but a
// lease belongs to one game from Start through the end of its shutdown.
export class TunnelPool {
  private leases = new Map<string, string>();
  private launching = new Set<string>();
  private waiting = new Set<string>();
  private blocked = new Set<string>();
  private releasing = new Set<string>();
  private tunnels = new Map<string, Tunnel>();
  private candidates = new Map<string, { agentId: string; tunnel: Tunnel }>();
  private failures = new Map<string, string>();
  private retired = new Set<string>();
  private revision = 0;
  private filling = false;
  private checkedAccount = 0;
  private externalPorts = 0;
  otherPorts = 0;
  error?: string;
  constructor(
    private store: Store,
    private api: PlayitApi,
  ) {}

  private slots() {
    return this.store.all<Allocation>('playit-slot').sort((a, b) => a.number - b.number);
  }
  private slot(id: string) {
    return this.store.get<Allocation>('playit-slot', id);
  }
  private newSlot(name = 'Ember-' + randomBytes(10).toString('hex')): Allocation {
    const used = this.slots();
    let number = 1;
    while (used.some((s) => s.number === number)) number++;
    return { id: randomUUID(), name, number };
  }
  private put(slot: Allocation) {
    this.store.put('playit-slot', slot.id, slot);
  }
  share(id: string) {
    return this.store.get<Share>('playit-share', id);
  }
  private save(id: string, share: Share) {
    this.store.put('playit-share', id, share);
  }
  migrate() {
    for (const { id } of this.store.servers()) {
      const old = this.store.get<Share & Partial<Allocation>>('playit-share', id);
      if (!old?.name || old.slotId) continue;
      const { agentId, tunnelId, name, requestedAt, enabled } = old;
      if (!selfManagedName.test(name) || (!tunnelId && !requestedAt)) {
        this.save(id, { enabled });
        continue;
      }
      // Never trust a cached public address. Wait for a fresh agent snapshot.
      const existing = this.slots().find(
        (s) => s.agentId === agentId && (tunnelId ? s.tunnelId === tunnelId : s.name === name),
      );
      const slot = existing ?? { ...this.newSlot(name), agentId, tunnelId, requestedAt };
      this.store.updatePlayitSlot(slot.id, slot, [{ id, enabled }]);
    }
  }
  get version() {
    return this.revision;
  }
  get poolBusy() {
    return this.filling || this.releasing.size > 0;
  }
  get needsQuotaCheck() {
    return this.filling || this.slots().some((s) => !s.tunnelId && !s.requestedAt);
  }
  private owner(slotId: string) {
    for (const [id, value] of this.leases) if (value === slotId) return id;
  }
  private available(slotId: string, id: string) {
    const owner = this.owner(slotId);
    return (!owner || owner === id) && !this.releasing.has(slotId) && this.tunnels.has(slotId);
  }
  private choose(id: string, preferred?: string) {
    if (preferred && this.available(preferred, id)) return preferred;
    return this.slots().find((s) => this.available(s.id, id))?.id;
  }
  private capacity() {
    return Math.max(0, limit - this.otherPorts - this.slots().length);
  }
  status(servers: ServerRecord[], connected: boolean): PlayitTunnelSlot[] {
    return this.slots().map(({ id, number, imported }) => {
      const serverId = this.owner(id),
        port = servers.find((s) => s.id === serverId)?.port;
      const error = this.failures.get(id);
      const address =
        connected && !this.releasing.has(id) ? this.tunnels.get(id)?.display_address : undefined;
      const state = serverId ? 'in-use' : error ? 'error' : address ? 'available' : 'pending';
      return { id, number, state, serverId, port, error, address, imported };
    });
  }
  tunnel(id: string) {
    const slotId = this.leases.get(id);
    return slotId ? this.tunnels.get(slotId) : undefined;
  }
  setShare(server: ServerRecord, enabled: boolean, slotId?: string) {
    const id = server.id;
    if (this.launching.has(id)) throw new PlayitError('Wait for this server to finish launching.');
    const previous = this.share(id);
    if (slotId && !this.available(slotId, id)) throw new PlayitError(unavailable);
    if (enabled && previous?.slotId && this.releasing.has(previous.slotId) && !slotId)
      throw new PlayitError('Wait for the previous playit.gg address to be released.');
    const preferred = slotId ?? previous?.slotId;
    const selected = enabled && busy(server) ? this.choose(id, preferred) : undefined;
    if (previous || enabled) this.save(id, { enabled, slotId: selected ?? preferred });
    if (selected) this.leases.set(id, selected);
    else if (!enabled || slotId) this.leases.delete(id);
    if (!enabled || selected) this.waiting.delete(id);
  }
  beginLaunch(id: string, choice: string) {
    const server = this.store.server(id);
    if (busy(server) || this.launching.has(id))
      throw new PlayitError('This server is already starting or running.');
    const previous = this.share(id);
    const enabled = choice !== 'private';
    const selected = enabled
      ? choice === 'auto'
        ? (this.choose(id, previous?.slotId) ?? this.unclaimedPending()?.id)
        : choice
      : undefined;
    if (selected && choice !== 'auto' && !this.available(selected, id)) throw new PlayitError(unavailable);
    if (enabled && !selected && (this.capacity() <= this.waiting.size || this.blocked.size))
      throw new PlayitError(this.error ?? full);
    this.save(id, { enabled, slotId: selected ?? previous?.slotId });
    this.launching.add(id);
    if (selected) this.leases.set(id, selected);
    else if (enabled) this.waiting.add(id);
    const revision = this.revision;
    return () => {
      if (!this.launching.delete(id)) return;
      this.leases.delete(id);
      this.waiting.delete(id);
      if (revision !== this.revision && previous?.slotId && !this.slot(previous.slotId)) return;
      if (previous) this.save(id, previous);
      else this.store.remove('playit-share', id);
    };
  }
  changed(server: ServerRecord) {
    if (busy(server)) {
      this.launching.delete(server.id);
      const share = this.share(server.id);
      if (share?.enabled && !this.leases.has(server.id) && server.status !== 'stopping') {
        const selected = this.choose(server.id, share.slotId);
        if (selected) {
          this.leases.set(server.id, selected);
          this.waiting.delete(server.id);
          if (share.slotId !== selected) this.save(server.id, { enabled: true, slotId: selected });
        }
      }
    } else if (!this.launching.has(server.id)) this.removed(server.id);
  }
  removed(id: string) {
    this.launching.delete(id);
    this.leases.delete(id);
    this.waiting.delete(id);
  }
  private unclaimedPending() {
    return this.slots().find(
      (s) =>
        !this.owner(s.id) && !this.releasing.has(s.id) && !this.failures.has(s.id) && !this.tunnels.has(s.id),
    );
  }
  // Called for active games first. A stopped server may remember a preference
  // without preventing anyone else from using it.
  assign(server: ServerRecord) {
    const { id } = server,
      share = this.share(id);
    if (!share?.enabled || this.leases.has(id)) return;
    const active = busy(server) || this.launching.has(id);
    if (!active && share.slotId && this.slot(share.slotId)) return;
    let selected = this.choose(id, share.slotId);
    if (
      !selected &&
      share.slotId &&
      this.slot(share.slotId) &&
      !this.owner(share.slotId) &&
      !this.releasing.has(share.slotId)
    )
      selected = share.slotId;
    selected ??= this.unclaimedPending()?.id;
    if (!selected && this.capacity() && !this.blocked.size && (active || this.slots().length === 0)) {
      const slot = this.newSlot();
      this.put(slot);
      selected = slot.id;
    }
    if (!selected) return;
    if (selected !== share.slotId) this.save(id, { enabled: true, slotId: selected });
    if (active) {
      this.waiting.delete(id);
      this.leases.set(id, selected);
    }
  }
  noSlot(server: ServerRecord) {
    return server.status === 'running' &&
      !this.leases.has(server.id) &&
      !this.choose(server.id) &&
      !this.unclaimedPending()
      ? (this.error ?? (this.capacity() ? undefined : full))
      : undefined;
  }
  reserve() {
    if (this.poolBusy) return;
    this.error = undefined;
    this.filling = true;
    this.checkedAccount = 0;
  }
  retry() {
    this.blocked.clear();
    this.failures.clear();
    this.error = undefined;
    this.checkedAccount = 0;
  }
  cancelFill() {
    this.filling = false;
  }
  importable() {
    if (this.slots().length >= limit) return [];
    return Array.from(this.candidates, ([id, { tunnel }]) => ({ id, address: tunnel.display_address }));
  }
  importSlot(candidateId: string) {
    const candidate = this.candidates.get(candidateId);
    if (!candidate || this.poolBusy || this.slots().length >= limit) throw new PlayitError(unavailable);
    const { agentId, tunnel } = candidate;
    const slot = { ...this.newSlot(tunnel.name), imported: true, agentId, tunnelId: tunnel.id };
    this.put(slot);
    this.candidates.delete(candidateId);
    this.otherPorts = Math.max(0, this.otherPorts - 1);
    this.revision++;
    // Only a subsequent provider refresh can make the imported address selectable.
  }
  async release(slotId: string, key: string, signal: AbortSignal) {
    const slot = this.slot(slotId);
    if (!slot || this.owner(slotId) || this.releasing.has(slotId) || this.filling)
      throw new PlayitError('This tunnel is in use or unavailable. Stop sharing it first.');
    if (!this.tunnels.has(slotId) && !this.failures.has(slotId))
      throw new PlayitError('Wait for this tunnel to finish connecting.');
    this.releasing.add(slotId);
    this.revision++;
    try {
      const data = await this.api.data(key, signal);
      signal.throwIfAborted();
      const matches = [...data.tunnels, ...data.pending].filter((t) => withLabel(slot, t));
      const remote = matches[0];
      if (
        this.owner(slotId) ||
        slot.agentId !== data.agent_id ||
        (!slot.imported && !selfManagedName.test(slot.name)) ||
        matches.length > 1 ||
        (!slot.imported && remote && (!javaTunnel(remote) || remote.name !== slot.name))
      )
        throw new PlayitError('This tunnel has changed. Check the account on playit.gg.');
      if (remote && !slot.imported) {
        await this.api.release(key, remote.id, signal);
        signal.throwIfAborted();
        this.retired.add(remote.id);
      }
      const affected = this.store
        .servers()
        .filter((s) => this.share(s.id)?.slotId === slotId)
        .map(({ id }) => ({ id, enabled: false }));
      this.store.updatePlayitSlot(slotId, undefined, affected);
      if (slot.imported && remote) this.otherPorts++;
      this.tunnels.delete(slotId);
      this.failures.delete(slotId);
      this.blocked.delete(slotId);
      if (!this.blocked.size) this.error = undefined;
    } finally {
      this.releasing.delete(slotId);
      this.revision++;
    }
  }
  // Recover only uniquely labelled Ember allocations on this self-managed
  // agent. Unrelated tunnels count against quota, never enter the routing table.
  inspect(data: AgentData) {
    const all = [...data.tunnels, ...data.pending];
    const known = this.slots();
    const previous = this.candidates;
    this.candidates = new Map();
    let other = 0;
    for (const t of all) {
      if (known.some((s) => s.agentId === data.agent_id && withLabel(s, t))) {
        other += Math.max(0, t.port_count - 1);
        continue;
      }
      if (this.retired.has(t.id)) continue;
      if (
        known.length < limit &&
        javaTunnel(t) &&
        selfManagedName.test(t.name) &&
        !known.some((s) => s.name === t.name) &&
        all.filter((x) => x.name === t.name).length === 1
      ) {
        const slot = {
          ...this.newSlot(t.name),
          agentId: data.agent_id,
          tunnelId: t.id,
          requestedAt: Date.now(),
        };
        this.put(slot);
        known.push(slot);
      } else {
        other += Math.max(1, t.port_count);
        // An unrelated, compatible tunnel on this exact agent requires opt-in.
        // Never give the renderer a provider ID or the ability to choose an origin.
        const tunnel = data.tunnels.find((x) => x.id === t.id);
        if (
          tunnel &&
          !selfManagedName.test(tunnel.name) &&
          javaTunnel(tunnel) &&
          tunnel.disabled_reason == null &&
          joinAddress(tunnel.display_address) &&
          all.filter((x) => x.id === tunnel.id).length === 1
        ) {
          const match = Array.from(previous).find(
            ([, v]) =>
              v.agentId === data.agent_id &&
              v.tunnel.id === tunnel.id &&
              v.tunnel.display_address === tunnel.display_address &&
              v.tunnel.name === tunnel.name,
          );
          this.candidates.set(match?.[0] ?? randomUUID(), { agentId: data.agent_id, tunnel });
        }
      }
    }
    this.otherPorts = other + this.externalPorts;
    this.tunnels.clear();
    for (const slot of known) {
      if (this.releasing.has(slot.id)) continue;
      const matches = all.filter((t) => withLabel(slot, t));
      const found = matches[0];
      const invalid = (message: string) => this.failures.set(slot.id, message);
      if (slot.agentId && slot.agentId !== data.agent_id) {
        invalid('This address belongs to another playit.gg agent. Disconnect and set up again.');
        continue;
      }
      if (!found) {
        if (slot.requestedAt && Date.now() - slot.requestedAt >= addressWait) {
          invalid('playit.gg has not confirmed this allocation. Check your account and retry.');
          this.blocked.add(slot.id);
        } else if (slot.tunnelId && !slot.requestedAt)
          invalid('The reserved tunnel is missing on playit.gg. Review the account and retry.');
        continue;
      }
      if (matches.length !== 1 || found.name !== slot.name) {
        invalid('This tunnel has changed. Check the account on playit.gg.');
        continue;
      }
      if (!javaTunnel(found)) {
        invalid('The playit.gg tunnel must be a single Minecraft Java TCP tunnel.');
        continue;
      }
      const tunnel = data.tunnels.find((t) => t.id === found.id);
      if (tunnel?.disabled_reason != null) {
        invalid('This playit.gg tunnel is disabled. Check your account, then retry.');
        continue;
      }
      if (tunnel && !joinAddress(tunnel.display_address)) {
        invalid('playit.gg did not supply a usable Minecraft address. Check the tunnel and retry.');
        continue;
      }
      const requestedAt = tunnel ? undefined : (slot.requestedAt ?? Date.now());
      if (slot.tunnelId !== found.id || slot.requestedAt !== requestedAt || slot.agentId !== data.agent_id)
        this.put({ ...slot, agentId: data.agent_id, tunnelId: found.id, requestedAt });
      if (requestedAt && Date.now() - requestedAt >= addressWait) {
        invalid('playit.gg is still allocating an address. Check your account and retry.');
        continue;
      }
      this.failures.delete(slot.id);
      this.blocked.delete(slot.id);
      if (tunnel) this.tunnels.set(slot.id, tunnel);
    }
    if (!this.blocked.size) this.error = undefined;
  }
  async checkQuota(data: AgentData, key: string, signal: AbortSignal) {
    if (Date.now() - this.checkedAccount < 60_000) return;
    const account = await this.api.accountPorts(key, signal).catch(() => undefined);
    signal.throwIfAborted();
    this.checkedAccount = Date.now();
    if (!account) return; // The provider still enforces any limits outside this agent's scope.
    const local = new Set([...data.tunnels, ...data.pending].map((t) => t.id));
    this.otherPorts -= this.externalPorts;
    this.externalPorts = account.reduce(
      (total, t) => total + (local.has(t.id) || this.retired.has(t.id) ? 0 : t.port_count),
      0,
    );
    this.otherPorts += this.externalPorts;
  }
  async provision(data: AgentData, key: string, signal: AbortSignal, notify: () => void) {
    try {
      while (!this.blocked.size && !this.releasing.size) {
        signal.throwIfAborted();
        let slot = this.slots().find((s) => !s.tunnelId && !s.requestedAt && !this.failures.has(s.id));
        if (slot && this.slots().length + this.otherPorts > limit) {
          this.error = full;
          this.blocked.add(slot.id);
          this.failures.set(slot.id, full);
          break;
        }
        if (!slot) {
          if (!this.filling || !this.capacity()) break;
          slot = this.newSlot();
        }
        const pending = { ...slot, agentId: data.agent_id, requestedAt: Date.now() };
        // Persist before contacting the provider. A lost reply must not result
        // in a second allocation on retry or after a process restart.
        this.put(pending);
        notify();
        try {
          const tunnelId = await this.api.create(key, data.agent_id, slot.name, signal);
          signal.throwIfAborted();
          this.put({ ...pending, tunnelId });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof PlayitError && ['validation', 'account', 'rejected'].includes(error.kind))
            this.put({ ...pending, requestedAt: undefined });
          this.error = failure(error);
          this.failures.set(slot.id, this.error);
          this.blocked.add(slot.id);
          break;
        }
      }
    } finally {
      this.filling = false;
    }
    return this.slots().some((s) => s.requestedAt && !this.failures.has(s.id));
  }
}
