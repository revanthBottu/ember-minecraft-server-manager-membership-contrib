import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DriveFolderClient, findDriveDesktop, type DriveFolderIdentity } from '../src/main/cloud/drive-folder';

let root: string, data: string, selected: string, source: string, client: DriveFolderClient;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
beforeEach(async () => {
  root = path.resolve('.local', `drive-folder-${randomUUID()}`); data = path.join(root, 'data'); selected = path.join(root, "Drive's folder"); source = path.join(data, 'backup.zip');
  await fs.mkdir(data, { recursive: true }); await fs.mkdir(selected); await fs.writeFile(source, Buffer.alloc(2 * 1024 * 1024 + 31, 71));
  client = new DriveFolderClient({ protectedRoots: () => [data] });
  vi.spyOn(client, 'status').mockResolvedValue({ installed: true, running: false, candidates: [] });
});
afterEach(async () => { client.shutdown(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); });
const configure = () => client.configure(selected);
const copy = (folder: DriveFolderIdentity, backupId = 'backup-a', progress?: (bytes: number, total: number) => void, signal?: AbortSignal) => client.copy({ source, folder, backupId, serverId: 'server-a' }, progress, signal);
const target = (backupId = 'backup-a') => path.join(selected, 'Ember Backups', 'server-a', `${backupId}.zip`);
const partials = () => fs.readdir(path.join(selected, 'Ember Backups', 'server-a')).then(names => names.filter(name => name.endsWith('.partial')), () => []);

