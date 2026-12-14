import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cloneRuntimeInstallation, discoverInstalledServers, readRuntimeConsent } from './live-server-runtimes';
import type { ServerRecord } from '../src/shared/types';

let root: string;
beforeEach(async () => { root = path.resolve('.local', `runtime-harness-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
async function fixture(): Promise<ServerRecord> {
  const directory = path.join(root, 'source'); await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'server.jar'), 'inert artifact: never executed');
  await fs.writeFile(path.join(directory, 'eula.txt'), '# Source remains unaccepted\neula=false\n');
  await fs.writeFile(path.join(directory, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=25565\nlevel-name=precious\n');
  return { id: 'source', name: 'Inert source', kind: 'fabric', minecraftVersion: '1.21.1', directory, status: 'awaiting-eula', port: 25565, minMemory: 512, maxMemory: 2048, eulaAccepted: false, runtimeVerified: false, createdAt: new Date().toISOString(), jvmArgs: [], launch: { javaPath: path.join(root, 'never-run.exe'), args: ['-jar', 'server.jar', 'nogui'], cwd: directory } };
}

describe('live runtime harness consent guard', () => {
  it('blocks a missing consent record', async () => { await expect(readRuntimeConsent(path.join(root, 'absent.json'))).rejects.toThrow(/explicit user EULA consent/); });
  it.each([{ accepted: false, scope: 'isolated-local-tests' }, { accepted: 'true', scope: 'isolated-local-tests' }, { accepted: true, scope: 'all-servers' }, { scope: 'isolated-local-tests' }])('rejects invalid fixture consent %j', async record => {
    const file = path.join(root, 'fixture-consent.json'); await fs.writeFile(file, JSON.stringify(record));
    await expect(readRuntimeConsent(file)).rejects.toThrow(/accepted:true/);
  });
  it('reads the explicit isolated-test scope without changing the fixture record', async () => {
    // This file is deliberately outside the fixed executable consent path; no server is started.
    const file = path.join(root, 'fixture-consent.json'); const text = JSON.stringify({ accepted: true, scope: 'isolated-local-tests', acceptedAt: 'fixture-only' });
    await fs.writeFile(file, text); const result = await readRuntimeConsent(file);
    expect(result.scope).toBe('isolated-local-tests'); expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(await fs.readFile(file, 'utf8')).toBe(text);
  });
});

describe('live runtime harness isolation', () => {
  it('copies installation artifacts while excluding all worlds, player data, internal state and EULA', async () => {
    const source = await fixture();
    const files: Record<string, string> = { 'precious/level.dat': 'original world', 'precious/region/r.0.0.mca': 'original chunks', 'world/canary.txt': 'provider-test canary', 'another-world/level.dat': 'alternate world', 'another-world/custom.txt': 'world extension', 'nested/playerdata/player.dat': 'player identity', '.ember/logs/old.log': 'old runtime', '.ember-transactions/pending/journal.json': '{}', 'ops.json': '["player"]', '.fabric/server/library.jar': 'required loader library', 'config/example.toml': 'preserved=true', 'mods/example.jar': 'inert mod' };
    for (const [name, text] of Object.entries(files)) { const file = path.join(source.directory, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); }
    const target = path.join(root, 'isolated'); await cloneRuntimeInstallation(source, target);
    for (const name of ['precious', 'world', 'another-world', 'nested/playerdata', '.ember', '.ember-transactions', 'ops.json', 'eula.txt']) await expect(fs.stat(path.join(target, name))).rejects.toThrow();
    expect(await fs.readFile(path.join(target, '.fabric/server/library.jar'), 'utf8')).toBe('required loader library');
    expect(await fs.readFile(path.join(target, 'mods/example.jar'), 'utf8')).toBe('inert mod');
    expect(await fs.readFile(path.join(target, 'config/example.toml'), 'utf8')).toBe('preserved=true');
    expect(await fs.readFile(path.join(source.directory, 'precious/level.dat'), 'utf8')).toBe('original world');
    expect(await fs.readFile(path.join(source.directory, 'world/canary.txt'), 'utf8')).toBe('provider-test canary');
    expect(await fs.readFile(path.join(source.directory, 'eula.txt'), 'utf8')).toBe('# Source remains unaccepted\neula=false\n');
  });
  it('rejects destinations nested inside the source before creating files', async () => {
    const source = await fixture(); const target = path.join(source.directory, 'nested-clone');
    await expect(cloneRuntimeInstallation(source, target)).rejects.toThrow(/outside the source/);
    await expect(fs.stat(target)).rejects.toThrow();
  });
  it('rejects absolute source references in argument files without accepting an EULA', async () => {
    const source = await fixture(); source.launch!.args = ['@args.txt'];
    await fs.writeFile(path.join(source.directory, 'args.txt'), `-Duser.dir=${source.directory}\n`);
    const target = path.join(root, 'isolated');
    await expect(cloneRuntimeInstallation(source, target)).rejects.toThrow(/references the source/);
    await expect(fs.stat(path.join(target, 'eula.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(source.directory, 'eula.txt'), 'utf8')).toContain('eula=false');
  });
  it('discovers committed markers without reading or rewriting the source database', async () => {
    const source = await fixture(); const installRoot = path.join(root, 'installation'); const directory = path.join(installRoot, 'servers', source.id);
    await fs.mkdir(directory, { recursive: true }); source.directory = directory; source.launch!.cwd = directory;
    await fs.writeFile(path.join(directory, '.ember-live-server.json'), JSON.stringify(source));
    const database = path.join(installRoot, 'state.sqlite'); await fs.writeFile(database, 'inert source database canary');
    const found = await discoverInstalledServers([installRoot]);
    expect(found).toHaveLength(1); expect(found[0].server.id).toBe(source.id);
    expect(await fs.readFile(database, 'utf8')).toBe('inert source database canary');
  });
});
