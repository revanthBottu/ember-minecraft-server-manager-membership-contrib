/** Real Modrinth export/import regression. No EULA acceptance or server process startup. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { extractZip } from '../src/main/files/safety';
import { parseMrpack, type MrpackManifest } from '../src/main/install/manifests';
import { fileHashes } from '../src/main/compatibility/transactions';
import type { AppEvent, InstallRequest, ServerDetail, ServerRecord } from '../src/shared/types';

async function main() {
  const root = path.resolve('.local/install-live'); const store = await Store.open(root);
  const installed = new Set<string>(); let lastUpdate = 0;
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async source => source, getKey: () => undefined, setKey: () => {} };
  const events = (event: AppEvent) => {
    if (event.type === 'activity' && event.data.title === 'Server installed' && event.data.serverId) installed.add(event.data.serverId);
    if (event.type === 'job' && Date.now() - lastUpdate > 3000) { console.log(`${event.data.name}: ${event.data.phase}`); lastUpdate = Date.now(); }
  };
  const app = new AppService(root, store, events, desktop); await app.initialize();
  const results: Record<string, unknown>[] = [];
  const save = async (result: Record<string, unknown>) => { results.push(result); await fs.writeFile(path.join(root, 'export-live-results.json'), JSON.stringify(results, null, 2)); console.log(JSON.stringify(result)); };
  const create = async (request: InstallRequest): Promise<ServerDetail> => {
    const server = await app.invoke('server.create', request); const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      const current = store.server(server.id); if (current.status === 'failed') throw new Error(current.error ?? 'Installation failed');
      if (installed.has(server.id)) {
        const detail = await app.invoke('server.get', { id: server.id });
        assert.equal(detail.server.status, 'awaiting-eula'); assert.equal(detail.server.eulaAccepted, false); assert.equal(detail.server.runtimeVerified, false); assert.equal(detail.issues.filter(i => i.severity === 'error').length, 0);
        return detail;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Installation timed out');
  };
  const inspect = async (source: string): Promise<{ manifest: MrpackManifest; entries: string[] }> => {
    const destination = path.join(root, 'export-inspection', `${Date.now()}-${Math.floor(Math.random() * 10000)}`); await extractZip(source, destination, { maxBytes: 256 * 1024 ** 2, maxEntries: 20000 });
    const manifest = parseMrpack(JSON.parse(await fs.readFile(path.join(destination, 'modrinth.index.json'), 'utf8')));
    const entries: string[] = [];
    const walk = async (dir: string) => { for (const entry of await fs.readdir(dir, { withFileTypes: true })) { const file = path.join(dir, entry.name); if (entry.isDirectory()) await walk(file); else { entries.push(path.relative(destination, file).replaceAll('\\', '/')); const content = await fs.readFile(file); assert.ok(!content.includes(Buffer.from('DO-NOT-EXPORT-TEST-CANARY')), `Private canary was copied into ${entry.name}`); } } };
    await walk(destination);
    assert.ok(entries.every(entry => entry === 'modrinth.index.json' || entry.startsWith('overrides/config/') || entry.startsWith('overrides/defaultconfigs/')));
    assert.ok(!entries.some(entry => /(^|\/)(world|playerdata|credentials\.enc|\.env)(\/|$)/i.test(entry)));
    return { manifest, entries };
  };
  try {
    try {
      const evidence = JSON.parse(await fs.readFile(path.join(root, 'results-modrinth.json'), 'utf8')) as { server: ServerRecord }[];
      const originalServer = evidence[0].server;
      const detail = await create({ name: 'Export Live Cobblemon', kind: 'fabric', minecraftVersion: originalServer.minecraftVersion, provider: 'modrinth', projectId: originalServer.projectId, versionId: originalServer.versionId, minMemory: 512, maxMemory: 2048 });
      const directory = detail.server.directory;
      // Fresh test-only private files prove exports exclude worlds/player state and credential sidecars.
      await fs.mkdir(path.join(directory, 'world', 'playerdata'), { recursive: true });
      await fs.writeFile(path.join(directory, 'world', 'level.dat'), 'DO-NOT-EXPORT-TEST-CANARY');
      await fs.writeFile(path.join(directory, 'world', 'playerdata', 'test-player.dat'), 'DO-NOT-EXPORT-TEST-CANARY');
      await fs.writeFile(path.join(directory, 'credentials.enc'), 'DO-NOT-EXPORT-TEST-CANARY');
      const original = parseMrpack(JSON.parse(await fs.readFile(path.join(directory, '.ember-client-index.json'), 'utf8')));
      const clientOnly = original.files.filter(f => f.env?.server === 'unsupported' && f.env.client !== 'unsupported'); assert.equal(clientOnly.length, 28);
      const exported = await app.invoke('mod.export', { serverId: detail.server.id }); const checked = await inspect(exported);
      for (const clientFile of clientOnly) assert.deepEqual(checked.manifest.files.find(f => f.path === clientFile.path), clientFile);
      const bobby = detail.mods.find(m => m.id === 'bobby'); assert.ok(bobby); assert.equal(bobby.enabled, false);
      const clientBobby = checked.manifest.files.find(f => f.path === `mods/${bobby.file.replace(/\.disabled$/, '')}`); assert.ok(clientBobby); assert.deepEqual(clientBobby.env, { client: 'required', server: 'unsupported' });
      for (const mod of detail.mods.filter(m => m.enabled)) {
        const file = checked.manifest.files.find(f => f.path === `mods/${mod.file}`); assert.ok(file, `${mod.id} absent from export`); assert.deepEqual(file.hashes, await fileHashes(path.join(directory, 'mods', mod.file))); assert.deepEqual(file.downloads, [mod.downloadUrl]);
      }
      assert.ok(checked.entries.every(entry => !/\.jar$/i.test(entry)), 'Export must reference distributable JARs rather than bundle binaries');
      await save({ test: 'real-cobblemon-client-export', passed: true, serverId: detail.server.id, exported, originalClientOnlyPreserved: clientOnly.length, disabledBobbyRestoredForClients: true, enabledServerMods: detail.mods.filter(m => m.enabled).length, manifestFileCount: checked.manifest.files.length, archiveEntryCount: checked.entries.length, privateFilesExcluded: true });
    } catch (error) { await save({ test: 'real-cobblemon-client-export', passed: false, error: error instanceof Error ? error.message : String(error) }); }
    try {
      const detail = await create({ name: 'Export Live Custom Fabric', kind: 'fabric', minecraftVersion: '1.21.1', minMemory: 512, maxMemory: 2048 });
      const project = await app.invoke('catalog.project', { provider: 'modrinth', id: 'waystones' });
      const versions = await app.invoke('catalog.versions', { provider: 'modrinth', id: project.id, minecraftVersion: '1.21.1', loader: 'fabric' });
      const selected = versions.find(v => v.releaseType === 'release'); assert.ok(selected);
      const mods = await app.invoke('mod.add', { serverId: detail.server.id, provider: 'modrinth', projectId: project.id, versionId: selected.id });
      assert.deepEqual(mods.map(m => m.id).sort(), ['balm', 'fabric-api', 'waystones']);
      const exported = await app.invoke('mod.export', { serverId: detail.server.id }); const checked = await inspect(exported);
      assert.equal(checked.manifest.files.length, 3); assert.equal(checked.manifest.dependencies.minecraft, '1.21.1'); assert.equal(checked.manifest.dependencies['fabric-loader'], detail.server.loaderVersion);
      const imported = await create({ name: 'Export Live Roundtrip', kind: 'fabric', minecraftVersion: '1.21.1', localArchive: exported, minMemory: 512, maxMemory: 2048 });
      assert.deepEqual(imported.mods.map(m => m.id).sort(), mods.map(m => m.id).sort());
      for (const mod of imported.mods) { const expected = mods.find(m => m.id === mod.id)!; assert.deepEqual(await fileHashes(path.join(imported.server.directory, 'mods', mod.file)), await fileHashes(path.join(detail.server.directory, 'mods', expected.file))); }
      await save({ test: 'real-custom-pack-export-import', passed: true, sourceServerId: detail.server.id, importedServerId: imported.server.id, exported, mods: imported.mods.map(m => m.id), hashesPreserved: true, status: imported.server.status, runtimeVerified: false, eulaAccepted: false });
    } catch (error) { await save({ test: 'real-custom-pack-export-import', passed: false, error: error instanceof Error ? error.message : String(error) }); }
  } finally { await app.shutdown(); }
  await fs.writeFile(path.join(root, `export-live-history-${Date.now()}.json`), JSON.stringify(results, null, 2));
  if (results.some(r => r.passed === false)) process.exitCode = 1;
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