describe('Drive for desktop discovery and destination identity', () => {
  it('finds only official versioned layouts and skips incomplete or unrelated entries', async () => {
    const programFiles = path.join(root, 'Program Files');
    for (const version of ['1.0', '9.0.0', '134.0.1.0', 'not-a-version']) {
      const dir = path.join(programFiles, 'Google', 'Drive File Stream', version); await fs.mkdir(dir, { recursive: true });
      if (version !== '1.0') await fs.writeFile(path.join(dir, 'GoogleDriveFS.exe'), 'fixture executable; never launched');
    }
    expect(await findDriveDesktop([programFiles])).toBe(path.join(programFiles, 'Google', 'Drive File Stream', '134.0.1.0', 'GoogleDriveFS.exe'));
    expect(await findDriveDesktop([path.join(root, 'absent')])).toBeUndefined();
  });
  it('never launches an unsigned executable placed in an installation-shaped directory', async () => {
    if (process.platform !== 'win32') return;
    const fakeRoot = path.join(root, 'Program Files'), directory = path.join(fakeRoot, 'Google', 'Drive File Stream', '999.0.0'); await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, 'GoogleDriveFS.exe'), 'not an executable');
    vi.stubEnv('ProgramFiles', fakeRoot); vi.stubEnv('ProgramFiles(x86)', fakeRoot);
    await expect(client.launch()).rejects.toThrow(/valid Google signature/);
  });
  it('creates a unique binding marker and warns that an ordinary picked folder has unverified sync', async () => {
    const folder = await configure();
    expect(folder.path).toBe(selected); expect(folder.recognized).toBe(false); expect(folder.warning).toMatch(/only verifies the local copy/);
    expect(folder.token).toMatch(/^[a-f0-9]{64}$/); expect(folder.dev).toBeTruthy(); expect(folder.ino).toBeTruthy();
    expect(JSON.parse(await fs.readFile(path.join(selected, folder.marker), 'utf8'))).toEqual({ version: 1, token: folder.token });
    await expect(client.validate(folder)).resolves.toBeUndefined();
    const another = await configure(); expect(another.marker).not.toBe(folder.marker); await expect(client.validate(folder)).resolves.toBeUndefined();
  });
  it('recognizes a chosen subfolder of a detected Drive mount without claiming remote upload', async () => {
    vi.mocked(client.status).mockResolvedValue({ installed: true, running: true, candidates: [{ path: selected, label: 'Google Drive — My Drive', recognized: true }] });
    const subfolder = path.join(selected, 'Chosen backups'); await fs.mkdir(subfolder);
    const folder = await client.configure(subfolder); expect(folder.recognized).toBe(true); expect(folder.warning).toBeUndefined();
    expect(folder).not.toHaveProperty('uploaded'); expect(folder).not.toHaveProperty('account');
  });
  it('rejects both descendants and ancestors of protected app/server data', async () => {
    const child = path.join(data, 'child'); await fs.mkdir(child);
    await expect(client.configure(data)).rejects.toThrow(/cannot contain/);
    await expect(client.configure(child)).rejects.toThrow(/cannot contain/);
    await expect(client.configure(root)).rejects.toThrow(/cannot contain/);
    await expect(fs.stat(path.join(data, 'Ember Backups'))).rejects.toThrow();
  });
  it('rejects a junction in any ancestor and a pre-existing junction beneath Ember Backups', async () => {
    const link = path.join(root, 'drive-link'); await fs.symlink(selected, link, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(client.configure(link)).rejects.toThrow(/links|junction/);
    await fs.symlink(data, path.join(selected, 'Ember Backups'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(configure()).rejects.toThrow(/links|junction/);
    expect(await fs.readdir(data)).toEqual(['backup.zip']);
  });
  it('does not recreate an unavailable destination root or its missing binding marker', async () => {
    const folder = await configure(); await fs.rm(path.join(selected, folder.marker));
    await expect(client.validate(folder)).rejects.toThrow(/marker is missing/); await expect(copy(folder)).rejects.toThrow(/marker is missing/);
    await expect(fs.stat(path.join(selected, folder.marker))).rejects.toThrow();
    const fresh = await configure(); await fs.rm(selected, { recursive: true, force: true });
    await expect(copy(fresh)).rejects.toThrow(/unavailable/); await expect(fs.stat(selected)).rejects.toThrow();
  });
  it('detects a replaced directory, altered marker, and reused mount identity with a different marker', async () => {
    const folder = await configure();
    await expect(client.validate({ ...folder, ino: String(BigInt(folder.ino) + 1n) })).rejects.toThrow(/identity changed/);
    await fs.writeFile(path.join(selected, folder.marker), JSON.stringify({ version: 1, token: '0'.repeat(64) }));
    await expect(copy(folder)).rejects.toThrow(/marker changed/);
    await fs.writeFile(path.join(selected, folder.marker), 'x'.repeat(5000));
    await expect(client.validate(folder)).rejects.toThrow(/marker is missing or changed/);
    await expect(fs.stat(target())).rejects.toThrow();
  });
  it('rechecks protected roots when the server configuration changes after folder selection', async () => {
    const folder = await configure(); const later = new DriveFolderClient({ protectedRoots: () => [data, path.join(selected, 'new-server')] });
    await expect(later.validate(folder)).rejects.toThrow(/cannot contain/); later.shutdown();
  });
});

describe('verified local handoff without an upload-success claim', () => {
  it('streams, verifies and commits an immutable ZIP with monotonic progress, then deduplicates exact bytes', async () => {
    const folder = await configure(), progress: number[] = [], bytes = await fs.readFile(source);
    const result = await copy(folder, 'backup-a', transferred => { progress.push(transferred); });
    expect(result).toEqual({ path: target(), bytes: bytes.length, sha256: digest(bytes) }); expect(await fs.readFile(target())).toEqual(bytes);
    expect(progress[0]).toBe(0); expect(progress.at(-1)).toBe(bytes.length); expect(progress.every((value, index) => !index || value >= progress[index - 1])).toBe(true);
    expect(await partials()).toEqual([]); expect(await fs.readFile(source)).toEqual(bytes);
    const before = await fs.stat(target(), { bigint: true }); const duplicate = await copy(folder); const after = await fs.stat(target(), { bigint: true });
    expect(duplicate).toEqual(result); expect(after.ino).toBe(before.ino); expect(after.mtimeNs).toBe(before.mtimeNs); expect(await partials()).toEqual([]);
    expect(result).not.toHaveProperty('uploaded'); expect(result).not.toHaveProperty('webViewLink');
  });
  it('preserves a different existing destination without overwriting it', async () => {
    const folder = await configure(); await copy(folder); await fs.writeFile(source, Buffer.alloc(2 * 1024 * 1024 + 31, 99));
    const before = await fs.readFile(target()); await expect(copy(folder)).rejects.toThrow(/not overwritten/);
    expect(await fs.readFile(target())).toEqual(before); expect(await partials()).toEqual([]);
  });
  it('uses an exclusive commit when two client instances race for the same backup name', async () => {
    const folder = await configure(), otherSource = path.join(data, 'other.zip'); await fs.writeFile(otherSource, Buffer.alloc(2 * 1024 * 1024 + 31, 98));
    const other = new DriveFolderClient({ protectedRoots: () => [data] });
    const results = await Promise.allSettled([copy(folder), other.copy({ source: otherSource, folder, backupId: 'backup-a', serverId: 'server-a' })]); other.shutdown();
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1); expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const winner = results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ sha256: string }>;
    expect(digest(await fs.readFile(target()))).toBe(winner.value.sha256); expect(await partials()).toEqual([]);
  });
  it('aborts before starting and during a copy, preserving the source and deleting only its temporary file', async () => {
    const folder = await configure(), original = await fs.readFile(source), before = new AbortController(); before.abort();
    await expect(copy(folder, 'before', undefined, before.signal)).rejects.toThrow(/cancelled/);
    const during = new AbortController();
    await expect(copy(folder, 'during', bytes => { if (bytes > 0) during.abort(); }, during.signal)).rejects.toThrow(/cancelled/);
    expect(await fs.readFile(source)).toEqual(original); expect(await partials()).toEqual([]);
    await expect(fs.stat(target('before'))).rejects.toThrow(); await expect(fs.stat(target('during'))).rejects.toThrow();
    await expect(client.validate(folder)).resolves.toBeUndefined();
  });
  it('shutdown cancels active work and prevents new copies', async () => {
    const folder = await configure(); await expect(copy(folder, 'during', bytes => { if (bytes > 0) client.shutdown(); })).rejects.toThrow(/cancelled/);
    await expect(copy(folder, 'later')).rejects.toThrow(/cancelled|shutting down/); expect(await partials()).toEqual([]);
  });
  it('fails safely if the destination account marker changes during staging', async () => {
    const folder = await configure(); let changed = false;
    await expect(copy(folder, 'account-switch', bytes => { if (bytes && !changed) { changed = true; writeFileSync(path.join(selected, folder.marker), JSON.stringify({ version: 1, token: '0'.repeat(64) })); } })).rejects.toThrow(/marker changed/);
    await expect(fs.stat(target('account-switch'))).rejects.toThrow(); expect(await partials()).toEqual([]); expect(await fs.stat(source)).toBeTruthy();
  });
  it('rejects a source file that changes while being copied', async () => {
    const folder = await configure(); let changed = false;
    await expect(copy(folder, 'source-change', bytes => { if (bytes && !changed) { changed = true; writeFileSync(source, Buffer.alloc(2 * 1024 * 1024 + 31, 8)); } })).rejects.toThrow(/source backup changed/);
    await expect(fs.stat(target('source-change'))).rejects.toThrow(); expect(await partials()).toEqual([]);
  });
  it('detects temporary-file corruption before committing a final archive', async () => {
    const folder = await configure(), open = fs.open.bind(fs); let corrupted = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).endsWith('.partial') && typeof args[1] === 'number' && !corrupted) { corrupted = true; writeFileSync(String(args[0]), Buffer.alloc(2 * 1024 * 1024 + 31, 2)); }
      return open(...args);
    });
    await expect(copy(folder)).rejects.toThrow(/checksum verification failed|changed during verification/); expect(corrupted).toBe(true);
    await expect(fs.stat(target())).rejects.toThrow(); expect(await partials()).toEqual([]);
  });
  it('rejects archive path traversal and junctions introduced beneath the configured destination', async () => {
    const folder = await configure(); await expect(copy(folder, '../escape')).rejects.toThrow(/Invalid backup identity/);
    await fs.symlink(data, path.join(selected, 'Ember Backups', 'server-a'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(copy(folder)).rejects.toThrow(/links|junction/); expect(await fs.readdir(data)).toEqual(['backup.zip']);
  });
  it('rejects unsafe source ancestors and a source already inside the selected Drive destination', async () => {
    const folder = await configure(), link = path.join(root, 'data-link'); await fs.symlink(data, link, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(client.copy({ source: path.join(link, 'backup.zip'), folder, serverId: 'server-a', backupId: 'unsafe-source' })).rejects.toThrow(/links|junction/);
    const inDrive = path.join(selected, 'source.zip'); await fs.writeFile(inDrive, 'not an Ember source backup');
    await expect(client.copy({ source: inDrive, folder, serverId: 'server-a', backupId: 'recursive' })).rejects.toThrow(/source backup must be outside/);
  });
});
