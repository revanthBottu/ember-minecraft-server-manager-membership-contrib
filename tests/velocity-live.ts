/** GPL Velocity proxy runtime test. Does not start a Minecraft game server or accept its EULA. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { queryStatus, portAvailable } from '../src/main/runtime/status';
import { inspectJava } from '../src/main/runtime/java';
import type { AppEvent } from '../src/shared/types';

async function main() {
  const root = path.resolve('.local/install-live'); const store = await Store.open(root);
  const installed = new Set<string>();
  const events = (event: AppEvent) => {
    if (event.type === 'activity' && event.data.title === 'Server installed' && event.data.serverId) installed.add(event.data.serverId);
    if (event.type === 'log') console.log(event.data.text);
  };
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async source => source, getKey: () => undefined, setKey: () => {} };
  const app = new AppService(root, store, events, desktop); await app.initialize();
  let serverId: string | undefined; let appClosed = false; const startedAt = Date.now(); let result: Record<string, unknown>;
  const waitForReady = async (id: string) => {
    const deadline = Date.now() + 120_000;
    while (true) {
      const current = store.server(id);
      if (current.status === 'running' && current.runtimeVerified) return;
      if (['crashed', 'stopped', 'failed'].includes(current.status)) throw new Error(current.error ?? 'Proxy exited before readiness was verified');
      if (Date.now() > deadline) throw new Error('Proxy runtime readiness timed out');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  try {
    let port = 25985; while (!await portAvailable(port) || store.servers().some(s => s.port === port)) port++;
    const server = await app.invoke('server.create', { name: 'Live Velocity Proxy Runtime', kind: 'velocity', minecraftVersion: '4.4.0', port, minMemory: 256, maxMemory: 512 }); serverId = server.id;
    const deadline = Date.now() + 120_000;
    while (!installed.has(serverId)) { const s = store.server(serverId); if (s.status === 'failed') throw new Error(s.error); if (Date.now() > deadline) throw new Error('Proxy installation timed out'); await new Promise(resolve => setTimeout(resolve, 100)); }
    const detail = await app.invoke('server.get', { id: serverId });
    assert.equal(detail.server.javaVersion, 25); assert.equal(detail.server.eulaAccepted, false); assert.equal(detail.server.status, 'stopped'); assert.equal(detail.server.runtimeVerified, false);
    assert.ok(detail.server.launch); const actualJava = await inspectJava(detail.server.launch.javaPath); assert.equal(actualJava.major, 25);
    const proxy = TOML.parse(await fs.readFile(path.join(server.directory, 'velocity.toml'), 'utf8'));
    assert.equal(proxy.bind, `127.0.0.1:${port}`); assert.equal(proxy['online-mode'], true); assert.notEqual((proxy.servers as Record<string, unknown>).lobby, proxy.bind);
    const eulaBefore = await fs.readFile(path.join(server.directory, 'eula.txt'), 'utf8').catch(() => ''); assert.ok(!/eula\s*=\s*true/i.test(eulaBefore));
    await app.invoke('server.action', { id: serverId, action: 'start' });
    await waitForReady(serverId);
    const response = await queryStatus(port); assert.ok(response.version && response.players);
    const startupLogs = app.runtime.logs(serverId); assert.ok(startupLogs.some(line => /Done \([\d.,]+s\)!/.test(line.text))); assert.equal(store.server(serverId).eulaAccepted, false);
    await app.invoke('server.command', { id: serverId, command: 'velocity info' });
    await new Promise(resolve => setTimeout(resolve, 300));
    await app.invoke('server.action', { id: serverId, action: 'stop' });
    assert.equal(store.server(serverId).status, 'stopped'); assert.equal(app.runtime.isRunning(serverId), false); assert.equal(await portAvailable(port), true);
    const logs = app.runtime.logs(serverId); assert.ok(logs.some(line => /Shutting down|Closing endpoint|process exited with code 0/i.test(line.text)));
    await app.invoke('server.action', { id: serverId, action: 'start' }); await waitForReady(serverId);
    await app.shutdown(); appClosed = true;
    assert.equal(app.runtime.isRunning(serverId), false); assert.equal(await portAvailable(port), true);
    const reopened = await Store.open(root);
    try { assert.equal(reopened.server(serverId).status, 'stopped'); assert.equal(reopened.server(serverId).eulaAccepted, false); } finally { reopened.close(); }
    const eulaAfter = await fs.readFile(path.join(server.directory, 'eula.txt'), 'utf8').catch(() => ''); assert.ok(!/eula\s*=\s*true/i.test(eulaAfter));
    result = { test: 'velocity-4.4.0-real-proxy-runtime', passed: true, serverId, java: actualJava.major, javaVersion: actualJava.version, port, bind: proxy.bind, officialStartupMarker: true, protocolStatus: response, consoleCommand: 'velocity info', gracefulShutdown: true, portReleased: true, applicationShutdownWhileRunning: true, persistenceAfterShutdown: true, eulaAccepted: false, minecraftGameServerStarted: false, durationMs: Date.now() - startedAt };
  } catch (error) {
    result = { test: 'velocity-4.4.0-real-proxy-runtime', passed: false, serverId, error: error instanceof Error ? error.message : String(error), logs: serverId ? app.runtime.logs(serverId).slice(-30).map(line => line.text) : [], durationMs: Date.now() - startedAt }; process.exitCode = 1;
  } finally { if (!appClosed) await app.shutdown(); }
  await fs.writeFile(path.join(root, 'velocity-live-results.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
