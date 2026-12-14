/** Real provider-backed AppService mod matrix. No Minecraft EULA acceptance or world-server launch. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { verifyFile } from '../src/main/runtime/downloads';
import { extractZip } from '../src/main/files/safety';
import type { AppEvent, CatalogProject, CatalogVersion, ModRecord, Provider, ServerRecord } from '../src/shared/types';

const matrix = [
  { kind: 'fabric' as const, minecraftVersion: '1.21.1', modrinth: 'Lithium' },
  { kind: 'forge' as const, minecraftVersion: '1.20.1', modrinth: 'FerriteCore' },
  { kind: 'neoforge' as const, minecraftVersion: '1.21.1', modrinth: 'FerriteCore' },
];
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const checksum = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function seedImmutableDownloads(root: string) {
  const source = path.resolve('.local/install-live');
  const cache = path.join(root, 'cache', 'downloads'); await fs.mkdir(cache, { recursive: true });
  // Completed cache objects are immutable; link/copy them into an independent service root.
  for (const name of await fs.readdir(path.join(source, 'cache', 'downloads')).catch(() => [])) {
    if (!/^[a-f0-9]{64}(?:\.json)?$/.test(name)) continue;
    const target = path.join(cache, name);
    if (await fs.access(target).then(() => true, () => false)) continue;
    if (name.endsWith('.json')) await fs.copyFile(path.join(source, 'cache', 'downloads', name), target);
    else await fs.link(path.join(source, 'cache', 'downloads', name), target).catch(() => fs.copyFile(path.join(source, 'cache', 'downloads', name), target));
  }
  for (const major of [17, 21]) {
    const runtime = path.join(source, 'runtimes', `java-${major}`); const target = path.join(root, 'runtimes', `java-${major}`);
    if (await fs.access(runtime).then(() => true, () => false) && !await fs.access(target).then(() => true, () => false)) await fs.cp(runtime, target, { recursive: true, errorOnExist: true, force: false });
  }
}

async function main() {
  const root = path.resolve('.local/live-catalog-mods'); await fs.mkdir(root, { recursive: true });
  const command = "$encrypted = (Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $s = ConvertTo-SecureString $encrypted; $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }";
  const credential = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000, maxBuffer: 8192, env: { ...process.env, EMBER_KEY_FILE: path.resolve('.local/credentials/curseforge.dpapi') } });
  let key = credential.stdout.trim();
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async source => source, getKey: () => key, setKey: value => { key = value; } };
  const installed = new Set<string>(); let lastMessage = 0;
  const emit = (event: AppEvent) => {
    if (event.type === 'activity' && event.data.title === 'Server installed' && event.data.serverId) installed.add(event.data.serverId);
    if (event.type === 'job' && Date.now() - lastMessage > 2500) { console.log(`${event.data.name}: ${event.data.phase} ${event.data.message}`); lastMessage = Date.now(); }
  };
  if (!process.argv.includes('--discover')) await seedImmutableDownloads(root);
  let store = await Store.open(root); let app = new AppService(root, store, emit, desktop); let closed = false; await app.initialize();
  const results: Record<string, unknown>[] = []; const created: ServerRecord[] = [];
  const record = async (value: Record<string, unknown>) => { results.push(value); await fs.writeFile(path.join(root, 'results.json'), JSON.stringify(results, null, 2)); console.log(JSON.stringify(value)); };
  const pick = async (provider: Provider, title: string, server: Pick<ServerRecord, 'kind' | 'minecraftVersion'>): Promise<{ project: CatalogProject; version: CatalogVersion }> => {
    const found = await app.invoke('catalog.search', { provider, query: title, type: 'mod', loader: server.kind, minecraftVersion: server.minecraftVersion, sort: 'downloads', limit: 20 });
    const project = found.projects.find(p => normalize(p.title) === normalize(title));
    assert.ok(project, `${provider} search did not return exact project ${title}`);
    const versions = await app.invoke('catalog.versions', { provider, id: project.id, loader: server.kind, minecraftVersion: server.minecraftVersion });
    const version = versions.find(v => v.releaseType === 'release' && v.gameVersions.includes(server.minecraftVersion) && v.loaders.includes(server.kind) && v.files.some(f => f.url && /\.jar$/i.test(f.name)));
    assert.ok(version, `${title} has no authorized compatible release for ${server.kind}/${server.minecraftVersion}`);
    return { project, version };
  };
  const waitInstalled = async (id: string) => {
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      const server = store.server(id); if (server.status === 'failed') throw new Error(server.error ?? 'Installation failed');
      if (installed.has(id)) return server;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('AppService installation timed out');
  };
  const snapshot = async (server: ServerRecord) => {
    const files: Record<string, string> = {};
    for (const name of (await fs.readdir(path.join(server.directory, 'mods'))).sort()) files[name] = await checksum(path.join(server.directory, 'mods', name));
    return { mods: store.mods(server.id), files, manifest: await checksum(path.join(server.directory, '.ember-mods.json')), worldCanary: await fs.readFile(path.join(server.directory, 'world', 'ember-live-canary.txt'), 'utf8'), properties: await checksum(path.join(server.directory, 'server.properties')) };
  };
  const verify = async (server: ServerRecord) => {
    const detail = await app.invoke('server.get', { id: server.id });
    assert.equal(detail.server.eulaAccepted, false); assert.equal(detail.server.runtimeVerified, false); assert.equal(detail.server.status, 'awaiting-eula');
    assert.equal(detail.issues.filter(i => i.severity === 'error').length, 0, JSON.stringify(detail.issues));
    assert.equal(detail.properties['server-ip'], '127.0.0.1'); assert.equal(detail.properties['online-mode'], 'true');
    const artifacts: Record<string, unknown>[] = []; const versions: CatalogVersion[] = [];
    for (const mod of detail.mods.filter((m, i, mods) => mods.findIndex(other => other.file === m.file) === i)) {
      assert.ok(mod.provider && mod.projectId && mod.versionId && mod.downloadUrl && mod.hashes, `Missing provenance for ${mod.file}`);
      const version = await app.catalog.version(mod.provider, mod.projectId, mod.versionId); versions.push(version);
      const artifact = version.files.find(f => f.name === mod.file.replace(/\.disabled$/, '')); assert.ok(artifact?.url);
      assert.equal(mod.downloadUrl, artifact.url); assert.deepEqual(mod.hashes, artifact.hashes);
      await verifyFile(path.join(server.directory, 'mods', mod.file), artifact.hashes, artifact.size);
      artifacts.push({ id: mod.id, file: mod.file, provider: mod.provider, projectId: mod.projectId, versionId: mod.versionId, url: mod.downloadUrl, hashes: mod.hashes, enabled: mod.enabled });
    }
    const graph = versions.flatMap(version => version.dependencies.filter(d => d.type === 'required').map(dependency => {
      assert.ok(versions.some(v => v.provider === version.provider && (!dependency.projectId || v.projectId === dependency.projectId) && (!dependency.versionId || v.id === dependency.versionId)), `Missing provider dependency of ${version.name}`);
      return { provider: version.provider, from: version.projectId, requiredProject: dependency.projectId, requiredVersion: dependency.versionId };
    }));
    return { artifacts, graph, warningCount: detail.issues.filter(i => i.severity === 'warning').length, backupCount: detail.backups.length };
  };
  const verifyBackup = async (server: ServerRecord, expected: Awaited<ReturnType<typeof snapshot>>) => {
    const backup = store.backups(server.id)[0]; assert.ok(backup && backup.reason === 'pre-modification');
    const destination = path.join(root, 'backup-evidence', backup.id); await extractZip(backup.path, destination);
    assert.equal(await fs.readFile(path.join(destination, 'world', 'ember-live-canary.txt'), 'utf8'), expected.worldCanary);
    assert.equal(await checksum(path.join(destination, 'server.properties')), expected.properties);
    for (const [file, hash] of Object.entries(expected.files)) assert.equal(await checksum(path.join(destination, 'mods', file)), hash);
    return backup.id;
  };
  try {
    const requested = process.argv.slice(2).filter(arg => arg !== '--discover');
    for (const item of matrix.filter(item => !requested.length || requested.includes(item.kind))) {
      const startedAt = Date.now(); let server: ServerRecord | undefined;
      try {
        const cf = await pick('curseforge', 'Waystones', item); const mr = await pick('modrinth', item.modrinth, item);
        if (process.argv.includes('--discover')) { await record({ test: 'catalog-discovery', passed: true, ...item, curseforge: cf, modrinth: mr }); continue; }
        server = await app.invoke('server.create', { name: `Mixed providers ${item.kind} live`, kind: item.kind, minecraftVersion: item.minecraftVersion, minMemory: 512, maxMemory: 2048 });
        await waitInstalled(server.id); created.push(server);
        await fs.mkdir(path.join(server.directory, 'world'), { recursive: true }); await fs.writeFile(path.join(server.directory, 'world', 'ember-live-canary.txt'), `Preserve this test world data for ${server.id}`);
        await assert.rejects(app.invoke('server.action', { id: server.id, action: 'start' }), /EULA/i);
        await record({ test: 'server-installed-eula-gated', passed: true, kind: item.kind, serverId: server.id, java: store.server(server.id).javaVersion, loaderVersion: store.server(server.id).loaderVersion });
        const before = await snapshot(server);
        await app.invoke('mod.add', { serverId: server.id, provider: 'curseforge', projectId: cf.project.id, versionId: cf.version.id });
        let evidence = await verify(server);
        assert.ok(evidence.graph.length, 'CurseForge Waystones must resolve required dependencies');
        assert.ok(store.mods(server.id).some(m => m.provider === 'curseforge' && m.projectId !== cf.project.id));
        const backupId = await verifyBackup(server, before);
        await record({ test: 'curseforge-dependency-install', passed: true, kind: item.kind, serverId: server.id, requested: cf.project.title, ...evidence, verifiedBackupId: backupId });
        const dependency = store.mods(server.id).find(m => m.id === 'balm'); assert.ok(dependency);
        const beforeBlocked = await snapshot(server);
        await assert.rejects(app.invoke('mod.remove', { serverId: server.id, file: dependency.file }), /requires|missing|blocked/i);
        await assert.rejects(app.invoke('mod.toggle', { serverId: server.id, file: dependency.file, enabled: false }), /requires|missing|blocked/i);
        assert.deepEqual(await snapshot(server), beforeBlocked);
        await record({ test: 'required-curseforge-dependency-protected', passed: true, kind: item.kind, serverId: server.id, dependency: dependency.id, fileAndManifestHashesUnchanged: true });
        if (item.kind === 'fabric') {
          const prior = await snapshot(server); const original = store.put.bind(store); let injected = false;
          store.put = function<T>(kind: string, id: string, value: T) { if (!injected && kind === 'mods' && id === server!.id) { injected = true; throw Object.assign(new Error('Injected persistence failure after mod directory swap'), { code: 'ENOSPC' }); } return original(kind, id, value); };
          try { await assert.rejects(app.invoke('mod.add', { serverId: server.id, provider: 'modrinth', projectId: mr.project.id, versionId: mr.version.id }), /Injected persistence failure/); }
          finally { store.put = original; }
          assert.equal(injected, true); assert.deepEqual(await snapshot(server), prior);
          await record({ test: 'failed-commit-rolls-back-real-mixed-provider-change', passed: true, kind: item.kind, serverId: server.id, injectedFailure: 'Store.put after real directory swap', filesManifestWorldAndPropertiesUnchanged: true, verifiedBackupId: await verifyBackup(server, prior) });
        }
        await app.invoke('mod.add', { serverId: server.id, provider: 'modrinth', projectId: mr.project.id, versionId: mr.version.id });
        evidence = await verify(server); assert.deepEqual([...new Set(store.mods(server.id).map(m => m.provider))].sort(), ['curseforge', 'modrinth']);
        await record({ test: 'mixed-provider-add', passed: true, kind: item.kind, serverId: server.id, requested: mr.project.title, ...evidence });
        if (item.kind !== 'neoforge') {
          const project = item.kind === 'fabric' ? cf.project : mr.project;
          const version = item.kind === 'fabric' ? cf.version : mr.version;
          let selected = store.mods(server.id).find(m => m.provider === project.provider && m.projectId === project.id); assert.ok(selected);
          await app.invoke('mod.toggle', { serverId: server.id, file: selected.file, enabled: false });
          selected = store.mods(server.id).find(m => m.provider === project.provider && m.projectId === project.id); assert.ok(selected && !selected.enabled && selected.file.endsWith('.disabled'));
          await app.invoke('mod.toggle', { serverId: server.id, file: selected.file, enabled: true });
          selected = store.mods(server.id).find(m => m.provider === project.provider && m.projectId === project.id); assert.ok(selected?.enabled);
          await app.invoke('mod.remove', { serverId: server.id, file: selected.file }); assert.ok(!store.mods(server.id).some(m => m.provider === project.provider && m.projectId === project.id));
          await app.invoke('mod.add', { serverId: server.id, provider: project.provider, projectId: project.id, versionId: version.id });
          await record({ test: 'disable-enable-remove-readd', passed: true, provider: project.provider, kind: item.kind, serverId: server.id, project: project.title, ...await verify(server) });
        }
        assert.equal((await snapshot(server)).worldCanary, before.worldCanary);
        await record({ test: 'platform-complete', passed: true, kind: item.kind, serverId: server.id, durationMs: Date.now() - startedAt });
      } catch (error) { await record({ test: 'platform-workflow', passed: false, kind: item.kind, serverId: server?.id, error: errorText(error), durationMs: Date.now() - startedAt }); }
    }
    if (!process.argv.includes('--discover')) {
      const expected = await Promise.all(created.map(async server => ({ server, state: await snapshot(server), backups: store.backups(server.id).length })));
      await app.shutdown(); closed = true; store = await Store.open(root); app = new AppService(root, store, emit, desktop); closed = false; await app.initialize();
      for (const value of expected) { assert.deepEqual(await snapshot(value.server), value.state); assert.equal(store.backups(value.server.id).length, value.backups); await verify(value.server); }
      await record({ test: 'restart-persistence-and-transaction-recovery', passed: true, servers: created.map(s => ({ id: s.id, kind: s.kind })), eulaAccepted: false, runtimeVerified: false, credentialsWrittenToDatabase: false });
    }
  } finally { if (!closed) await app.shutdown(); key = ''; }
  await fs.writeFile(path.join(root, `history-${Date.now()}.json`), JSON.stringify(results, null, 2));
  if (results.some(result => result.passed === false)) process.exitCode = 1;
}
void main().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
