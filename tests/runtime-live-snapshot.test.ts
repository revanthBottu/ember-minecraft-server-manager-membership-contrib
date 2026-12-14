import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { ProcessManager, SNAPSHOT_RECOVERY_FILE } from '../src/main/runtime/process';
import { BackupManager, captureStableDirectory } from '../src/main/runtime/backups';
import { extractZip } from '../src/main/files/safety';
import { queryStatus } from '../src/main/runtime/status';
import type { ServerRecord } from '../src/shared/types';

let root: string, runtime: ProcessManager | undefined, child: ChildProcess | undefined;
beforeEach(async () => { root = path.resolve('.local', `live-snapshot-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { vi.restoreAllMocks(); await runtime?.shutdown(); runtime = undefined; child = undefined; await fs.rm(root, { recursive: true, force: true }); });
const waitFor = async (predicate: () => boolean) => { const deadline = Date.now() + 5000; while (!predicate()) { if (Date.now() > deadline) throw new Error('Fixture timed out.'); await new Promise(resolve => setTimeout(resolve, 10)); } };
async function fixture(options: { kind?: ServerRecord['kind']; version?: string; alreadyOff?: boolean; missingOff?: boolean; rejectFlush?: boolean; missingOn?: boolean; chatFlush?: boolean } = {}) {
  const listener = net.createServer(); await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as net.AddressInfo).port; await new Promise<void>(resolve => listener.close(() => resolve()));
  const directory = path.join(root, 'server'); await fs.mkdir(path.join(directory, 'world'), { recursive: true });
  // Inert Node subprocess: this fixture never executes Minecraft or accepts its EULA.
  await fs.writeFile(path.join(directory, 'eula.txt'), 'eula=true\n');
  await fs.writeFile(path.join(directory, 'world', 'level.dat'), 'before save');
  const file = path.join(directory, 'fixture.cjs');
  await fs.writeFile(file, `const net=require('node:net'),fs=require('node:fs'),readline=require('node:readline');
const v=n=>{const a=[];do{let b=n&127;n>>>=7;a.push(n?b|128:b);}while(n);return Buffer.from(a);};
const server=net.createServer(socket=>socket.once('data',()=>{const json=Buffer.from(JSON.stringify({version:{name:'Live snapshot fixture',protocol:767},players:{online:0,max:20}}));const body=Buffer.concat([Buffer.from([0]),v(json.length),json]);socket.end(Buffer.concat([v(body.length),body]));}));
const say=text=>console.log(${options.version==='26.4' ? "'[11:47:01] [Server thread/INFO]: System chat: '" : "'[Server thread/INFO]: '"}+text);
let saving=${!options.alreadyOff},missingOn=${!!options.missingOn};
server.listen(${port},'127.0.0.1',()=>{say('Automatic saving is now disabled');say('Saved the game');say('Done (0.1s)!');});
readline.createInterface({input:process.stdin}).on('line',command=>{
fs.appendFileSync('commands.txt',command+'\\n');
if(command==='save-off'){say('Recovery marker present: '+fs.existsSync('.ember/live-snapshot-recovery.json'));if(${!!options.missingOff})return;if(!saving)say('Saving is already turned off');else{saving=false;say('Automatic saving is now disabled');}}
else if(command==='save-all'||command==='save-all flush'){if(${!!options.rejectFlush})return say('Unknown or incomplete command, see below for error');if(${!!options.chatFlush}){say('<Player> Saved the game');say('Echo: Saved the game');say('[Plugin] Saved the game');return;}fs.writeFileSync('world/level.dat','flushed snapshot data');say('Saved the game');}
else if(command==='save-on'){if(missingOn)return;saving=true;say('Automatic saving is now enabled');}
else if(command==='allow-save-on'){missingOn=false;say('save-on replies enabled');}
else if(command==='stop'||command==='end'){fs.writeFileSync('exit-saving.txt',String(saving));server.close(()=>process.exit(0));}
else say('Received '+command);
});`);
  const server: ServerRecord = { id: 'fixture', name: 'Live snapshot fixture', kind: options.kind ?? 'vanilla', minecraftVersion: options.version ?? '1.21.1', directory, status: 'stopped', port, minMemory: 256, maxMemory: 512, createdAt: '', jvmArgs: [], runtimeVerified: false, eulaAccepted: true, launch: { javaPath: process.execPath, args: [], cwd: directory } };
  let verified = false;
  runtime = new ProcessManager({ emit: () => {}, onStatus: () => {}, onVerified: () => { verified = true; }, snapshotCommandTimeoutMs: 200, spawnProcess: ((_binary: string, _args: string[], settings: object) => { child = spawn(process.execPath, [file], settings); return child; }) as typeof spawn });
  await runtime.start(server); await waitFor(() => verified); server.status = 'running';
  return server;
}
const commands = (server: ServerRecord) => fs.readFile(path.join(server.directory, 'commands.txt'), 'utf8');

describe('live save lease', () => {
  it('recognizes Vanilla 26.4 system feedback and removes command listeners after repeated snapshots', async () => {
    const server = await fixture({version:'26.4'});
    const count = child!.listenerCount('close');
    for (let i = 0; i < 6; i++) {
      await runtime!.withLiveSnapshot(server, async mode => expect(mode).toBe('live-save'));
      expect(child!.listenerCount('close')).toBe(count);
    }
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n'.repeat(6));
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
  });
  it('does not accept player messages or plugin echoes inside 26.4 system feedback',async()=>{
    const server=await fixture({version:'26.4',chatFlush:true});
    const capture=vi.fn();
    await expect(runtime!.withLiveSnapshot(server,capture)).rejects.toThrow(/could not confirm save-all flush/);
    expect(capture).not.toHaveBeenCalled();
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
  });
  it('removes an incomplete recovery marker on a disk failure before save-off and permits a later backup',async()=>{
    const server=await fixture();
    const marker=path.join(server.directory,SNAPSHOT_RECOVERY_FILE);
    const open=fs.open.bind(fs);
    let first=true;
    vi.spyOn(fs,'open').mockImplementation(async (...args: Parameters<typeof fs.open>)=>{
      const handle=await open(...args);
      if (args[0]===marker && first) {first=false;handle.sync=async()=>{throw new Error('Disk full');};}
      return handle;
    });
    await expect(runtime!.withLiveSnapshot(server,async()=>{})).rejects.toThrow('Disk full');
    await expect(fs.stat(marker)).rejects.toMatchObject({code:'ENOENT'});
    await runtime!.withLiveSnapshot(server,async()=>{});
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
  });
  it('stages a restorable world after fresh save acknowledgements while the same process stays online', async () => {
    const server = await fixture(); const pid = child!.pid;
    const manager = new BackupManager({ root, runtime });
    const backup = await manager.create(server);
    expect(backup.snapshot?.mode).toBe('live-save'); expect(backup.snapshot?.warnings.join(' ')).toMatch(/not an atomic/);
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
    expect(runtime!.logs(server.id).some(line => line.text.includes('Recovery marker present: true'))).toBe(true);
    expect(child!.pid).toBe(pid); expect(child!.exitCode).toBeNull(); expect((await queryStatus(server.port)).version?.name).toBe('Live snapshot fixture');
    const restored = path.join(root, 'restored'); await extractZip(backup.path, restored);
    expect(await fs.readFile(path.join(restored, 'world', 'level.dat'), 'utf8')).toBe('flushed snapshot data');
    // The snapshot was staged before save-on, then compressed after saving was restored.
    expect(await fs.readFile(path.join(restored, 'commands.txt'), 'utf8')).toBe('save-off\nsave-all flush\n');
    await expect(fs.stat(path.join(restored, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
    await expect(manager.restore(server, backup)).rejects.toThrow(/Stop/);
  });
  it('blocks conflicting console commands and a second lease while allowing ordinary commands', async () => {
    const server = await fixture();
    await runtime!.withLiveSnapshot(server, async () => {
      for (const command of ['save-on', '/save-off', 'minecraft:save-all flush', 'stop', 'execute run save-on', 'reload']) expect(() => runtime!.command(server.id, command)).toThrow(/live backup/);
      await expect(runtime!.stop(server.id)).rejects.toThrow(/live backup/);
      await expect(runtime!.withLiveSnapshot(server, async () => {})).rejects.toThrow(/already/);
      runtime!.command(server.id, 'list');
    });
    expect(await commands(server)).toBe('save-off\nsave-all flush\nlist\nsave-on\n');
  });
  it('restores saving after staging fails and removes the recovery marker only after acknowledgement', async () => {
    const server = await fixture();
    await expect(runtime!.withLiveSnapshot(server, async () => { throw new Error('Disk full'); })).rejects.toThrow('Disk full');
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
    expect(child!.exitCode).toBeNull();
  });
  it('preserves a pre-existing disabled autosave state', async () => {
    const server = await fixture({ alreadyOff: true }); let warnings: string[] = [];
    await runtime!.withLiveSnapshot(server, async (_mode, notes) => { warnings = notes; });
    expect(await commands(server)).toBe('save-off\nsave-all flush\n'); expect(warnings.join(' ')).toMatch(/left disabled/);
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
  });
  it('does not accept old log acknowledgements and still attempts save-on after a timeout', async () => {
    const server = await fixture({ missingOff: true }); const capture = vi.fn();
    await expect(runtime!.withLiveSnapshot(server, capture)).rejects.toThrow(/could not confirm save-off/);
    expect(capture).not.toHaveBeenCalled(); expect(await commands(server)).toBe('save-off\nsave-on\n');
  });
  it('rejects unsupported save commands instead of representing a flushed snapshot', async () => {
    const server = await fixture({ rejectFlush: true }); const capture = vi.fn();
    await expect(runtime!.withLiveSnapshot(server, capture)).rejects.toThrow(/rejected save-all/);
    expect(capture).not.toHaveBeenCalled(); expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
  });
  it('does not treat player chat or plugin echoes as successful save acknowledgements', async () => {
    const server = await fixture({ chatFlush: true }); const capture = vi.fn();
    await expect(runtime!.withLiveSnapshot(server, capture)).rejects.toThrow(/could not confirm save-all flush/);
    expect(capture).not.toHaveBeenCalled(); expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\n');
  });
  it('retains a recovery record if save-on is unconfirmed and recovers the same child before the next lease', async () => {
    const server = await fixture({ missingOn: true });
    await expect(runtime!.withLiveSnapshot(server, async () => {})).rejects.toThrow(/restoration could not be confirmed/);
    const recovery = JSON.parse(await fs.readFile(path.join(server.directory, SNAPSHOT_RECOVERY_FILE), 'utf8')); expect(recovery.pid).toBe(child!.pid); expect(recovery.restoreSaving).toBe(true);
    runtime!.command(server.id, 'allow-save-on'); await waitFor(() => runtime!.logs(server.id).some(line => line.text.includes('save-on replies enabled')));
    await runtime!.withLiveSnapshot(server, async () => {});
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\nallow-save-on\nsave-on\nsave-off\nsave-all flush\nsave-on\n');
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
  });
  it('rejects lifecycle changes during capture and retains recovery evidence', async () => {
    const server = await fixture();
    await expect(runtime!.withLiveSnapshot(server, async () => { await runtime!.stop(server.id, true); })).rejects.toThrow(/process changed or stopped/);
    expect(runtime!.isRunning(server.id)).toBe(false); expect(await fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).toBeTruthy();
  });
  it('restores saving before an independent application shutdown stops the process', async () => {
    const server = await fixture(); let release!: () => void; let entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const backup = runtime!.withLiveSnapshot(server, async () => { entered = true; await gate; });
    const rejection = expect(backup).rejects.toThrow(/shutting down/);
    await waitFor(() => entered); const stopping = runtime!.shutdown(); release(); await rejection; await stopping;
    expect(await commands(server)).toBe('save-off\nsave-all flush\nsave-on\nstop\n'); expect(await fs.readFile(path.join(server.directory, 'exit-saving.txt'), 'utf8')).toBe('true');
  });
  it('does not enable previously disabled saving when shutdown cancels before save-off was sent', async () => {
    const server = await fixture({ alreadyOff: true }); let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; }), open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === path.join(server.directory, SNAPSHOT_RECOVERY_FILE) && args[1] === 'wx') { const sync = handle.sync.bind(handle); handle.sync = async () => { entered = true; await gate; return sync(); }; }
      return handle;
    });
    const capture = vi.fn(), backup = runtime!.withLiveSnapshot(server, capture);
    const rejection = expect(backup).rejects.toThrow(/shutting down/);
    await waitFor(() => entered); const shutdown = runtime!.shutdown(); release(); await rejection; await shutdown;
    expect(capture).not.toHaveBeenCalled(); expect(await commands(server)).toBe('stop\n');
    expect(await fs.readFile(path.join(server.directory, 'exit-saving.txt'), 'utf8')).toBe('false');
    await expect(fs.stat(path.join(server.directory, SNAPSHOT_RECOVERY_FILE))).rejects.toThrow();
  });
  it('uses ordinary save-all for legacy Minecraft and discloses the weaker flush guarantee', async () => {
    const server = await fixture({ version: '1.12.2' }); let warnings: string[] = [];
    await runtime!.withLiveSnapshot(server, async (_mode, notes) => { warnings = notes; });
    expect(await commands(server)).toBe('save-off\nsave-all\nsave-on\n'); expect(warnings.join(' ')).toMatch(/without flush/);
  });
  it.each(['folia', 'custom', 'velocity'] as const)('keeps %s running with explicit live-file consistency limits', async kind => {
    const server = await fixture({ kind }); const pid = child!.pid;
    const backup = await new BackupManager({ root, runtime }).create(server);
    expect(backup.snapshot?.mode).toBe('live-files'); expect(backup.snapshot?.warnings.join(' ')).toMatch(/not an atomic or guaranteed consistent/);
    await expect(fs.stat(path.join(server.directory, 'commands.txt'))).rejects.toThrow(); expect(child!.pid).toBe(pid); expect(child!.exitCode).toBeNull();
  });
});

describe('stable file staging', () => {
  it('retries a file replaced between its path check and opening the handle', async () => {
    const source = path.join(root, 'source'), target = path.join(root, 'target'); await fs.mkdir(source);
    const file = path.join(source, 'level.dat'); await fs.writeFile(file, 'old');
    const open = fs.open.bind(fs); let changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === file && !changed) { changed = true; await fs.writeFile(file, 'replacement content'); }
      return open(...args);
    });
    const warnings: string[] = []; await captureStableDirectory(source, target, warnings);
    expect(await fs.readFile(path.join(target, 'level.dat'), 'utf8')).toBe('replacement content'); expect(warnings.join(' ')).toMatch(/retried successfully/);
  });
  it('retries a temporary missing path while a writer replaces a file', async () => {
    const source = path.join(root, 'source'), target = path.join(root, 'target'); await fs.mkdir(source);
    const file = path.join(source, 'level.dat'); await fs.writeFile(file, 'stable after rename');
    const open = fs.open.bind(fs); let interrupted = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === file && !interrupted) { interrupted = true; throw Object.assign(new Error('Temporary rename window'), { code: 'ENOENT' }); }
      return open(...args);
    });
    const warnings: string[] = []; await captureStableDirectory(source, target, warnings);
    expect(await fs.readFile(path.join(target, 'level.dat'), 'utf8')).toBe('stable after rename'); expect(warnings.join(' ')).toMatch(/retried successfully/);
  });
  it('retries a file changed during its first read and captures its later stable contents', async () => {
    const source = path.join(root, 'source'), target = path.join(root, 'target'); await fs.mkdir(source);
    const file = path.join(source, 'level.dat'); await fs.writeFile(file, 'original');
    const open = fs.open.bind(fs); let changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === file) { const read = handle.read.bind(handle); handle.read = (async (...readArgs: Parameters<typeof handle.read>) => { const result = await read(...readArgs); if (!changed) { changed = true; await fs.writeFile(file, 'new stable contents'); } return result; }) as typeof handle.read; }
      return handle;
    });
    const warnings: string[] = []; await captureStableDirectory(source, target, warnings);
    expect(await fs.readFile(path.join(target, 'level.dat'), 'utf8')).toBe('new stable contents'); expect(warnings.join(' ')).toMatch(/retried successfully/);
  });
  it('refuses a persistently changing file after bounded retries', async () => {
    const source = path.join(root, 'source'), target = path.join(root, 'target'); await fs.mkdir(source);
    const file = path.join(source, 'level.dat'); await fs.writeFile(file, 'original');
    const open = fs.open.bind(fs); let changes = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === file) { const read = handle.read.bind(handle); let changed = false; handle.read = (async (...readArgs: Parameters<typeof handle.read>) => { const result = await read(...readArgs); if (!changed) { changed = true; await fs.writeFile(file, `changed-${++changes}`); } return result; }) as typeof handle.read; }
      return handle;
    });
    await expect(captureStableDirectory(source, target)).rejects.toThrow(/three attempts/); expect(changes).toBe(3);
    await expect(fs.stat(path.join(target, 'level.dat'))).rejects.toThrow();
  });
  it('allows a legacy region file to finish delayed writes without accepting the changing bytes',async()=>{
    const source=path.join(root,'source'),target=path.join(root,'target');
    await fs.mkdir(path.join(source,'region'),{recursive:true});
    const file=path.join(source,'region','r.-1.0.mca');
    await fs.writeFile(file,'before');
    const open=fs.open.bind(fs);let changes=0;
    vi.spyOn(fs,'open').mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
      if(args[0]===file && changes<3)await fs.appendFile(file,String(++changes));
      return open(...args);
    });
    const warnings:string[]=[];
    await captureStableDirectory(source,target,warnings);
    expect(changes).toBe(3);
    expect(warnings.join(' ')).toContain('retried successfully');
    expect(await fs.readFile(path.join(target,'region','r.-1.0.mca'),'utf8')).toBe('before123');
  });
  it('excludes live locks, pending transactions, recovery marker and actively written logs', async () => {
    const source = path.join(root, 'source'), target = path.join(root, 'target'); await fs.mkdir(source);
    for (const relative of ['world/session.lock', 'logs/latest.log', '.ember/logs/old.log', '.ember-transactions/pending.jar', SNAPSHOT_RECOVERY_FILE, 'world/level.dat']) { await fs.mkdir(path.dirname(path.join(source, relative)), { recursive: true }); await fs.writeFile(path.join(source, relative), relative); }
    await captureStableDirectory(source, target);
    expect(await fs.readFile(path.join(target, 'world/level.dat'), 'utf8')).toBe('world/level.dat');
    for (const relative of ['world/session.lock', 'logs', '.ember/logs', '.ember-transactions', SNAPSHOT_RECOVERY_FILE]) await expect(fs.stat(path.join(target, relative))).rejects.toThrow();
  });
  it('rejects junctions and a destination inside the active source', async () => {
    const source = path.join(root, 'source'), outside = path.join(root, 'outside'); await fs.mkdir(source); await fs.mkdir(outside);
    await expect(captureStableDirectory(source, path.join(source, 'snapshot'))).rejects.toThrow(/outside/);
    await fs.symlink(outside, path.join(source, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(captureStableDirectory(source, path.join(root, 'target'))).rejects.toThrow(/symbolic link/);
  });
});
