/** Real AppService installation and mod-transaction validation, with explicit EULA left unaccepted. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import type { AppEvent, InstallRequest, ServerRecord, ModRecord } from '../src/shared/types';

async function main() {
  const root = path.resolve('.local/install-live'); await fs.mkdir(root, { recursive: true });
  const command = "$encrypted = (Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $s = ConvertTo-SecureString $encrypted; $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }";
  const credential = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000, maxBuffer: 8192, env: { ...process.env, EMBER_KEY_FILE: path.resolve('.local/credentials/curseforge.dpapi') } });
  let key = credential.stdout.trim();
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async source => source, getKey: () => key, setKey: value => { key = value; } };
  const installed = new Set<string>(); let lastMessage = 0;
  const emit = (event: AppEvent) => {
    if (event.type === 'activity' && event.data.title === 'Server installed' && event.data.serverId) installed.add(event.data.serverId);
    if (event.type === 'job' && Date.now() - lastMessage > 2500) { console.log(`${event.data.name}: ${event.data.phase} ${event.data.message}`); lastMessage = Date.now(); }
  };
  let store = await Store.open(root); let app = new AppService(root, store, emit, desktop); let appClosed = false; await app.initialize();
  const results: Record<string, unknown>[] = [];
  const record = async (data: Record<string, unknown>) => { results.push(data); await fs.writeFile(path.join(root, 'service-live-results.json'), JSON.stringify(results, null, 2)); console.log(JSON.stringify(data)); };
  const waitInstalled = async (id: string): Promise<ServerRecord> => {
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      const server = store.server(id);
      if (server.status === 'failed') throw new Error(server.error ?? 'Service installation failed');
      if (installed.has(id)) return server;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('AppService installation did not finish within ten minutes.');
  };
  const cfRuns = JSON.parse(await fs.readFile(path.join(root, 'history-1797195729870.json'), 'utf8')) as { server: ServerRecord }[];
  const mrRuns = JSON.parse(await fs.readFile(path.join(root, 'results-fabric-forge-neoforge-quilt-legacy-modrinth.json'), 'utf8')) as { server?: ServerRecord }[];
  const cf = cfRuns.find(r => r.server.modpackName === 'OptiSup [Server]')!.server;
  const mr = mrRuns.find(r => r.server?.provider === 'modrinth')!.server!;
  const requests: InstallRequest[] = [
    { name: 'Service Live Vanilla', kind: 'vanilla', minecraftVersion: '1.21.1', minMemory: 512, maxMemory: 2048 },
    { name: 'Service Live Fabric', kind: 'fabric', minecraftVersion: '1.21.1', minMemory: 512, maxMemory: 2048 },
    { name: 'Service Live OptiSup', kind: 'fabric', minecraftVersion: cf.minecraftVersion, provider: 'curseforge', projectId: cf.projectId, versionId: cf.versionId, minMemory: 512, maxMemory: 2048 },
    { name: 'Service Live Cobblemon', kind: 'fabric', minecraftVersion: mr.minecraftVersion, provider: 'modrinth', projectId: mr.projectId, versionId: mr.versionId, minMemory: 512, maxMemory: 2048 },
  ];
  const created: ServerRecord[] = [];
  try {
    for (const request of requests) {
      const startedAt = Date.now(); let id: string | undefined;
      try {
        const server = await app.invoke('server.create', request); id = server.id;
        await waitInstalled(id); const detail = await app.invoke('server.get', { id });
        assert.equal(detail.server.status, 'awaiting-eula'); assert.equal(detail.server.eulaAccepted, false); assert.equal(detail.server.runtimeVerified, false);
        assert.equal(detail.issues.filter(i => i.severity === 'error').length, 0); assert.equal(detail.properties['server-ip'], '127.0.0.1'); assert.equal(detail.properties['online-mode'], 'true');
        assert.match(await fs.readFile(path.join(detail.server.directory, 'eula.txt'), 'utf8'), /eula=false/);
        if (request.provider === 'modrinth') { const bobby = detail.mods.find(m => m.id === 'bobby'); assert.ok(bobby); assert.equal(bobby.enabled, false); assert.ok(bobby.file.endsWith('.disabled')); }
        await assert.rejects(app.invoke('server.action', { id, action: 'start' }), /EULA/i);
        created.push(detail.server);
        await record({ test: request.name, passed: true, serverId: id, status: detail.server.status, modCount: detail.mods.length, disabled: detail.mods.filter(m => !m.enabled).map(m => m.id), warningCount: detail.issues.filter(i => i.severity === 'warning').length, runtimeVerified: false, eulaGatePassed: true, durationMs: Date.now() - startedAt });
      } catch (error) { await record({ test: request.name, passed: false, serverId: id, error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - startedAt }); }
    }
    const custom = created.find(s => s.name === 'Service Live Fabric');
    if (custom) {
      let before: ModRecord[] = [];
      try {
        const project = await app.invoke('catalog.project', { provider: 'modrinth', id: 'waystones' });
        const versions = await app.invoke('catalog.versions', { provider: 'modrinth', id: project.id, minecraftVersion: custom.minecraftVersion, loader: 'fabric' });
        const selected = versions.find(v => v.releaseType === 'release' && v.dependencies.some(d => d.type === 'required'));
        assert.ok(selected, 'Waystones must publish a compatible release with required dependencies');
        const mods = await app.invoke('mod.add', { serverId: custom.id, provider: 'modrinth', projectId: project.id, versionId: selected.id });
        const detail = await app.invoke('server.get', { id: custom.id });
        assert.ok(mods.length > 1, 'Required dependencies must be installed'); assert.equal(detail.issues.filter(i => i.severity === 'error').length, 0);
        assert.ok(detail.backups.some(b => b.reason === 'pre-modification')); assert.equal(detail.server.runtimeVerified, false);
        before = detail.mods;
        await record({ test: 'custom-transitive-dependency-install', passed: true, serverId: custom.id, requested: project.title, release: selected.name, installed: mods.map(m => ({ id: m.id, projectId: m.projectId, file: m.file })), backupCount: detail.backups.length });
        const dependency = before.find(m => m.projectId !== project.id && m.enabled);
        assert.ok(dependency, 'A required dependency should be present');
        await assert.rejects(app.invoke('mod.remove', { serverId: custom.id, file: dependency.file }), /missing|requires|blocked/i);
        const afterBlocked = await app.invoke('server.get', { id: custom.id });
        assert.deepEqual(afterBlocked.mods.map(m => m.file), before.map(m => m.file));
        await record({ test: 'required-dependency-removal-blocked', passed: true, serverId: custom.id, dependency: dependency.id, manifestUnchanged: true });
        const main = before.find(m => m.projectId === project.id); assert.ok(main);
        const toggled = await app.invoke('mod.toggle', { serverId: custom.id, file: main.file, enabled: false });
        const disabled = toggled.find(m => m.id === main.id); assert.equal(disabled?.enabled, false); assert.ok(disabled?.file.endsWith('.disabled'));
        await app.invoke('mod.toggle', { serverId: custom.id, file: disabled!.file, enabled: true });
        const removed = await app.invoke('mod.remove', { serverId: custom.id, file: main.file }); assert.ok(!removed.some(m => m.id === main.id));
        await record({ test: 'safe-disable-enable-remove', passed: true, serverId: custom.id, removed: main.id, retainedDependencies: removed.map(m => m.id), backupCount: store.backups(custom.id).length });
      } catch (error) { await record({ test: 'custom-mod-transactions', passed: false, serverId: custom.id, error: error instanceof Error ? error.message : String(error), persistedModCount: store.mods(custom.id).length }); }
    }
    const snapshot = created.map(server => ({ id: server.id, mods: store.mods(server.id).map(m => ({ id: m.id, file: m.file, enabled: m.enabled })), backups: store.backups(server.id).length }));
    await app.shutdown(); appClosed = true;
    store = await Store.open(root); app = new AppService(root, store, emit, desktop); appClosed = false; await app.initialize();
    for (const expected of snapshot) {
      const server = store.server(expected.id); assert.equal(server.eulaAccepted, false); assert.equal(server.runtimeVerified, false); assert.equal(server.status, 'awaiting-eula');
      assert.deepEqual(store.mods(expected.id).map(m => ({ id: m.id, file: m.file, enabled: m.enabled })), expected.mods); assert.equal(store.backups(expected.id).length, expected.backups);
    }
    await record({ test: 'application-restart-persistence', passed: true, servers: snapshot.length, eulaStillUnaccepted: true, credentialsStoredInTestDatabase: false });
  } finally { if (!appClosed) await app.shutdown(); key = ''; }
  await fs.writeFile(path.join(root, `service-live-history-${Date.now()}.json`), JSON.stringify(results, null, 2));
  if (results.some(r => r.passed === false)) process.exitCode = 1;
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
