import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { ProcessManager, startupIndicator } from '../src/main/runtime/process';
import { requiredJava, javaEnvironment, inspectJava } from '../src/main/runtime/java';
import { queryStatus, portAvailable } from '../src/main/runtime/status';
import type { ServerRecord } from '../src/shared/types';

let root: string; let runtime: ProcessManager | undefined;
beforeEach(async () => { root = path.resolve('.local', `process-test-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { await runtime?.shutdown(); runtime = undefined; await fs.rm(root, { recursive: true, force: true }); });
async function freePort() { const socket = net.createServer(); await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve)); const port = (socket.address() as net.AddressInfo).port; await new Promise<void>(resolve => socket.close(() => resolve())); return port; }
const waitFor = async (check: () => boolean, timeout = 10000) => { const start = Date.now(); while (!check()) { if (Date.now() - start > timeout) throw new Error('Condition did not become true.'); await new Promise(resolve => setTimeout(resolve, 50)); } };

describe('Java selection', () => {
  it.each([['1.7.10',8],['1.12.2',8],['1.16.5',8],['1.17.1',16],['1.18.2',17],['1.20.4',17],['1.20.5',21],['1.21.1',21],['26.1',25]])('selects Java for Minecraft %s', (version, major) => { expect(requiredJava(version as string)).toBe(major); });
  it('uses server distribution requirements', () => { expect(requiredJava('1.20.1', 'paper')).toBe(21); expect(requiredJava('3.4.0-SNAPSHOT', 'velocity')).toBe(21); expect(() => requiredJava('25w14a')).toThrow(/metadata/); });
  it.each([['3.3.0',21],['3.4.0-SNAPSHOT',21],['4.0.0',25],['4.4.0',25],['4.4.1-SNAPSHOT',25]])('selects the official Java generation for Velocity %s',(version,major)=>{expect(requiredJava(version as string,'velocity')).toBe(major);});
  it('does not pass credentials and injected Node options to child Java', () => { process.env.CURSEFORGE_API_KEY = 'test-secret'; process.env.NODE_OPTIONS = '--inspect'; const env = javaEnvironment(); expect(env.CURSEFORGE_API_KEY).toBeUndefined(); expect(env.NODE_OPTIONS).toBeUndefined(); delete process.env.CURSEFORGE_API_KEY; delete process.env.NODE_OPTIONS; });
});
describe('server lifecycle', () => {
  it('requires explicit EULA acceptance before starting any process', async () => { runtime = new ProcessManager({ emit: () => {}, onStatus: () => {}, onVerified: () => {} }); await expect(runtime.start({ id: 'test', eulaAccepted: false } as ServerRecord)).rejects.toThrow(/EULA/); expect(runtime.isRunning('test')).toBe(false); });
  it.each(['vanilla','paper','purpur','folia','fabric','forge','neoforge','quilt','custom'] as const)('keeps the Minecraft EULA gate for %s',async kind=>{runtime=new ProcessManager({emit:()=>{},onStatus:()=>{},onVerified:()=>{}});await expect(runtime.start({id:'gated',kind,eulaAccepted:false} as ServerRecord)).rejects.toThrow(/EULA/);});
  it.each(['missing','false'] as const)('starts and stops a Velocity protocol fixture without changing a %s EULA file',async eulaState=>{
    const port=await freePort();const fixture=path.join(root,'velocity-fixture.cjs');await fs.writeFile(fixture,`const net=require('net'),readline=require('readline');const v=n=>{const a=[];do{let b=n&127;n>>>=7;a.push(n?b|128:b);}while(n);return Buffer.from(a);};const proxy=net.createServer(socket=>socket.on('data',()=>{const text=Buffer.from(JSON.stringify({version:{name:'Velocity fixture',protocol:767},players:{online:0,max:100}}));const body=Buffer.concat([Buffer.from([0]),v(text.length),text]);socket.end(Buffer.concat([v(body.length),body]));}));proxy.listen(${port},'127.0.0.1',()=>console.log('Done (0.1s)!'));readline.createInterface({input:process.stdin}).on('line',line=>{if(line==='end')proxy.close(()=>process.exit(0));});`);
    const eulaFile=path.join(root,'eula.txt');if(eulaState==='false')await fs.writeFile(eulaFile,'# Unaccepted and untouched\neula=false\n');let verified=false;runtime=new ProcessManager({emit:()=>{},onStatus:()=>{},onVerified:()=>{verified=true;},spawnProcess:((_binary:string,_args:string[],options:object)=>spawn(process.execPath,[fixture],options)) as typeof spawn});const server:ServerRecord={id:'proxy',name:'Velocity fixture',kind:'velocity',minecraftVersion:'4.4.0',directory:root,status:'stopped',port,minMemory:256,maxMemory:512,eulaAccepted:false,createdAt:'',runtimeVerified:false,jvmArgs:[],launch:{javaPath:process.execPath,args:['-jar','unused.jar'],cwd:root}};await runtime.start(server);await waitFor(()=>verified);await runtime.stop(server.id);expect(server.eulaAccepted).toBe(false);if(eulaState==='false')expect(await fs.readFile(eulaFile,'utf8')).toBe('# Unaccepted and untouched\neula=false\n');else await expect(fs.stat(eulaFile)).rejects.toThrow();expect(await portAvailable(port)).toBe(true);
  });
  it('distinguishes startup from a genuine completion marker', () => { expect(startupIndicator('Starting Minecraft server', 'vanilla')).toBe(false); expect(startupIndicator('[Server thread/INFO]: Done (1.234s)! For help, type "help"', 'fabric')).toBe(true); });
  it('streams logs, confirms protocol response, sends console commands, and stops cleanly', async () => {
    const port = await freePort(); const fixture = path.join(root, 'fixture.cjs');
    // A local protocol fixture, deliberately not claimed as a real Minecraft runtime test.
    await fs.writeFile(fixture, `const net = require('net'); const readline = require('readline');
const variable = n => { const a=[]; do { let b=n&127; n>>>=7; a.push(n?b|128:b); } while(n); return Buffer.from(a); };
const server = net.createServer(socket => { socket.on('data', () => { const text=Buffer.from(JSON.stringify({version:{name:'Fixture',protocol:767},players:{online:0,max:20}})); const body=Buffer.concat([Buffer.from([0]),variable(text.length),text]); socket.end(Buffer.concat([variable(body.length),body])); }); });
server.listen(${port},'127.0.0.1',()=>console.log('Done (0.1s)! For help, type "help"'));
readline.createInterface({input:process.stdin}).on('line', line => { if(line==='stop') server.close(()=>process.exit(0)); else console.log('Command received: '+line); });`);
    await fs.writeFile(path.join(root, 'eula.txt'), 'eula=true\n');
    const statuses: string[] = []; let verified = false; const lines: string[] = [];
    runtime = new ProcessManager({ emit: event => { if (event.type === 'log') lines.push(event.data.text); }, onStatus: (_id, status) => statuses.push(status), onVerified: () => { verified = true; }, spawnProcess: ((_binary: string, _args: string[], options: object) => spawn(process.execPath, [fixture], options)) as typeof spawn });
    const server: ServerRecord = { id: 'fixture', name: 'Fixture', kind: 'vanilla', minecraftVersion: '1.21.1', directory: root, status: 'stopped', port, minMemory: 256, maxMemory: 512, eulaAccepted: true, createdAt: new Date().toISOString(), runtimeVerified: false, jvmArgs: [], launch: { javaPath: process.execPath, args: ['-jar', 'unused.jar'], cwd: root } };
    await runtime.start(server); await waitFor(() => verified); expect(statuses).toContain('starting'); expect(statuses).toContain('running'); expect(runtime.isRunning(server.id)).toBe(true); expect((await queryStatus(port)).version?.name).toBe('Fixture');
    runtime.command(server.id, 'list'); await waitFor(() => lines.some(line => line.includes('Command received: list'))); await runtime.stop(server.id); expect(statuses.at(-1)).toBe('stopped'); expect(runtime.isRunning(server.id)).toBe(false); expect(await portAvailable(port)).toBe(true);
  });
  it('rejects a conflicting port before spawning Java', async () => {
    const socket = net.createServer(); await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve)); const port = (socket.address() as net.AddressInfo).port; await fs.writeFile(path.join(root, 'eula.txt'), 'eula=true');
    runtime = new ProcessManager({ emit: () => {}, onStatus: () => {}, onVerified: () => {} });
    try { await expect(runtime.start({ id: 'conflict', name: 'Conflict', kind: 'vanilla', minecraftVersion: '1.21.1', directory: root, status: 'stopped', port, minMemory: 256, maxMemory: 512, eulaAccepted: true, createdAt: '', runtimeVerified: false, jvmArgs: [], launch: { javaPath: process.execPath, args: [], cwd: root } })).rejects.toThrow(/already in use/); }
    finally { await new Promise<void>(resolve => socket.close(() => resolve())); }
  });
});
