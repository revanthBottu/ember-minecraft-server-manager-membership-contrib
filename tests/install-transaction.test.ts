import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import yazl from 'yazl';
import { Installer } from '../src/main/install';
import { SoftwareInstaller } from '../src/main/install/software';
import { scanMods } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { InstallContext } from '../src/main/contracts';
import type { InstallJob, ServerRecord } from '../src/shared/types';

let root: string;
beforeEach(async () => { const base = path.resolve('.local/test-install'); await fs.mkdir(base, { recursive: true }); root = await fs.mkdtemp(path.join(base, 'case-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
function fixture(): { server: ServerRecord; job: InstallJob; context: InstallContext } {
  const id = randomUUID(); const now = new Date().toISOString();
  return { server: { id, name: 'Test server', kind: 'vanilla', minecraftVersion: '1.21.1', directory: path.join(root, 'servers', id), status: 'installing', port: 25565, minMemory: 512, maxMemory: 2048, eulaAccepted: false, createdAt: now, runtimeVerified: false, jvmArgs: [] }, job: { id: randomUUID(), serverId: id, name: 'Test', phase: 'preparing', progress: 0, message: '', startedAt: now, updatedAt: now, warnings: [] }, context: { root, emit: vi.fn(), updateJob: vi.fn(), updateServer: vi.fn(), downloads: { download: vi.fn(), list: () => [], action() {} }, java: { ensure: vi.fn(), list: async () => [] }, catalog: { search: vi.fn(), project: vi.fn(), versions: vi.fn(), version: vi.fn() } } };
}
async function zip(file: string, entries: Record<string, string | Buffer>): Promise<void> {
  const archive = new yazl.ZipFile(); for (const [name, value] of Object.entries(entries)) archive.addBuffer(typeof value === 'string' ? Buffer.from(value) : value, name);
  const output = createWriteStream(file); archive.outputStream.pipe(output); archive.end(); await new Promise<void>((resolve, reject) => { output.on('close', resolve); output.on('error', reject); archive.outputStream.on('error', reject); });
}
function fakeSoftware() {
  vi.spyOn(SoftwareInstaller.prototype, 'install').mockImplementation(async (server, stage) => {
    await zip(path.join(stage, 'server.jar'), { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: test.Main\n' });
    server.launch = { javaPath: 'test-java', args: ['-jar', 'server.jar', 'nogui'], cwd: server.directory }; server.javaVersion = 21;
  });
}
describe('installation transaction', () => {
  it('commits generated files while preserving explicit EULA and verification gates', async () => {
    const { server, job, context } = fixture(); fakeSoftware();
    const result = await new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion }, job);
    expect(result.status).toBe('awaiting-eula'); expect(result.runtimeVerified).toBe(false); expect(result.eulaAccepted).toBe(false);
    expect(await fs.readFile(path.join(result.directory, 'eula.txt'), 'utf8')).toContain('eula=false');
    expect(await fs.readFile(path.join(result.directory, 'server.properties'), 'utf8')).toContain('server-ip=127.0.0.1');
    expect(job.phase).toBe('awaiting-eula'); expect(job.progress).toBeLessThan(100);
  });
  it.runIf(process.platform === 'win32')('retries a transient Windows lock and commits the intact staged installation', async () => {
    const { server, job, context } = fixture(); fakeSoftware();
    const stage = path.join(path.dirname(server.directory), `.ember-install-${server.id}`, 'server');
    const rename = fs.rename.bind(fs); let commitAttempts = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (source === stage && destination === server.directory && ++commitAttempts === 1) throw Object.assign(new Error('Transient Windows lock'), { code: 'EPERM' });
      return rename(source, destination);
    });
    const result = await new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion }, job);
    expect(commitAttempts).toBeGreaterThanOrEqual(2); expect(result.status).toBe('awaiting-eula'); expect(result.runtimeVerified).toBe(false);
    expect((await fs.readFile(path.join(result.directory, 'server.jar'))).readUInt32LE()).toBe(0x04034b50);
    expect(await fs.readFile(path.join(result.directory, 'eula.txt'), 'utf8')).toContain('eula=false');
    expect(JSON.parse(await fs.readFile(path.join(result.directory, '.ember-install.json'), 'utf8')).minecraftVersion).toBe(server.minecraftVersion);
    await expect(fs.access(stage)).rejects.toThrow();
  });
  it('retains valid staging evidence and records failure when the final rename stays locked', async () => {
    const { server, job, context } = fixture(); fakeSoftware();
    const stage = path.join(path.dirname(server.directory), `.ember-install-${server.id}`, 'server');
    const rename = fs.rename.bind(fs); let commitAttempts = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (source === stage && destination === server.directory) { commitAttempts++; throw Object.assign(new Error('Persistent Windows lock'), { code: 'EPERM' }); }
      return rename(source, destination);
    });
    await expect(new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion }, job)).rejects.toThrow('Persistent Windows lock');
    expect(commitAttempts).toBeGreaterThanOrEqual(process.platform === 'win32' ? 2 : 1);
    expect(server.status).toBe('failed'); expect(server.runtimeVerified).toBe(false); expect(server.eulaAccepted).toBe(false); expect(job.phase).toBe('failed');
    expect(context.updateServer).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', error: 'Persistent Windows lock' }));
    await expect(fs.access(server.directory)).rejects.toThrow();
    expect((await fs.readFile(path.join(stage, 'server.jar'))).readUInt32LE()).toBe(0x04034b50);
    expect(await fs.readFile(path.join(stage, 'eula.txt'), 'utf8')).toContain('eula=false');
    expect(JSON.parse(await fs.readFile(path.join(stage, '.ember-install.json'), 'utf8')).minecraftVersion).toBe(server.minecraftVersion);
  });
  it('leaves a proxy stopped and unverified without manufacturing a Minecraft EULA decision', async () => {
    const { server, job, context } = fixture(); fakeSoftware(); server.kind = 'velocity'; server.minecraftVersion = '4.4.0';
    const result = await new Installer(context).install(server, { name: server.name, kind: 'velocity', minecraftVersion: '4.4.0' }, job);
    expect(result.status).toBe('stopped'); expect(result.runtimeVerified).toBe(false); expect(result.eulaAccepted).toBe(false); expect(job.phase).toBe('validating');
    await expect(fs.access(path.join(result.directory, 'eula.txt'))).rejects.toThrow();
  });
  it('never replaces existing worlds or configuration', async () => {
    const { server, job, context } = fixture(); fakeSoftware();
    await fs.mkdir(path.join(server.directory, 'world'), { recursive: true }); await fs.writeFile(path.join(server.directory, 'world', 'level.dat'), 'precious');
    await expect(new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion }, job)).rejects.toThrow('refuses to overwrite');
    expect(await fs.readFile(path.join(server.directory, 'world', 'level.dat'), 'utf8')).toBe('precious'); expect(SoftwareInstaller.prototype.install).not.toHaveBeenCalled();
  });
  it('keeps partial downloads out of the final server and records failure', async () => {
    const { server, job, context } = fixture();
    vi.spyOn(SoftwareInstaller.prototype, 'install').mockImplementation(async (_server, stage) => { await fs.writeFile(path.join(stage, 'incomplete.jar'), 'partial'); throw new Error('Intentional network failure'); });
    await expect(new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion }, job)).rejects.toThrow('network failure');
    expect(server.status).toBe('failed'); expect(job.phase).toBe('failed'); await expect(fs.access(server.directory)).rejects.toThrow();
    expect(await fs.readFile(path.join(path.dirname(server.directory), `.ember-install-${server.id}`, 'server', 'incomplete.jar'), 'utf8')).toBe('partial');
  });
  it('omits client-only files and layers server overrides over shared ones', async () => {
    const { server, job, context } = fixture(); fakeSoftware(); const archive = path.join(root, 'test.mrpack');
    const manifest = { formatVersion: 1, game: 'minecraft', name: 'Server-aware pack', versionId: '1', dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.10' }, files: [{ path: 'mods/client.jar', hashes: { sha1: 'a'.repeat(40), sha512: 'b'.repeat(128) }, downloads: ['https://cdn.modrinth.com/client.jar'], fileSize: 1, env: { server: 'unsupported', client: 'required' } }] };
    await zip(archive, { 'modrinth.index.json': JSON.stringify(manifest), 'overrides/config/example.txt': 'shared', 'server-overrides/config/example.txt': 'server', 'client-overrides/config/client.txt': 'client', 'overrides/eula.txt': 'eula=true', 'overrides/server.properties': 'server-ip=0.0.0.0\nonline-mode=false\n' });
    const result = await new Installer(context).install(server, { name: server.name, kind: 'fabric', minecraftVersion: '1.21.1', localArchive: archive }, job);
    expect(await fs.readFile(path.join(result.directory, 'config', 'example.txt'), 'utf8')).toBe('server'); await expect(fs.access(path.join(result.directory, 'config', 'client.txt'))).rejects.toThrow();
    expect(context.downloads.download).not.toHaveBeenCalled(); expect(job.warnings.some(w => w.includes('client-only'))).toBe(true);
    expect(await fs.readFile(path.join(result.directory, 'eula.txt'), 'utf8')).toContain('eula=false'); expect(await fs.readFile(path.join(result.directory, 'server.properties'), 'utf8')).toContain('online-mode=true');
    const preserved = JSON.parse(await fs.readFile(path.join(result.directory, '.ember-client-index.json'), 'utf8'));
    expect(preserved).toEqual(manifest); expect(preserved.files[0].env).toEqual({ server: 'unsupported', client: 'required' });
    await expect(fs.access(path.join(result.directory, 'mods', 'client.jar'))).rejects.toThrow();
  });
  it('rejects a restricted provider download with an actionable import path', async () => {
    const { server, job, context } = fixture();
    vi.mocked(context.catalog.project).mockResolvedValue({ id: '123', provider: 'curseforge', slug: 'test', title: 'Restricted', description: '', author: 'Author', screenshots: [], downloads: 0, categories: [], gameVersions: ['1.21.1'], loaders: ['fabric'], websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/test', projectType: 'modpack' });
    vi.mocked(context.catalog.version).mockResolvedValue({ id: '456', projectId: '123', provider: 'curseforge', name: 'Test', version: '1', gameVersions: ['1.21.1'], loaders: ['fabric'], publishedAt: '', releaseType: 'release', files: [{ name: 'test.zip', size: 1, hashes: { sha1: 'a'.repeat(40) } }], dependencies: [] });
    await expect(new Installer(context).install(server, { name: 'Test', kind: 'fabric', minecraftVersion: '1.21.1', provider: 'curseforge', projectId: '123', versionId: '456' }, job)).rejects.toThrow('author restricts third-party downloads');
    expect(context.downloads.download).not.toHaveBeenCalled(); expect(server.status).toBe('failed');
  });
  it.each(['.ember-mods.json', '.ember-client-index.json', '.ember-transactions/fake/journal.json', 'config/.ember-install.json', 'config/.EMBER-TRANSACTIONS/fake/journal.json'])('rejects reserved pack override %s before final commit', async reserved => {
    const { server, job, context } = fixture(); fakeSoftware(); const archive = path.join(root, 'reserved.mrpack');
    await zip(archive, { 'modrinth.index.json': JSON.stringify({ formatVersion: 1, game: 'minecraft', name: 'Unsafe overrides', versionId: '1', dependencies: { minecraft: '1.21.1' }, files: [] }), [`overrides/${reserved}`]: '{"state":"swapping"}' });
    await expect(new Installer(context).install(server, { name: 'Unsafe overrides', kind: 'vanilla', minecraftVersion: '1.21.1', localArchive: archive }, job)).rejects.toThrow('reserved Ember-managed files');
    await expect(fs.access(server.directory)).rejects.toThrow(); expect(server.status).toBe('failed'); expect(SoftwareInstaller.prototype.install).not.toHaveBeenCalled();
  });
  it.each([false, true])('prioritizes an official server pack over the client mod list and client overrides (nested ZIP: %s)', async nested => {
    const { server, job, context } = fixture(); fakeSoftware();
    const clientArchive = path.join(root, 'client.zip'); const officialArchive = path.join(root, 'official.zip');
    await zip(clientArchive, { 'manifest.json': JSON.stringify({ manifestType: 'minecraftModpack', manifestVersion: 1, name: 'Official pack', minecraft: { version: '1.20.1', modLoaders: [{ id: 'forge-47.3.0', primary: true }] }, files: [{ projectID: 999, fileID: 998, required: true }], overrides: 'overrides' }), 'overrides/config/preference.txt': 'client' });
    await zip(officialArchive, { 'official-server/mods/server-mod.jar': 'bundled author artifact', 'official-server/config/preference.txt': 'server', 'official-server/start.bat': 'DO NOT RUN', 'official-server/eula.txt': 'eula=true' });
    if (nested) { const contents = await fs.readFile(officialArchive); await zip(officialArchive, { 'server pack.zip': contents, 'readme.txt': 'Unzip the included server pack.' }); }
    vi.mocked(context.catalog.project).mockResolvedValue({ id: '123', provider: 'curseforge', slug: 'test', title: 'Official pack', description: '', author: 'Author', screenshots: [], downloads: 0, categories: [], gameVersions: ['1.20.1'], loaders: ['forge'], websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/test', projectType: 'modpack' });
    vi.mocked(context.catalog.version).mockImplementation(async (_provider, _project, versionId) => ({ id: versionId, projectId: '123', provider: 'curseforge', name: 'Test', version: '1', gameVersions: ['1.20.1'], loaders: ['forge'], publishedAt: '', releaseType: 'release', files: [{ name: versionId === '456' ? 'client.zip' : 'official.zip', url: versionId === '456' ? 'https://edge.forgecdn.net/client.zip' : 'https://edge.forgecdn.net/official.zip', size: 1, hashes: { sha1: 'a'.repeat(40) } }], dependencies: [], serverPackFileId: versionId === '456' ? '457' : undefined }));
    vi.mocked(context.downloads.download).mockImplementation(async options => { await fs.copyFile(options.url.endsWith('/client.zip') ? clientArchive : officialArchive, options.destination); return options.destination; });
    const result = await new Installer(context).install(server, { name: 'Test', kind: 'forge', minecraftVersion: '1.20.1', provider: 'curseforge', projectId: '123', versionId: '456' }, job);
    expect(await fs.readFile(path.join(result.directory, 'config', 'preference.txt'), 'utf8')).toBe('server');
    expect(await fs.readFile(path.join(result.directory, 'eula.txt'), 'utf8')).toContain('eula=false');
    expect(context.catalog.version).toHaveBeenCalledTimes(2); expect(context.downloads.download).toHaveBeenCalledTimes(2);
    expect(server.kind).toBe('forge'); expect(server.loaderVersion).toBe('47.3.0');
  });
  it.each(['[1.18.1,1.19)', '[1.18.1,1.18.2)'])('retains exact authored files despite incomplete API labels while preserving JAR constraints %s', async range => {
    const { server, job, context } = fixture(); fakeSoftware(); const archive = path.join(root, 'authored.zip');
    await zip(archive, { 'manifest.json': JSON.stringify({ manifestType: 'minecraftModpack', manifestVersion: 1, name: 'Exact authored pack', minecraft: { version: '1.18.2', modLoaders: [{ id: 'forge-40.2.34', primary: true }] }, files: [{ projectID: 355542, fileID: 3559773, required: true }] }) });
    vi.mocked(context.catalog.version).mockResolvedValue({ id: '3559773', projectId: '355542', provider: 'curseforge', name: 'harvest-1.18.1-1.1.jar', version: '1.1', gameVersions: ['1.18.1'], loaders: ['forge'], publishedAt: '', releaseType: 'release', files: [{ name: 'harvest.jar', url: 'https://edge.forgecdn.net/harvest.jar', size: 1, hashes: { sha1: 'a'.repeat(40) } }], dependencies: [] });
    vi.mocked(context.downloads.download).mockImplementation(async options => { await fs.mkdir(path.dirname(options.destination), { recursive: true }); await zip(options.destination, { 'META-INF/mods.toml': `modLoader="javafml"\nloaderVersion="[38,)"\n[[mods]]\nmodId="harvest"\nversion="1.1"\ndisplayName="Harvest"\n[[dependencies.harvest]]\nmodId="minecraft"\nmandatory=true\nversionRange="${range}"\nside="BOTH"\n` }); return options.destination; });
    const result = await new Installer(context).install(server, { name: 'Exact pack', kind: 'forge', minecraftVersion: '1.18.2', localArchive: archive }, job);
    expect(context.catalog.version).toHaveBeenCalledWith('curseforge', '355542', '3559773'); expect(context.downloads.download).toHaveBeenCalledOnce();
    expect(job.warnings.some(w => w.includes('provider labels do not list Minecraft 1.18.2'))).toBe(true);
    const scanned = await scanMods(result.directory, [], 'forge'); expect(scanned[0].metadata?.depends.minecraft).toBe(range);
    expect(checkCompatibility(scanned, result).filter(i => i.severity === 'error').length).toBe(range === '[1.18.1,1.19)' ? 0 : 1);
    expect(result.runtimeVerified).toBe(false); expect(result.eulaAccepted).toBe(false);
  });
});
