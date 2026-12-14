import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import yazl from 'yazl';
import { Installer } from '../src/main/install';
import { SoftwareInstaller } from '../src/main/install/software';
import { verifyFile } from '../src/main/runtime/downloads';
import type { InstallContext } from '../src/main/contracts';
import type { CatalogVersion, InstallJob, ServerRecord } from '../src/shared/types';

let root: string;
beforeEach(async () => { root = path.resolve('.local', `mrpack-recovery-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
async function zip(file: string, entries: Record<string, string>) {
  const archive = new yazl.ZipFile();
  for (const [name, value] of Object.entries(entries)) archive.addBuffer(Buffer.from(value), name);
  const output = createWriteStream(file); archive.outputStream.pipe(output); archive.end();
  await new Promise<void>((resolve, reject) => { output.once('close', resolve); output.once('error', reject); archive.outputStream.once('error', reject); });
}
async function fixture() {
  const artifact = path.join(root, 'published.jar');
  await zip(artifact, { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n', 'payload.txt': 'The exact publisher artifact, with one inaccurate manifest byte count.' });
  const bytes = await fs.readFile(artifact);
  const hashes = { sha1: createHash('sha1').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('hex') };
  const url = 'https://cdn.modrinth.com/data/Project1/versions/Version1/published.jar';
  const manifest = { formatVersion: 1, game: 'minecraft', name: 'Stale size fixture', versionId: '1', dependencies: { minecraft: '1.21.1' }, files: [{ path: 'mods/published.jar', hashes, downloads: [url], fileSize: bytes.length - 1, env: { server: 'required', client: 'required' } }] };
  const archive = path.join(root, 'fixture.mrpack'); await zip(archive, { 'modrinth.index.json': JSON.stringify(manifest) });
  const id = randomUUID(), now = new Date().toISOString();
  const server: ServerRecord = { id, name: 'Recovery fixture', kind: 'vanilla', minecraftVersion: '1.21.1', directory: path.join(root, 'servers', id), status: 'installing', port: 25565, minMemory: 512, maxMemory: 2048, eulaAccepted: false, runtimeVerified: false, createdAt: now, jvmArgs: [] };
  const job: InstallJob = { id: randomUUID(), serverId: id, name: 'Recovery fixture', phase: 'preparing', progress: 0, message: '', startedAt: now, updatedAt: now, warnings: [] };
  const published: CatalogVersion = { id: 'Version1', projectId: 'Project1', provider: 'modrinth', name: 'Published fixture', version: '1', gameVersions: ['1.21.1'], loaders: [], publishedAt: '', releaseType: 'release', dependencies: [], files: [{ name: 'published.jar', url, hashes: { ...hashes }, size: bytes.length, primary: true }] };
  const context: InstallContext = { root, emit: () => {}, updateJob: () => {}, updateServer: () => {}, java: { ensure: vi.fn(), list: async () => [] },
    catalog: { search: vi.fn(), project: vi.fn(), versions: vi.fn(), version: vi.fn(async () => published) },
    downloads: { list: () => [], action() {}, download: vi.fn(async options => {
      // Real byte-count and checksum verification, with no network and no Java execution.
      await verifyFile(artifact, options.hashes, options.size);
      await fs.mkdir(path.dirname(options.destination), { recursive: true });
      await fs.copyFile(artifact, options.destination); return options.destination;
    }) },
  };
  vi.spyOn(SoftwareInstaller.prototype, 'install').mockImplementation(async (record, stage) => {
    await zip(path.join(stage, 'server.jar'), { 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: fixture.NeverExecuted\n' });
    record.launch = { javaPath: 'fixture-never-executed', args: ['-jar', 'server.jar'], cwd: record.directory }; record.javaVersion = 21;
  });
  const install = () => new Installer(context).install(server, { name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion, localArchive: archive }, job);
  return { artifact, bytes, hashes, url, archive, server, job, published, context, install };
}

describe('MRPACK authoritative size reconciliation', () => {
  it('recovers an inaccurate count only after exact URL and all publisher hashes agree', async () => {
    const test = await fixture(); const installed = await test.install();
    expect(test.context.catalog.version).toHaveBeenCalledExactlyOnceWith('modrinth', 'Project1', 'Version1');
    expect(test.context.downloads.download).toHaveBeenCalledTimes(2);
    expect(vi.mocked(test.context.downloads.download).mock.calls.map(([options]) => options.size)).toEqual([test.bytes.length - 1, test.bytes.length]);
    expect(vi.mocked(test.context.downloads.download).mock.calls.every(([options]) => options.url === test.url && JSON.stringify(options.hashes) === JSON.stringify(test.hashes))).toBe(true);
    expect(await fs.readFile(path.join(installed.directory, 'mods', 'published.jar'))).toEqual(test.bytes);
    expect(test.job.warnings.join('\n')).toContain('Corrected the MRPACK byte count');
    expect(installed.eulaAccepted).toBe(false); expect(installed.runtimeVerified).toBe(false);
  });
  it.each(['sha1', 'sha512', 'missing-sha512', 'url', 'project', 'version'] as const)('refuses reconciliation when the publisher %s does not match', async mismatch => {
    const test = await fixture();
    if (mismatch === 'sha1') test.published.files[0].hashes.sha1 = '0'.repeat(40);
    if (mismatch === 'sha512') test.published.files[0].hashes.sha512 = '0'.repeat(128);
    if (mismatch === 'missing-sha512') delete test.published.files[0].hashes.sha512;
    if (mismatch === 'url') test.published.files[0].url = 'https://cdn.modrinth.com/data/Project1/versions/Version1/substitute.jar';
    if (mismatch === 'project') test.published.projectId = 'Other123';
    if (mismatch === 'version') test.published.id = 'Other123';
    await expect(test.install()).rejects.toThrow(/same project, version, URL, and all manifest hashes/);
    expect(test.context.downloads.download).toHaveBeenCalledTimes(1);
    expect(test.job.warnings).toEqual([]);
    await expect(fs.stat(test.server.directory)).rejects.toThrow();
  });
  it.each([0, -1, 1.5, 9 * 1024 ** 3])('refuses invalid publisher size %s', async size => {
    const test = await fixture(); test.published.files[0].size = size;
    await expect(test.install()).rejects.toThrow(/different valid file size/);
    expect(test.context.downloads.download).toHaveBeenCalledTimes(1);
  });
  it('never recovers a checksum failure through file-size reconciliation', async () => {
    const test = await fixture(); vi.mocked(test.context.downloads.download).mockRejectedValue(new Error('Download checksum mismatch. The file was rejected.'));
    await expect(test.install()).rejects.toThrow(/checksum mismatch/);
    expect(test.context.catalog.version).not.toHaveBeenCalled();
  });
});
