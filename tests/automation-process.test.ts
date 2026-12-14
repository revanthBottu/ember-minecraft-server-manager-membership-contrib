import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { ServerAutomation } from '../src/main/automation';
import { ProcessManager } from '../src/main/runtime/process';
import { portAvailable, queryStatus } from '../src/main/runtime/status';
import type { ServerRecord } from '../src/shared/types';

let root: string, runtime: ProcessManager | undefined, automation: ServerAutomation | undefined;
const children: ChildProcess[] = [];
beforeEach(async () => { root = path.resolve('.local', `automation-process-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => {
  await Promise.all([automation?.shutdown(), runtime?.shutdown()]); automation = undefined; runtime = undefined;
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill();
  await fs.rm(root, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (check: () => boolean, timeout = 5000) => { const deadline = Date.now() + timeout; while (!check()) { if (Date.now() > deadline) throw new Error('Subprocess automation condition timed out.'); await sleep(20); } };

async function fixture() {
  const listener = net.createServer(); await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
  const file = path.join(root, 'fixture.cjs');
  // Real Node child with Minecraft status framing. It runs no Minecraft/proxy JAR and accepts no EULA.
  await fs.writeFile(file, `const net=require('node:net'),fs=require('node:fs'),readline=require('node:readline');
const v=n=>{const a=[];do{let b=n&127;n>>>=7;a.push(n?b|128:b);}while(n);return Buffer.from(a);};
fs.appendFileSync('pids.txt',process.pid+'\\n');
const listener=net.createServer(socket=>socket.once('data',()=>{const text=Buffer.from(JSON.stringify({version:{name:'Automation fixture',protocol:767},players:{online:0,max:20}}));const body=Buffer.concat([Buffer.from([0]),v(text.length),text]);socket.end(Buffer.concat([v(body.length),body]));}));
listener.listen(${port},'127.0.0.1',()=>console.log('Done (0.1s)!'));
readline.createInterface({input:process.stdin}).on('line',command=>{fs.appendFileSync('commands.txt',process.pid+':'+command+'\\n');if(command==='crash-now')process.exit(7);if(command==='end')listener.close(()=>process.exit(0));});`);
  let server: ServerRecord = { id: 'fixture', name: 'Automation fixture', kind: 'velocity', minecraftVersion: '4.4.0', directory: root, status: 'stopped', port, minMemory: 256, maxMemory: 512, eulaAccepted: false, runtimeVerified: false, createdAt: '', jvmArgs: [], autoRestart: true, autoStart: false, launch: { javaPath: process.execPath, args: [], cwd: root } };
  const statuses: string[] = [], automaticStarts: number[] = [];
  runtime = new ProcessManager({ emit: () => {}, onVerified: () => { server = { ...server, runtimeVerified: true }; }, onStatus: (_id, status, error) => { statuses.push(status); server = { ...server, status, error }; if (status === 'crashed') automation!.crashed(server.id, error); }, spawnProcess: ((_binary: string, _args: string[], options: object) => { const child = spawn(process.execPath, [file], options); children.push(child); return child; }) as typeof spawn });
  automation = new ServerAutomation({ servers: () => [server], get: () => server, running: id => runtime!.isRunning(id), busy: () => false, state: (_id, recovery) => { server = { ...server, recovery }; }, activity: () => {}, start: async (_id, valid) => { if (!valid()) throw new Error('Cancelled'); automaticStarts.push(Date.now()); await runtime!.start(server); } });
  await runtime.start(server); await waitFor(() => server.status === 'running');
  return { get server() { return server; }, statuses, automaticStarts, port };
}

describe('automation with real child lifecycle and real retry timers', () => {
  it('recovers an unexpected exit after ten seconds, then respects a manual stop without restarting', async () => {
    const test = await fixture(), firstPid = children[0].pid;
    const crashRequested = Date.now(); runtime!.command(test.server.id, 'crash-now');
    await waitFor(() => test.server.status === 'crashed');
    expect(children[0].exitCode).toBe(7); expect(test.server.recovery?.nextAttemptAt).toBeTruthy();
    await waitFor(() => children.length === 2 && test.server.status === 'running', 15000);
    expect(test.automaticStarts).toHaveLength(1); expect(test.automaticStarts[0] - crashRequested).toBeGreaterThanOrEqual(9900);
    expect(children[1].pid).not.toBe(firstPid); expect((await queryStatus(test.port)).version?.name).toBe('Automation fixture');
    // Same order as AppService's manual lifecycle action: invalidate/await automation, then stop.
    await automation!.cancel(test.server.id); await runtime!.stop(test.server.id);
    expect(children[1].exitCode).toBe(0); expect(test.server.recovery).toBeUndefined();
    await sleep(10300);
    expect(children).toHaveLength(2); expect(test.automaticStarts).toHaveLength(1); expect(runtime!.isRunning(test.server.id)).toBe(false);
    expect(test.statuses).toEqual(['starting', 'running', 'crashed', 'starting', 'running', 'stopping', 'stopped']);
    expect(await portAvailable(test.port)).toBe(true);
    expect((await fs.readFile(path.join(root, 'pids.txt'), 'utf8')).trim().split('\n')).toHaveLength(2);
    await expect(fs.stat(path.join(root, 'eula.txt'))).rejects.toThrow();
  });
  it('cancels a pending real crash retry on application shutdown with no late child spawn', async () => {
    const test = await fixture(); runtime!.command(test.server.id, 'crash-now');
    await waitFor(() => test.server.status === 'crashed' && !!test.server.recovery?.nextAttemptAt);
    await Promise.all([automation!.shutdown(), runtime!.shutdown()]);
    expect(test.server.recovery?.nextAttemptAt).toBeUndefined();
    await sleep(10300);
    expect(children).toHaveLength(1); expect(children[0].exitCode).toBe(7); expect(test.automaticStarts).toHaveLength(0);
    expect(runtime!.isRunning(test.server.id)).toBe(false); expect(await portAvailable(test.port)).toBe(true);
    expect((await fs.readFile(path.join(root, 'pids.txt'), 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});
