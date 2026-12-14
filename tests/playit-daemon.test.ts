import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as binaries from "../src/main/playit/binary";
import { PlayitDaemon, readDaemonStatus } from "../src/main/playit/daemon";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn,
}));

const token = () => randomBytes(32).toString("hex");
const base = "http://127.0.0.1:42000";
let root: string;
let agent: PlayitDaemon;

beforeEach(async () => {
  const parent = path.resolve(".local/playit/daemon-tests");
  await fs.mkdir(parent, { recursive: true });
  root = await fs.mkdtemp(path.join(parent, "fixture-"));
  agent = new PlayitDaemon(root);
});
afterEach(async () => {
  await agent.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  spawn.mockReset();
  await fs.rm(root, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32" && process.arch === "x64")("verified playit.gg setup", () => {
  it("refuses redirected downloads from other hosts before requesting them", async () => {
    const fetch = vi.fn(async () => Response.redirect("https://example.invalid/agent", 302));
    vi.stubGlobal("fetch", fetch);
    await expect(agent.install()).rejects.toThrow("outside GitHub Releases");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects oversized, short and same-size corrupt responses and permits retry", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new ArrayBuffer(7_868_513)))
      .mockResolvedValueOnce(new Response("truncated"))
      .mockResolvedValueOnce(new Response(new ArrayBuffer(7_868_512)));
    vi.stubGlobal("fetch", fetch);
    await expect(agent.install()).rejects.toThrow("expected size");
    await expect(agent.install()).rejects.toThrow("verification");
    await expect(agent.install()).rejects.toThrow("verification");
    expect(await fs.readdir(path.join(root, "playit"))).toEqual([]);
  });

  it("refuses directory junctions and linked executables", async () => {
    const dir = path.join(root, "playit");
    const other = path.join(root, "other");
    await fs.mkdir(other);
    await fs.symlink(other, dir, "junction");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(agent.install()).rejects.toThrow(/junction/);
    await fs.unlink(dir);
    await fs.mkdir(dir);
    const file = path.join(other, "existing");
    await fs.writeFile(file, "keep");
    await fs.link(file, path.join(dir, "playitd-2.1.0.exe"));
    await expect(agent.install()).rejects.toThrow(/unlinked/);
    expect(await fs.readFile(file, "utf8")).toBe("keep");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks a cached executable before every launch and never executes an invalid replacement", async () => {
    await fs.mkdir(path.join(root, "playit"));
    const file = path.join(root, "playit", "playitd-2.1.0.exe");
    await fs.writeFile(file, Buffer.alloc(7_868_512));
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(agent.start(base, token(), vi.fn())).rejects.toThrow("download");
    expect(fetch).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("aborts an in-flight installation when stopping the agent", async () => {
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      start();
      await once(init.signal!, "abort");
      init.signal!.throwIfAborted();
    });
    const pending = agent.start(base, token(), vi.fn());
    const result = expect(pending).rejects.toThrow(/abort/i);
    await started;
    await agent.stop();
    await result;
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("private playit.gg process", () => {
  function localChild() {
    vi.spyOn(binaries, "ensurePlayitBinary").mockResolvedValue(path.join(root, "test.exe"));
    const child = Object.assign(new EventEmitter(), {
      pid: 1234,
      exitCode: null as number | null,
      signalCode: null,
      kill: vi.fn(),
    });
    spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    return child;
  }

  it("accepts only an exact numeric loopback base and fresh local token format", async () => {
    for (const input of [
      "http://127.0.0.1:0",
      "http://127.0.0.1:65536",
      base + "/other",
      base + "@example.invalid",
      "http://0.0.0.0:25565",
      "http://localhost:80",
    ])
      await expect(agent.start(input, token(), vi.fn())).rejects.toThrow(/Invalid local/);
    await expect(agent.start(base, randomUUID(), vi.fn())).rejects.toThrow(/Invalid local/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("can cancel immediately before a pending launch resolves", async () => {
    vi.spyOn(binaries, "ensurePlayitBinary").mockResolvedValue(path.join(root, "test.exe"));
    const start = agent.start(base, token(), vi.fn());
    const result = expect(start).rejects.toThrow(/abort/i);
    await agent.stop();
    await result;
    expect(spawn).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")(
    "isolates its process and kills only its own child on stop",
    async () => {
      const child = localChild();
      const secret = token();
      const onStatus = vi.fn();
      await agent.start(base, secret, onStatus);
      const [, args, options] = spawn.mock.calls[0];
      expect(options).toMatchObject({
        stdio: "ignore",
        shell: false,
        detached: false,
        windowsHide: true,
        env: { API_BASE: base },
      });
      expect(options.env).not.toHaveProperty("PATH");
      expect(options.env).not.toHaveProperty("CURSEFORGE_API_KEY");
      expect(JSON.stringify([args, options]).includes(secret)).toBe(false);
      await expect(agent.start(base, token(), vi.fn())).rejects.toThrow(/already/);
      const stopping = agent.stop();
      let done = false;
      const again = agent.stop().then(() => {
        done = true;
      });
      expect(child.kill).toHaveBeenCalledOnce();
      await new Promise((resolve) => setImmediate(resolve));
      expect(done).toBe(false);
      child.emit("exit");
      await Promise.all([stopping, again]);
      expect(done).toBe(true);
      expect(child.kill).toHaveBeenCalledOnce();
      expect(onStatus.mock.calls.every(([running, error]) => !running && !error)).toBe(true);
    },
  );

  it.runIf(process.platform === "win32")(
    "passes a disposable token through a pipe and reports an unexpected exit",
    async () => {
      const child = localChild();
      const secret = token();
      const report = vi.fn();
      await agent.start(base, secret, report);
      const [, args] = spawn.mock.calls[0];
      const reader = createConnection(args[args.indexOf("--secret-path") + 1]);
      let received = "";
      for await (const chunk of reader) received += chunk;
      expect(received === secret).toBe(true);
      expect(await fs.readdir(root)).toEqual([]);
      child.exitCode = 1;
      child.emit("exit");
      expect(report).toHaveBeenLastCalledWith(false, expect.stringMatching(/unexpected/), []);
      expect(child.kill).not.toHaveBeenCalled();
    },
  );
});

async function readFixture(overrides: Record<string, unknown>, tunnels: unknown[] = []) {
  const pipe =
    process.platform === "win32" ? "\\\\.\\pipe\\ember-fixture-" + randomUUID() : path.join(root, "ipc");
  const pid = process.pid;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    const send = (frame: object) => socket.write(JSON.stringify(frame) + "\n");
    send({ message_kind: "hello", data: { protocol: { ipc_version: 3 } } });
    socket.on("data", (data) => {
      const { request_id, request } = JSON.parse(data.toString());
      const response =
        request.type === "get_status"
          ? {
              type: "status",
              data: { pid, socket_path: pipe, phase: "running", has_secret: true, ...overrides },
            }
          : { type: "state", data: { state: "running", data: { tunnels, notices: [] } } };
      send({ message_kind: "response", data: { ipc_version: 3, request_id, response } });
    });
  });
  server.listen(pipe);
  await once(server, "listening");
  try {
    return await readDaemonStatus(pipe, pid, new AbortController().signal);
  } finally {
    server.close();
  }
}

describe("playit.gg IPC", () => {
  it("publishes only active tunnel IDs and destinations after both readiness checks", async () => {
    const active = { id: randomUUID(), destination: "127.0.0.1:25565" };
    const routes = [
      { ...active, is_disabled: false, display_address: "unused.invalid" },
      { ...active, id: randomUUID(), is_disabled: true },
    ];
    expect(await readFixture({}, routes)).toEqual([active]);
    expect(await readFixture({ phase: "starting" }, routes)).toBeNull();
    expect(await readFixture({ has_secret: false }, routes)).toBeNull();
    expect(await readFixture({}, [{ id: "bad" }])).toBeNull();
  });

  it("rejects mismatched PID, socket and account limit errors", async () => {
    await expect(readFixture({ pid: process.pid + 1 })).rejects.toThrow("identity");
    await expect(readFixture({ socket_path: "unexpected" })).rejects.toThrow("identity");
    await expect(readFixture({ phase: "disabled_over_limit" })).rejects.toThrow("limit");
  });
});
