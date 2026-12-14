import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { ProcessManager } from '../src/main/runtime/process';
import { portAvailable, queryStatus } from '../src/main/runtime/status';
import * as statusProtocol from '../src/main/runtime/status';
import type { ServerRecord } from '../src/shared/types';

let root: string;
let runtime: ProcessManager | undefined;
const children: ChildProcess[] = [];
beforeEach(async () => {
  root = path.resolve('.local', `runtime-concurrency-${randomUUID()}`);
  await fs.mkdir(root, { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.shutdown();
  runtime = undefined;
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill();
  await fs.rm(root, { recursive: true, force: true });
});
async function freePorts(count: number): Promise<number[]> {
  const listeners = Array.from({ length: count }, () => net.createServer());
  try {
    await Promise.all(listeners.map(listener => new Promise<void>((resolve, reject) => {
      listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve);
    })));
    return listeners.map(listener => (listener.address() as net.AddressInfo).port);
  } finally {
    await Promise.all(listeners.map(listener => new Promise<void>(resolve => listener.close(() => resolve()))));
  }
}
const waitFor = async (check: () => boolean, timeout = 10000) => {
  const began = Date.now();
  while (!check()) {
    if (Date.now() - began > timeout) throw new Error('Runtime fixture condition timed out.');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
async function fixture(id: string, port: number): Promise<ServerRecord> {
  const directory = path.join(root, id);
  await fs.mkdir(directory);
  // A real Node subprocess serving the status protocol, never Minecraft or a game EULA acceptance.
  await fs.writeFile(path.join(directory, 'fixture.cjs'), `
const net = require('node:net'), fs = require('node:fs'), readline = require('node:readline');
const id = ${JSON.stringify(id)};
const varint = n => { const bytes=[]; do { let byte=n&127; n>>>=7; bytes.push(n?byte|128:byte); } while(n); return Buffer.from(bytes); };
const server = net.createServer(socket => socket.once('data', () => {
  const text = Buffer.from(JSON.stringify({version:{name:id,protocol:767},players:{online:0,max:20}}));
  const body = Buffer.concat([Buffer.from([0]),varint(text.length),text]);
  socket.end(Buffer.concat([varint(body.length),body]));
}));
server.listen(${port}, '127.0.0.1', () => { console.log(id+' child started '+process.pid); console.log('Done (0.1s)!'); });
readline.createInterface({input:process.stdin}).on('line', command => {
  fs.appendFileSync('commands.txt', id+':'+command+'\\n');
  console.log(id+' command '+command);
  if(command==='end') server.close(() => process.exit(0));
});
`);
  return { id, name: id, kind: 'velocity', minecraftVersion: '4.4.0', directory, status: 'stopped', port,
    minMemory: 256, maxMemory: 512, eulaAccepted: false, runtimeVerified: false, createdAt: '', jvmArgs: [],
    launch: { javaPath: process.execPath, args: ['-jar', 'fixture.jar'], cwd: directory } };
}
const fixtureSpawn = ((_binary: string, _args: string[], options: { cwd: string }) => {
  const child = spawn(process.execPath, [path.join(options.cwd, 'fixture.cjs')], options);
  children.push(child); return child;
}) as typeof spawn;

describe('independent server subprocesses', () => {
  it('surfaces a code-zero startup crash and a useful diagnostic without verifying the runtime', async () => {
    const [port] = await freePorts(1);
    const server = await fixture('early-exit', port);
    await fs.writeFile(path.join(server.directory, 'fixture.cjs'), "console.error('Mixin apply for mod example failed');");
    const statuses: string[] = [], errors: string[] = [];
    const verified = vi.fn();
    runtime = new ProcessManager({ emit: () => {}, spawnProcess: fixtureSpawn, onVerified: verified,
      onStatus: (_id, status, error) => { statuses.push(status); if (error) errors.push(error); },
    });
    await runtime.start(server);
    await waitFor(() => !runtime!.isRunning(server.id));
    expect(children[0].exitCode).toBe(0);
    expect(verified).not.toHaveBeenCalled();
    expect(statuses).toEqual(['starting', 'crashed']);
    expect(errors[0]).toMatch(/code 0 before reporting startup completion.*mod transformation failed/);
    expect(runtime.logs(server.id).at(-1)?.level).toBe('error');
  });

  it('discards a delayed successful ping from an earlier launch of the same server', async () => {
    const [port] = await freePorts(1);
    const server = await fixture('restarted', port);
    const file = path.join(server.directory, 'fixture.cjs');
    await fs.writeFile(file, "console.log('Done (0.1s)!');process.stdin.once('data',()=>process.exit(0));");
    let resolveStatus!: (status: statusProtocol.MinecraftStatus) => void;
    const query = vi.spyOn(statusProtocol, 'queryStatus').mockImplementationOnce(() =>
      new Promise(resolve => { resolveStatus = resolve; }));
    const statuses: string[] = [], errors: string[] = [];
    const verified = vi.fn();
    runtime = new ProcessManager({ emit: () => {}, spawnProcess: fixtureSpawn, onVerified: verified,
      onStatus: (_id, status, error) => { statuses.push(status); if (error) errors.push(error); },
    });
    await runtime.start(server);
    await waitFor(() => query.mock.calls.length === 1);
    runtime.command(server.id, 'exit-before-ready');
    await waitFor(() => !runtime!.isRunning(server.id));
    expect(errors[0]).toMatch(/before answering the Minecraft status check/);
    await fs.writeFile(file, "process.stdin.once('data',()=>process.exit(0));");
    await runtime.start(server);
    resolveStatus({ version: { name: 'previous', protocol: 767 }, players: { online: 0, max: 1 } });
    await new Promise(resolve => setImmediate(resolve));
    expect(verified).not.toHaveBeenCalled();
    expect(statuses).toEqual(['starting', 'crashed', 'starting']);
    await runtime.stop(server.id);
    expect(statuses.slice(-2)).toEqual(['stopping', 'stopped']);
    expect(errors).toHaveLength(1);
  });

  it('lets slow world saves finish after 45 seconds and sends one command across overlapping requests', async () => {
    const [port] = await freePorts(1);
    const server = await fixture('saving', port);
    server.kind = 'fabric'; server.eulaAccepted = true;
    await fs.writeFile(path.join(server.directory, 'eula.txt'), 'eula=true\n');
    await fs.writeFile(path.join(server.directory, 'fixture.cjs'), [
      "const fs = require('node:fs');",
      "require('node:readline').createInterface({ input: process.stdin }).on('line', line => {",
      "  if (line === 'stop') fs.appendFileSync('commands.txt', 'stop\\n');",
      "  if (line === 'finish-fixture') process.exit(0);",
      "});",
    ].join('\n'));
    const statuses: string[] = [];
    runtime = new ProcessManager({ emit: () => {}, spawnProcess: fixtureSpawn, onVerified: () => {},
      onStatus: (_id, status) => { statuses.push(status); },
    });
    await runtime.start(server);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stopping = Promise.all([runtime.stop(server.id), runtime.stop(server.id)]);
      await vi.advanceTimersByTimeAsync(65_000);
      expect(runtime.logs(server.id).some(line => /Still waiting for shutdown/.test(line.text))).toBe(true);
      expect(runtime.isRunning(server.id)).toBe(true);
      children[0].stdin!.write('finish-fixture\n');
      await stopping;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
    expect(statuses).toEqual(['starting', 'stopping', 'stopped']);
    expect(await fs.readFile(path.join(server.directory, 'commands.txt'), 'utf8')).toBe('stop\n');
  });

  it('reports an unsuccessful graceful shutdown without triggering crash recovery', async () => {
    const [port] = await freePorts(1);
    const server = await fixture('failed-shutdown', port);
    await fs.writeFile(path.join(server.directory, 'fixture.cjs'), "process.stdin.once('data',()=>process.exit(7));");
    const statuses: string[] = [], errors: string[] = [];
    runtime = new ProcessManager({ emit: () => {}, spawnProcess: fixtureSpawn, onVerified: () => {},
      onStatus: (_id, status, error) => { statuses.push(status); if (error) errors.push(error); },
    });
    await runtime.start(server);
    await expect(runtime.stop(server.id)).rejects.toThrow(/code 7 during shutdown/);
    expect(statuses).toEqual(['starting', 'stopping', 'stopped']);
    expect(errors[0]).toMatch(/code 7 during shutdown/);
    expect(runtime.isRunning(server.id)).toBe(false);
  });

  it('runs two servers concurrently with isolated ports, commands, logs, restart and shutdown', async () => {
    const [portA, portB] = await freePorts(2);
    const [a, b] = await Promise.all([fixture('server-a', portA), fixture('server-b', portB)]);
    const verified: string[] = [], statuses = new Map<string, string[]>();
    runtime = new ProcessManager({ emit: () => {}, spawnProcess: fixtureSpawn,
      onVerified: id => { verified.push(id); },
      onStatus: (id, status) => { const prior = statuses.get(id) ?? []; prior.push(status); statuses.set(id, prior); },
    });
    await Promise.all([runtime.start(a), runtime.start(b)]);
    await waitFor(() => verified.includes(a.id) && verified.includes(b.id));
    expect(children).toHaveLength(2);
    expect(children[0].pid).not.toBe(children[1].pid);
    expect(runtime.isRunning(a.id) && runtime.isRunning(b.id)).toBe(true);
    expect((await queryStatus(portA)).version?.name).toBe(a.id);
    expect((await queryStatus(portB)).version?.name).toBe(b.id);
    runtime.command(a.id, 'only-a'); runtime.command(b.id, 'only-b');
    await waitFor(() => runtime!.logs(a.id).some(line => line.text === 'server-a command only-a') && runtime!.logs(b.id).some(line => line.text === 'server-b command only-b'));
    expect(await fs.readFile(path.join(a.directory, 'commands.txt'), 'utf8')).toBe('server-a:only-a\n');
    expect(await fs.readFile(path.join(b.directory, 'commands.txt'), 'utf8')).toBe('server-b:only-b\n');
    expect(runtime.logs(a.id).some(line => line.text.includes('server-b'))).toBe(false);
    expect(runtime.logs(b.id).some(line => line.text.includes('server-a'))).toBe(false);

    await runtime.stop(a.id);
    expect(runtime.isRunning(a.id)).toBe(false);
    expect(await portAvailable(portA)).toBe(true);
    expect(runtime.isRunning(b.id)).toBe(true);
    expect(statuses.get(b.id)).toEqual(['starting', 'running']);
    expect((await queryStatus(portB)).version?.name).toBe(b.id);
    runtime.command(b.id, 'still-b');
    await waitFor(() => runtime!.logs(b.id).some(line => line.text === 'server-b command still-b'));

    await runtime.start(a);
    await waitFor(() => verified.filter(id => id === a.id).length === 2);
    expect(children).toHaveLength(3);
    expect(runtime.isRunning(a.id) && runtime.isRunning(b.id)).toBe(true);
    await runtime.shutdown();
    expect(runtime.isRunning(a.id) || runtime.isRunning(b.id)).toBe(false);
    expect(children.every(child => child.exitCode === 0)).toBe(true);
    expect(await Promise.all([portAvailable(portA), portAvailable(portB)])).toEqual([true, true]);
    expect(statuses.get(a.id)).toEqual(['starting', 'running', 'stopping', 'stopped', 'starting', 'running', 'stopping', 'stopped']);
    expect(statuses.get(b.id)).toEqual(['starting', 'running', 'stopping', 'stopped']);
    for (const server of [a, b]) {
      await expect(fs.stat(path.join(server.directory, 'eula.txt'))).rejects.toThrow();
      const logDirectory = path.join(server.directory, '.ember', 'logs');
      const logs = await fs.readdir(logDirectory);
      expect(logs).toHaveLength(server.id === a.id ? 2 : 1);
      expect(logs.every(name => name.endsWith('.log'))).toBe(true);
      await vi.waitFor(async () => {
        const text = (await Promise.all(logs.map(name => fs.readFile(path.join(logDirectory, name), 'utf8')))).join('\n');
        expect(text).toContain(`${server.id} command only-${server.id === a.id ? 'a' : 'b'}`);
        expect(text).not.toContain(server.id === a.id ? 'server-b' : 'server-a');
      });
    }
  });

  it('reserves a starting port before delayed preflight allows a second server to race', async () => {
    const [port] = await freePorts(1);
    const [a, b] = await Promise.all([fixture('first', port), fixture('second', port)]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    const access = fs.access.bind(fs);
    vi.spyOn(fs, 'access').mockImplementation(async (file, mode) => {
      if (file === a.launch!.javaPath && !entered) { entered = true; await gate; }
      return access(file, mode);
    });
    const verified = new Set<string>();
    runtime = new ProcessManager({ emit: () => {}, onVerified: id => { verified.add(id); }, onStatus: () => {}, spawnProcess: fixtureSpawn });
    const firstStart = runtime.start(a);
    await waitFor(() => entered);
    await expect(runtime.start(b)).rejects.toThrow(/already in use/);
    expect(children).toHaveLength(0);
    expect(runtime.isRunning(a.id)).toBe(true);
    expect(runtime.isRunning(b.id)).toBe(false);
    release(); await firstStart;
    await waitFor(() => verified.has(a.id));
    expect(children).toHaveLength(1);
    expect((await queryStatus(port)).version?.name).toBe(a.id);
    await runtime.stop(a.id);
    await runtime.start(b);
    await waitFor(() => verified.has(b.id));
    expect(children).toHaveLength(2);
    expect((await queryStatus(port)).version?.name).toBe(b.id);
    await runtime.stop(b.id);
    expect(await portAvailable(port)).toBe(true);
  });

  it('prevents a delayed preflight from spawning after shutdown begins', async () => {
    const [port] = await freePorts(1);
    const server = await fixture('delayed', port);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    const access = fs.access.bind(fs);
    vi.spyOn(fs, 'access').mockImplementation(async (file, mode) => {
      if (file === server.launch!.javaPath) { entered = true; await gate; }
      return access(file, mode);
    });
    runtime = new ProcessManager({ emit: () => {}, onVerified: () => {}, onStatus: () => {}, spawnProcess: fixtureSpawn });
    const starting = runtime.start(server);
    const rejection = expect(starting).rejects.toThrow(/shutting down/);
    await waitFor(() => entered);
    const stopping = runtime.shutdown();
    release();
    await rejection; await stopping;
    expect(children).toHaveLength(0);
    expect(runtime.isRunning(server.id)).toBe(false);
    expect(await portAvailable(port)).toBe(true);
    await expect(runtime.start(server)).rejects.toThrow(/shutting down/);
  });
});
