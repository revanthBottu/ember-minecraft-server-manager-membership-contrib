import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractZip, safePath, zipDirectory, directorySize, validateRelative } from '../src/main/files/safety';
import { BackupManager } from '../src/main/runtime/backups';
import type { ServerRecord } from '../src/shared/types';

let root: string;
beforeEach(async () => { root = path.resolve('.local', `files-test-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
describe('managed filesystem safety', () => {
  it.each(['../outside', 'sub/../../outside', 'C:/outside', '\\\\host\\share', 'file.txt:secret', 'CON', 'sub/NUL.txt', 'CONIN$', 'CONOUT$', 'COM¹.txt', 'LPT²', 'trailing.', 'trailing ', '/root', 'sub\\file'])('rejects unsafe path %s', async value => { await expect(safePath(root, value)).rejects.toThrow(); });
  it('resolves children, including not-yet-created nested directories', async () => { expect(await safePath(root, 'config/server.properties')).toBe(path.join(root, 'config', 'server.properties')); expect(await safePath(root, '')).toBe(root); });
  it('rejects junction traversal even when a lexical path is inside the root', async () => {
    const outside = path.join(root, 'outside'); const managed = path.join(root, 'managed'); await fs.mkdir(outside); await fs.mkdir(managed); await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(outside, path.join(managed, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(safePath(managed, 'link/secret.txt')).rejects.toThrow(/links|junction/);
  });
  it('roundtrips compressed archives and respects the extraction prefix', async () => {
    const source = path.join(root, 'source'); await fs.mkdir(path.join(source, 'overrides', 'config'), { recursive: true }); await fs.mkdir(path.join(source, 'server-overrides'), { recursive: true });
    await fs.writeFile(path.join(source, 'overrides', 'config', 'test.txt'), 'base configuration'); await fs.writeFile(path.join(source, 'server-overrides', 'server.txt'), 'server only');
    const zip = path.join(root, 'test.zip'); await zipDirectory(source, zip);
    const target = path.join(root, 'target'); await extractZip(zip, target, { stripPrefix: 'overrides' });
    expect(await fs.readFile(path.join(target, 'config', 'test.txt'), 'utf8')).toBe('base configuration');
    await expect(fs.stat(path.join(target, 'server.txt'))).rejects.toThrow(); expect(await directorySize(target)).toBe(18);
  });
  it('rejects extraction limits before writing oversized contents', async () => {
    const source = path.join(root, 'source'); await fs.mkdir(source); await fs.writeFile(path.join(source, 'large.txt'), 'x'.repeat(200)); const zip = path.join(root, 'test.zip'); await zipDirectory(source, zip);
    await expect(extractZip(zip, path.join(root, 'target'), { maxBytes: 100 })).rejects.toThrow(/limits/);
  });
  it('rejects corrupt ZIP data by CRC, without committing a corrupted file', async () => {
    const source = path.join(root, 'source'); await fs.mkdir(source); await fs.writeFile(path.join(source, 'small.txt'), 'integrity'); const zip = path.join(root, 'test.zip'); await zipDirectory(source, zip);
    const bytes = await fs.readFile(zip); const index = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); bytes.writeUInt32LE(0, index + 16); await fs.writeFile(zip, bytes);
    await expect(extractZip(zip, path.join(root, 'target'))).rejects.toThrow(/CRC/); await expect(fs.stat(path.join(root, 'target', 'small.txt'))).rejects.toThrow();
  });
  it('rejects output archive inside its source', async () => { await expect(zipDirectory(root, path.join(root, 'recursive.zip'))).rejects.toThrow(/outside/); });
});
describe('provider pack ZIP conventions', () => {
  // yazl normalizes filenames when writing. Use equal-length placeholders to
  // exercise real central and local header names from Windows-built archives.
  async function archive(entries: Array<[string, string?, number?]>) {
    const file = path.join(root, 'pack.zip');
    const zip = new yazl.ZipFile();
    const placeholders = entries.map(([name, data, mode], i) => {
      const directory = data === undefined;
      const placeholder = String(i).padEnd(Buffer.byteLength(name) - Number(directory), '_') + (directory ? '/' : '');
      if (directory) zip.addEmptyDirectory(placeholder);
      else zip.addBuffer(Buffer.from(data), placeholder, { mode: mode ?? 0o100644 });
      return placeholder;
    });
    const written = pipeline(zip.outputStream, createWriteStream(file));
    zip.end(); await written;
    const bytes = await fs.readFile(file);
    for (const [index, [name]] of entries.entries()) {
      const placeholder = placeholders[index];
      const local = bytes.indexOf(placeholder), central = bytes.lastIndexOf(placeholder);
      expect(local).toBeGreaterThan(0);
      expect(central).toBeGreaterThan(local);
      bytes.write(name, local); bytes.write(name, central);
    }
    await fs.writeFile(file, bytes);
    return file;
  }
  it('normalizes safe Windows paths in pack mode and requires strict names for other imports', async () => {
    const pack = await archive([['overrides\\LICENSE', 'license'], ['overrides\\config\\a.txt', 'config']]);
    await expect(extractZip(pack, path.join(root, 'strict'))).rejects.toThrow(/invalid characters/i);
    const out = path.join(root, 'pack');
    await extractZip(pack, out, { modpack: true, stripPrefix: 'overrides' });
    expect(await fs.readFile(path.join(out, 'LICENSE'), 'utf8')).toBe('license');
    expect(await fs.readFile(path.join(out, 'config', 'a.txt'), 'utf8')).toBe('config');
  });
  it.each(['..\\escaped.txt', 'a\\..\\escaped.txt', 'C:\\escaped.txt', '\\\\host\\share', '\\escaped.txt', 'a\\NUL.txt', 'a\\ads:secret', 'a\\trailing.\\test'])('rejects unsafe pack path %s even outside the selected prefix', async name => {
    const pack = await archive([[name, 'untrusted']]);
    await expect(extractZip(pack, path.join(root, 'pack'), { modpack: true, stripPrefix: 'overrides' })).rejects.toThrow();
    await expect(fs.stat(path.join(root, 'escaped.txt'))).rejects.toThrow();
  });
  it('only skips repeated empty directory markers after accounting for every entry', async () => {
    const pack = await archive([['overrides/'], ['overrides/'], ['overrides/a.txt', 'inside']]);
    await expect(extractZip(pack, path.join(root, 'strict'))).rejects.toThrow(/duplicate/);
    await expect(extractZip(pack, path.join(root, 'limited'), { modpack: true, maxEntries: 2 })).rejects.toThrow(/too many/);
    const out = path.join(root, 'pack');
    await extractZip(pack, out, { modpack: true });
    expect(await fs.readFile(path.join(out, 'overrides', 'a.txt'), 'utf8')).toBe('inside');
  });
  it('coalesces case-only aliases of identical pack assets and counts every extracted byte', async () => {
    const pack = await archive([['overrides/config/Veinminer/lib.jar', 'identical'], ['overrides/config/veinminer/lib.jar', 'identical']]);
    await expect(extractZip(pack, path.join(root, 'strict'))).rejects.toThrow(/duplicate/);
    await expect(extractZip(pack, path.join(root, 'limited'), { modpack: true, maxBytes: 17 })).rejects.toThrow(/limits/);
    const out = path.join(root, 'pack');
    await extractZip(pack, out, { modpack: true });
    expect(await fs.readdir(path.join(out, 'overrides', 'config'))).toEqual(['Veinminer']);
    expect(await fs.readFile(path.join(out, 'overrides', 'config', 'Veinminer', 'lib.jar'), 'utf8')).toBe('identical');
  });
  it('rejects a differently capitalized duplicate if any byte differs and preserves the first file', async () => {
    const pack = await archive([['mods/A.jar', 'first'], ['mods/a.jar', 'other']]);
    const out = path.join(root, 'pack');
    await expect(extractZip(pack, out, { modpack: true })).rejects.toThrow(/duplicate/);
    expect(await fs.readFile(path.join(out, 'mods', 'A.jar'), 'utf8')).toBe('first');
  });
  it('enforces CRC on a duplicate asset even when the actual content matches', async () => {
    const pack = await archive([['mods/A.jar', 'first'], ['mods/a.jar', 'first']]);
    const bytes = await fs.readFile(pack);
    const index = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE(0, index + 16); await fs.writeFile(pack, bytes);
    await expect(extractZip(pack, path.join(root, 'pack'), { modpack: true })).rejects.toThrow(/CRC/);
  });
  it.each([
    { entries: [['mods/A.jar', 'data'], ['mods/A.jar', 'data']], reason: /duplicate/ },
    { entries: [['mods/A.jar', 'data'], ['mods/a.jar', 'data'], ['mods/a.jar', 'data']], reason: /duplicate/ },
    { entries: [['mods/a.jar', 'data'], ['mods\\a.jar', 'data']], reason: /duplicate/ },
    { entries: [['mods/'], ['mods', 'file']], reason: /duplicate/ },
    { entries: [['mods', 'file'], ['mods/']], reason: /duplicate/ },
    { entries: [['mods/A.jar', 'data'], ['mods/a.jar', 'data', 0o120777]], reason: /symbolic/ },
  ] as Array<{ entries: Array<[string, string?, number?]>; reason: RegExp }>)('rejects conflicting names, directory types and alias links ($entries)', async ({entries, reason}) => {
    const pack = await archive(entries);
    await expect(extractZip(pack, path.join(root, 'pack'), { modpack: true })).rejects.toThrow(reason);
  });
});
describe('backup restoration', () => {
  it('creates a restorable compressed backup and retains the replaced world', async () => {
    const directory = path.join(root, 'servers', 'server-a'); await fs.mkdir(path.join(directory, 'world'), { recursive: true }); await fs.writeFile(path.join(directory, 'world', 'level.dat'), 'original world'); await fs.writeFile(path.join(directory, 'server.properties'), 'online-mode=true');
    const server = { id: 'server-a', name: 'Test', directory, status: 'stopped' } as ServerRecord;
    const backups = new BackupManager({ root }); const backup = await backups.create(server, 'Before mod update');
    expect(backup.size).toBeGreaterThan(0); await fs.writeFile(path.join(directory, 'world', 'level.dat'), 'changed world');
    await backups.restore(server, backup); expect(await fs.readFile(path.join(directory, 'world', 'level.dat'), 'utf8')).toBe('original world');
    const recovery = (await fs.readdir(path.join(root, 'servers'))).find(name => name.startsWith('server-a.recovery-')); expect(recovery).toBeTruthy();
    expect(await fs.readFile(path.join(root, 'servers', recovery!, 'world', 'level.dat'), 'utf8')).toBe('changed world');
  });
  it('refuses snapshots of running worlds', async () => { const backups = new BackupManager({ root }); await expect(backups.create({ id: 'busy', status: 'running' } as ServerRecord)).rejects.toThrow(/Stop/); });
  it('does not replace a world when the archive is corrupt', async () => {
    const directory = path.join(root, 'servers', 'a'); await fs.mkdir(directory, { recursive: true }); await fs.writeFile(path.join(directory, 'level.dat'), 'protected'); await fs.mkdir(path.join(root, 'backups'), { recursive: true }); const archive = path.join(root, 'backups', 'invalid.zip'); await fs.writeFile(archive, 'invalid');
    const backups = new BackupManager({ root }); await expect(backups.restore({ id: 'a', status: 'stopped', directory } as ServerRecord, { serverId: 'a', path: archive } as any)).rejects.toThrow(); expect(await fs.readFile(path.join(directory, 'level.dat'), 'utf8')).toBe('protected');
  });
});
