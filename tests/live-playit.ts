/**
 * Opt-in JVM integration test. Both playit.gg and its agent are local fixtures.
 * The only tunnel clients connect to Ember's actual loopback relay.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { safePath } from '../src/main/files/safety';
import { writeProperties } from '../src/main/properties';
import { portAvailable, queryStatus } from '../src/main/runtime/status';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import type { ServerRecord } from '../src/shared/types';
import { cloneRuntimeInstallation, discoverInstalledServers, readRuntimeConsent } from './live-server-runtimes';

const host = '127.0.0.1';
const address = 'ember-testing.example.test';
type OnStatus = (running: boolean, error?: string, tunnels?: {id: string; destination: string}[]) => void;

class LocalPlayit {
  private key: string | undefined = randomBytes(32).toString('hex');
  readonly getPlayitKey = () => this.key;
  readonly setPlayitKey = (value?: string) => { this.key = value; };
  private agent = randomUUID();
  private tunnel = randomUUID();
  private name?: string;
  private connection?: {apiBase: string; token: string; onStatus: OnStatus};
  allocations = 0;
  port?: number;

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert(url.origin === 'https://api.playit.gg' && request.method === 'POST');
    assert(this.key && request.headers.get('authorization') === 'Agent-Key ' + this.key);
    const success = (data: unknown) => Response.json({status: 'success', data});
    if (url.pathname === '/v1/tunnels/create') {
      const body = await request.json() as {
        origin?: {data?: {agent_id: string}};
        protocol?: {type: string; details: string};
        name: string;
      };
      assert(body.origin?.data?.agent_id === this.agent);
      assert(body.protocol?.type === 'tunnel-type' && body.protocol.details === 'minecraft-java');
      assert(typeof body.name === 'string' && body.name.length > 0);
      this.name = body.name;
      this.allocations++;
      return success({id: this.tunnel});
    }
    if (url.pathname === '/v1/tunnels/list')
      return success({tunnels:this.name?[{id:this.tunnel,port_count:1}]:[]});
    assert(url.pathname === '/v1/agents/rundata', 'Unexpected provider API operation');
    const tunnels = !this.name ? [] : [{
      id: this.tunnel, internal_id: 137, name: this.name, display_address: address,
      port_type: 'tcp', port_count: 1, tunnel_type: 'minecraft-java', tunnel_type_display: 'Minecraft Java',
      agent_config: {fields: []}, disabled_reason: null,
    }];
    return success({
      agent_id: this.agent, tunnels, pending: [], notices: [],
      permissions: {is_self_managed: true, has_premium: false, account_status: 'verified'},
    });
  };

  // No executable downloads or external requests. Only poll Ember's authenticated
  // local API, and use the actual destination Ember would send to the agent.
  async install() {}
  async start(apiBase: string, token: string, onStatus: OnStatus) {
    assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(apiBase));
    this.connection = {apiBase, token, onStatus};
  }
  async stop() {
    this.connection = undefined;
    this.port = undefined;
  }
  async poll() {
    const current = this.connection;
    if (!current) return;
    const result = await fetch(current.apiBase + '/v1/agents/rundata', {
      method: 'POST', body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: {'Content-Type': 'application/json', Authorization: 'Agent-Key ' + current.token},
    });
    const run = await result.json();
    if (current !== this.connection) return;
    assert(result.ok && run.status === 'success');
    const tunnels = run.data.tunnels;
    if (!tunnels.length) {
      this.port = undefined;
      current.onStatus(true, undefined, []);
      return;
    }
    assert(tunnels.length === 1 && tunnels[0].id === this.tunnel);
    const fields = new Map<string, string>(tunnels[0].agent_config.fields.map(
      ({name, value}: {name: string; value: string}) => [name, value],
    ));
    assert(fields.get('local_ip') === host);
    const port = Number(fields.get('local_port'));
    assert(Number.isInteger(port) && port > 1023 && port <= 65535);
    this.port = port;
    current.onStatus(true, undefined, [{id: this.tunnel, destination: host + ':' + port}]);
  }
}

async function freePort(start: number) {
  for (let port = start; port < 65536; port++) if (await portAvailable(port)) return port;
  throw new Error('No available local test port.');
}

async function assertCutoff(port: number, operation: () => Promise<unknown>) {
  // The official agent uses distinct 127/8 addresses for Minecraft clients.
  const socket = net.connect({port, host, localAddress: '127.25.0.99'});
  socket.on('error', () => {}); // Cutting off a live session may produce a TCP reset.
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  try {
    await once(socket, 'connect', {signal: AbortSignal.timeout(2500)});
    assert.equal(socket.localAddress, '127.25.0.99');
    await sleep(100);
    assert(!socket.destroyed, 'The test connection must be active before the cutoff');
    const deadline = sleep(2500, false, {ref: false});
    await Promise.all([
      operation(),
      (async () => {
        assert(await Promise.race([closed.then(() => true), deadline]), 'Live session outlasted the cutoff');
        await assert.rejects(queryStatus(port, host, 1500), 'Old relay still forwards Minecraft traffic');
      })(),
    ]);
  } finally { socket.destroy(); }
}

async function main() {
  const local = path.resolve('.local');
  const consent = () => readRuntimeConsent(path.join(local, 'consent', 'minecraft-eula.json'));
  await consent();
  const source = (await discoverInstalledServers(['.local/install-live'])).find(({server}) =>
    server.kind === 'vanilla' && server.minecraftVersion === '1.21.1' && !server.modpackName,
  )?.server;
  assert(source?.launch, 'Install the vanilla 1.21.1 fixture under .local/install-live first.');
  const id = randomUUID();
  const base = await safePath(local, 'playit/game-test');
  await fs.mkdir(base, {recursive: true});
  const run = await safePath(base, id);
  await fs.mkdir(run);
  const root = path.join(run, 'profile');
  const directory = path.join(root, 'servers', id);
  await fs.mkdir(path.dirname(directory), {recursive: true});
  await cloneRuntimeInstallation(source, directory);
  const port = await freePort(28320);
  const server: ServerRecord = {
    ...source, id, directory, name: 'Local relay test', port, javaVersion: 21,
    minMemory: 512, maxMemory: 2048, jvmArgs: ['-XX:ActiveProcessorCount=2'],
    launch: {...source.launch, cwd: directory},
    autoStart: false, autoRestart: false, runtimeVerified: false, eulaAccepted: false, status: 'awaiting-eula',
  };
  await writeProperties(directory, {
    'server-ip':host, 'server-port': String(port), 'online-mode': 'true', 'enable-status': 'true',
    'enable-rcon': 'false', 'enable-query': 'false', 'view-distance': '2', 'simulation-distance': '2',
    'level-name': 'world', 'pause-when-empty-seconds': '0',
  });
  const store = await Store.open(root);
  store.put('settings', 'app', {
    storagePath: root, backupIntervalHours: 0, googleDriveMode: 'api', googleDriveBackupEnabled: false,
  });
  store.put('server', id, server);
  const fixture = new LocalPlayit();
  const app = new AppService(root, store, () => {}, {
    getKey: () => undefined, setKey: () => {}, pickFile: async () => null,
    openFolder: async () => {}, exportFile: async () => null, openExternal: async () => assert.fail('Unexpected browser launch'),
    getPlayitKey: fixture.getPlayitKey, setPlayitKey: fixture.setPlayitKey,
  }, undefined, {daemon: fixture, fetch: fixture.fetch});
  const status = async (target:string=id) => (await app.invoke('playit.status', undefined)).servers.find(item => item.serverId === target);
  const share = (enabled: boolean) => app.invoke('playit.share', {id, enabled});
  const stop = () => app.invoke('server.action', {id, action: 'stop'});
  const ready = async (target:string=id) => {
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await fixture.poll();
      const current = await status(target);
      const game = store.server(target);
      assert(!['crashed', 'failed'].includes(game.status), 'Minecraft startup failed');
      assert(current?.state !== 'error', 'Sharing entered the error state');
      if (current?.state === 'ready') {
        assert(game.status === 'running' && game.runtimeVerified && app.runtime.isRunning(target));
        assert(current.address === address);
        const relay = fixture.port;
        assert(relay && relay !== game.port, 'Ember must assign a dedicated relay port');
        const result = await queryStatus(relay, host, 5000);
        assert(result.version && result.version.name === server.minecraftVersion && result.version.protocol > 0);
        return relay;
      }
      await sleep(250);
    }
    throw new Error('Timed out waiting for the verified game and local relay.');
  };

  try {
    await app.initialize();
    assert(!(await status())?.enabled);
    const idleDeadline = Date.now() + 10_000;
    while (Date.now() < idleDeadline) {
      await fixture.poll();
      if ((await app.invoke('playit.status', undefined)).agent === 'online') break;
      await sleep(100);
    }
    assert.equal((await app.invoke('playit.status', undefined)).agent,'online');
    assert(!fixture.port && fixture.allocations === 0, 'Idle agent exposed an unselected game');
    await share(true);
    assert((await status())?.state === 'waiting' && !fixture.port);
    await consent();
    await app.invoke('server.action', {id, action: 'accept-eula'});
    await app.invoke('server.action', {id, action: 'start'});
    const first = await ready();
    await assertCutoff(first, () => share(false));
    await fixture.poll();
    assert(!fixture.port);
    assert.equal((await app.invoke('playit.status', undefined)).agent,'online');
    assert((await status())?.state === 'private');
    assert.equal((await queryStatus(port, host)).version?.name, server.minecraftVersion);
    await share(true);
    const second = await ready();
    await assertCutoff(second, stop);
    assert((await status())?.state === 'waiting');
    assert(await portAvailable(port));

    const changed = await freePort(port + 1);
    const [slot] = (await app.invoke('playit.status',undefined)).slots;
    assert(slot.state === 'available' && slot.address === address);
    await consent();
    await app.invoke('server.launch', {id, port:changed,tunnel:slot.id});
    const third = await ready();
    assert.equal(store.server(id).port,changed);
    assert(await portAvailable(port));
    assert.equal(fixture.allocations, 1, 'Re-enabling or restarting should reuse the existing address');
    await assertCutoff(third, stop);
    await fixture.poll();
    assert(!fixture.port);
    assert.equal((await app.invoke('playit.status', undefined)).agent,'online');
    assert(await portAvailable(changed));
    assert.equal(app.runtime.logs(id).filter(line => line.text === 'Server process exited with code 0.').length, 2);
    assert((await fs.stat(await safePath(directory, 'world/level.dat'))).size > 0);
    const copy=await app.invoke('server.action',{id,action:'duplicate'});
    await assert.rejects(app.invoke('server.launch',{id:copy.id, port,tunnel:slot.id}), /EULA/);
    await consent();
    await app.invoke('server.action',{id:copy.id,action:'accept-eula'});
    await assert.rejects(app.invoke('server.launch',{id:copy.id,port:changed,tunnel:slot.id}),/Another managed server/);
    assert.equal(store.server(copy.id).port,copy.port);
    await app.invoke('server.launch',{id:copy.id,port,tunnel:slot.id});
    const fourth=await ready(copy.id);
    assert.notEqual(third,fourth);
    assert.equal((await status())?.address,undefined);
    await assert.rejects(queryStatus(third,host,1500),'Old relay reopened for a different game');
    await assert.rejects(app.invoke('server.launch',{id,port:changed,tunnel:slot.id}),/no longer available/);
    assert.equal(app.runtime.isRunning(id),false);
    await assertCutoff(fourth,()=>app.invoke('server.action',{id:copy.id,action:'stop'}));
    assert.equal(fixture.allocations,1);
    assert.equal(app.runtime.logs(copy.id).filter(line=>line.text==='Server process exited with code 0.').length,1);
    assert.equal((await app.invoke('playit.status',undefined)).slots[0].state,'available');
  } finally { await app.shutdown(); }
  assert(!fixture.port);
  // Keep only the report from the temporary profile created by this run.
  assert.equal(await safePath(base, id + '/profile'), root);
  await fs.rm(root, {recursive: true, maxRetries: 4});
  const report = {
    version: source.minecraftVersion, provider: 'simulated', daemon: 'simulated', publicTraffic: false,
    relayStatusChecks: 4, activeSessionCutoffs: 4, idleAgentConnected: true, sameAddress: true, portChanged: true,
    localGameAvailableWhilePrivate: true, cleanExits: 3, worldSaved: true, reusedBetweenGames: true, busyRejected:true,
  };
  await fs.writeFile(path.join(run, 'results.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  console.log(JSON.stringify(report));
}

void main().catch(error => {
  console.error(error instanceof assert.AssertionError ? error.message : 'Local playit.gg integration check failed.');
  process.exitCode = 1;
});
