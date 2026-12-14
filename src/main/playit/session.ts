import { type AgentData, type Tunnel, PlayitApi, PlayitError } from './api';
import { type PlayitDaemon } from './daemon';
import { AgentGateway, GameRelay } from './relay';

export type Daemon = Pick<PlayitDaemon, 'install' | 'start' | 'stop'>;
export interface Route {
  serverId: string;
  gamePort: number;
  tunnel: Tunnel;
}
interface Binding {
  relay: GameRelay;
  route?: Route;
  ready: boolean;
}
interface Callbacks {
  changed(): void;
  failed(message: string): void;
}

// One agent serves multiple independent games. A closed relay remains blocked
// until this agent exits, even while its IPC view catches up to a change.
export class AgentSession {
  private bindings = new Map<string, Binding>();
  private abort = new AbortController();
  private gateway: AgentGateway;
  private started = false;
  private registered = false;
  private active = new Map<string, string>();
  readonly agentId: string;

  constructor(
    private daemon: Daemon,
    api: PlayitApi,
    key: string,
    data: AgentData,
    private callbacks: Callbacks,
  ) {
    this.agentId = data.agent_id;
    this.gateway = new AgentGateway({
      api,
      key,
      agentId: data.agent_id,
      permissions: data.permissions,
      selected: () =>
        [...this.bindings.values()].flatMap(({ relay, route }) =>
          route ? [{ tunnel: route.tunnel, port: relay.port }] : [],
        ),
      onError: (error) => {
        if (error.kind !== 'temporary') callbacks.failed(error.message);
      },
    });
  }
  ready(id: string) {
    return this.bindings.get(id)?.ready === true;
  }
  get online() {
    return this.registered;
  }
  drop(id: string) {
    const b = this.bindings.get(id);
    if (!b) return;
    b.relay.block();
    b.route = undefined;
    b.ready = false;
  }
  private activate(binding: Binding) {
    const { route, relay } = binding;
    binding.ready = !!(route && this.active.get(route.tunnel.id) === '127.0.0.1:' + relay.port);
    if (binding.ready && route) relay.allow(route.gamePort);
    else relay.block();
  }
  async sync(routes: Route[], valid: (route: Route) => boolean) {
    const signal = this.abort.signal;
    for (const id of this.bindings.keys()) if (!routes.some((route) => route.serverId === id)) this.drop(id);
    for (const route of routes) {
      signal.throwIfAborted();
      const id = route.serverId;
      if (!valid(route)) {
        this.drop(id);
        continue;
      }
      let binding = this.bindings.get(id);
      if (!binding) {
        const relay = new GameRelay();
        binding = { relay, ready: false };
        this.bindings.set(id, binding);
        await relay.open(signal);
        signal.throwIfAborted();
      }
      if (!valid(route)) {
        this.drop(id);
        continue;
      }
      if (binding.route?.gamePort !== route.gamePort || binding.route?.tunnel.id !== route.tunnel.id)
        this.drop(id);
      binding.route = route;
      this.activate(binding);
    }
    // playit.gg waits for agent registration to finish its setup wizard.
    // A linked but idle agent receives an empty set of allowed destinations.
    if (this.started) return;
    this.started = true;
    const base = await this.gateway.open();
    signal.throwIfAborted();
    try {
      await this.daemon.start(base, this.gateway.token, (running, error, active) => {
        if (signal.aborted) return;
        this.registered = running && !error;
        if (error) {
          this.callbacks.failed('The local playit.gg agent stopped. Retry the connection.');
          return;
        }
        this.active = new Map(running ? active?.map((t) => [t.id, t.destination]) : []);
        for (const [id, binding] of this.bindings) {
          if (!binding.route || !valid(binding.route)) this.drop(id);
          else this.activate(binding);
        }
        this.callbacks.changed();
      });
    } catch {
      if (!signal.aborted)
        throw new PlayitError('Could not start the verified playit.gg agent. Retry the connection.');
    }
  }
  async close() {
    this.registered = false;
    this.abort.abort();
    for (const b of this.bindings.values()) b.relay.block();
    this.gateway.close();
    try {
      await this.daemon.stop();
    } finally {
      for (const b of this.bindings.values()) b.relay.close();
      this.bindings.clear();
    }
  }
}
