import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ensurePlayitBinary } from "./binary";

interface ActiveTunnel {
  id: string;
  destination: string;
}
type Listener = (running: boolean, error?: string, tunnels?: ActiveTunnel[]) => void;
const newPipe = () => "\\\\.\\pipe\\ember-playit-" + randomUUID();
const ipcVersion = 3;
class DaemonError extends Error {}

// Send only Ember's one-use loopback token. Neither a playit.gg credential nor
// the temporary token belongs in the child command line, environment or files.
async function serveToken(token: string, signal: AbortSignal) {
  const name = newPipe();
  const server = createServer((socket) => {
    server.close();
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.end(token);
  });
  server.maxConnections = 1;
  server.listen({ path: name, signal });
  await once(server, "listening", { signal });
  server.on("error", () => server.close());
  return name;
}

const tunnel = z.object({
  id: z.guid(),
  destination: z.string().max(300),
  is_disabled: z.boolean(),
});
const reply = z.object({
  message_kind: z.literal("response"),
  data: z.object({
    ipc_version: z.literal(ipcVersion),
    request_id: z.number(),
    response: z.object({ type: z.string(), data: z.unknown() }),
  }),
});
const status = z.object({
  pid: z.number(),
  socket_path: z.string(),
  phase: z.string(),
  has_secret: z.boolean(),
});
const state = z.object({ state: z.literal("running"), data: z.object({ tunnels: z.array(tunnel) }) });

// The daemon can be running before it has fetched its routes. Require both the
// registered service status and the loaded lifecycle snapshot for readiness.
export async function readDaemonStatus(pipe: string, pid: number, signal: AbortSignal) {
  const socket = createConnection({
    path: pipe,
    signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
  });
  const request = (request_id: number, type: string) =>
    socket.write(JSON.stringify({ ipc_version: ipcVersion, request_id, request: { type } }) + "\n");
  let buffer = "";
  let step = 0;
  try {
    socket.setEncoding("utf8");
    for await (const chunk of socket) {
      buffer += chunk;
      if (buffer.length > 256 * 1024) throw new DaemonError("The playit.gg status reply is too large.");
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (step === 0) {
          if (line?.message_kind !== "hello" || line.data?.protocol?.ipc_version !== ipcVersion)
            throw new DaemonError("Unexpected playit.gg agent protocol.");
          request(++step, "get_status");
          continue;
        }
        const { data } = reply.parse(line);
        if (data.request_id !== step) throw new DaemonError("Unexpected playit.gg agent response.");
        if (step === 1 && data.response.type === "status") {
          const info = status.parse(data.response.data);
          // The IPC listener can come up just before the first status is published.
          if (info.pid === 0 && info.socket_path === "" && info.phase === "starting") return null;
          if (info.pid !== pid || info.socket_path !== pipe)
            throw new DaemonError("The playit.gg process identity changed.");
          if (info.phase === "disabled_over_limit")
            throw new DaemonError("The playit.gg account has reached its agent limit.");
          if (["has_invalid_secret", "waiting_for_secret"].includes(info.phase))
            throw new DaemonError("The local playit.gg session could not initialize.");
          if (info.phase !== "running" || !info.has_secret) return null;
          request(++step, "get_state");
          continue;
        }
        if (step !== 2 || data.response.type !== "state")
          throw new DaemonError("Unexpected playit.gg agent status.");
        const snapshot = state.safeParse(data.response.data);
        if (!snapshot.success) return null;
        return snapshot.data.data.tunnels
          .filter((t) => !t.is_disabled)
          .map(({ id, destination }) => ({ id, destination }))
          .sort((a, b) => a.id.localeCompare(b.id));
      }
    }
    throw new Error("IPC disconnected.");
  } finally {
    socket.destroy();
  }
}

async function monitor(pipe: string, pid: number, signal: AbortSignal, report: Listener) {
  let lastReadyAt = Date.now();
  let previous: string | undefined;
  while (!signal.aborted) {
    let routes: ActiveTunnel[] | null = null;
    try {
      routes = await readDaemonStatus(pipe, pid, signal);
    } catch (error) {
      if (error instanceof DaemonError) throw error;
      // Windows may need a moment to make a newly created named pipe available.
    }
    signal.throwIfAborted();
    if (routes) lastReadyAt = Date.now();
    if (Date.now() - lastReadyAt > 90_000)
      throw new DaemonError("The playit.gg agent could not connect. Check your network and retry.");
    const signature = JSON.stringify(routes);
    if (signature !== previous) {
      previous = signature;
      report(routes !== null, undefined, routes ?? []);
    }
    await delay(1500, undefined, { signal });
  }
}

export class PlayitDaemon {
  private installation?: { abort: AbortController; promise: Promise<string> };
  private session?: { abort: AbortController; child?: ChildProcess };
  private stopping?: Promise<void>;

  constructor(private root: string) {}

  private binary(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.installation) return this.installation.promise;
    const abort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const promise = ensurePlayitBinary(this.root, combined).finally(() => {
      if (this.installation?.abort === abort) this.installation = undefined;
    });
    this.installation = { abort, promise };
    return promise;
  }

  async install(signal?: AbortSignal) {
    await this.binary(signal);
  }

  async start(apiBase: string, token: string, onStatus: Listener) {
    const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(apiBase);
    if (!match || Number(match[1]) > 65535 || !/^[a-f0-9]{64}$/i.test(token))
      throw new Error("Invalid local playit.gg session.");
    if (this.session) throw new Error("The playit.gg agent is already starting or running.");
    const abort = new AbortController();
    const { signal } = abort;
    this.session = { abort };
    const fail = (message: string) => {
      if (signal.aborted) return;
      void this.stop();
      onStatus(false, message, []);
    };
    try {
      if (this.stopping) await this.stopping;
      const exe = await this.binary(signal);
      signal.throwIfAborted();
      const pipe = newPipe();
      const secret = await serveToken(token, signal);
      signal.throwIfAborted();
      const cwd = path.dirname(exe);
      const child = spawn(
        exe,
        ["--socket-path", pipe, "--secret-path", secret, "--cert-dir", path.join(cwd, "certs")],
        {
          cwd,
          windowsHide: true,
          stdio: "ignore",
          shell: false,
          detached: false,
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
            API_BASE: apiBase,
            NO_PROXY: "*",
            PLAYIT_LOG: "off",
          },
        },
      );
      this.session.child = child;
      child.on("error", () => fail("Could not run the playit.gg agent."));
      child.once("exit", () => fail("The playit.gg agent stopped unexpectedly."));
      await once(child, "spawn", { signal });
      signal.throwIfAborted();
      if (!child.pid) throw new Error("The playit.gg agent did not start.");
      void monitor(pipe, child.pid, signal, onStatus).catch((error) => {
        fail(error instanceof DaemonError ? error.message : "Could not verify the playit.gg agent.");
      });
    } catch (error) {
      if (!signal.aborted) await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    const session = this.session;
    const installation = this.installation;
    if (!session && !installation) return this.stopping;
    this.session = undefined;
    this.installation = undefined;
    session?.abort.abort();
    installation?.abort.abort();
    const child = session?.child;
    let exited: Promise<unknown> | undefined;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
      child.kill();
    }
    // The manager may call stop() again from an error callback. Hold relay
    // reservations through the same child exit in every caller.
    const pending = Promise.allSettled([this.stopping, exited, installation?.promise]).then(() => {});
    this.stopping = pending;
    await pending;
    if (this.stopping === pending) this.stopping = undefined;
  }
}
