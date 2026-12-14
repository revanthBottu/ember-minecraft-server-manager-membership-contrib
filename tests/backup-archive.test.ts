import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yazl from 'yazl';
import { extractZip, verifyBackupZip, zipDirectory } from '../src/main/files/safety';

let root: string, source: string, file: string, archive: string;

beforeEach(async () => {
  const base = path.resolve('.local', 'backup-archive');
  await fsp.mkdir(base, { recursive: true });
  root = await fsp.mkdtemp(path.join(base, 'test-'));
  source = path.join(root, 'server');
  file = path.join(source, 'level.dat');
  archive = path.join(root, 'snapshot.zip');
  await fsp.mkdir(source);
  await fsp.writeFile(file, randomBytes(192 * 1024));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function writeZip(names: string[], mode = 0o100644) {
  const zip = new yazl.ZipFile();
  const output = pipeline(zip.outputStream, fs.createWriteStream(archive));
  for (const name of names) zip.addBuffer(Buffer.from('world data'), name, { mode });
  zip.end({ forceZip64Format: true, comment: '' });
  await output;
}

describe('backup verification', () => {
  it('reads a complete archive without extracting another copy of the server', async () => {
    await fsp.mkdir(path.join(source, 'empty'));
    await fsp.writeFile(path.join(source, 'blank'), '');
    await zipDirectory(source, archive);
    const write = vi.spyOn(fs, 'createWriteStream');
    const mkdir = vi.spyOn(fsp, 'mkdir');
    await verifyBackupZip(archive);
    expect(write).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    const restored = path.join(root, 'restored');
    await extractZip(archive, restored);
    expect(await fsp.readFile(path.join(restored, 'level.dat'))).toEqual(await fsp.readFile(file));
    expect(await fsp.readdir(path.join(restored, 'empty'))).toEqual([]);
    expect((await fsp.stat(path.join(restored, 'blank'))).size).toBe(0);
  });

  it.each([
    { names: ['world/level.dat', 'WORLD/LEVEL.DAT'], issue: /duplicate/ },
    { names: ['world', 'WORLD/level.dat'], issue: /conflicting/ },
    { names: ['world/region/r.0.0.mca', 'World'], issue: /conflicting/ },
    { names: ['world/aux.txt'], issue: /Unsafe/ },
    { names: ['mods/alias'], mode: 0o120777, issue: /symbolic/ },
  ])('enforces the same portable restore rules for $names', async ({ names, mode, issue }) => {
    await writeZip(names, mode);
    await expect(verifyBackupZip(archive)).rejects.toThrow(issue);
    await expect(extractZip(archive, path.join(root, 'restored'))).rejects.toThrow(issue);
  });

  it('checks the CRC all the way through the last file and catches truncated archives', async () => {
    await writeZip(['world/first.dat', 'world/last.dat']);
    const bytes = await fsp.readFile(archive);
    const last = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    bytes.writeUInt32LE(0, last + 16);
    await fsp.writeFile(archive, bytes);
    await expect(verifyBackupZip(archive)).rejects.toThrow(/CRC/);
    await fsp.truncate(archive, last);
    await expect(verifyBackupZip(archive)).rejects.toThrow();
  });

  it('rejects oversized declared files and entry counts without allocating the reported size', async () => {
    await writeZip(['level.dat']);
    const bytes = await fsp.readFile(archive);
    const entry = bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    bytes.writeUInt32LE(2 * 1024 ** 3 + 1, entry + 24);
    await fsp.writeFile(archive, bytes);
    await expect(verifyBackupZip(archive)).rejects.toThrow(/limits/);
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 6, 6]));
    bytes.writeBigUInt64LE(1_000_001n, end + 32);
    await fsp.writeFile(archive, bytes);
    await expect(verifyBackupZip(archive)).rejects.toThrow(/too many/);
  });
});

describe('archive failure handling', () => {
  it('keeps an existing destination intact if exclusive creation fails', async () => {
    await fsp.writeFile(archive, 'previous backup');
    await expect(zipDirectory(source, archive)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fsp.readFile(archive, 'utf8')).toBe('previous backup');
  });

  it('propagates an asynchronous metadata failure and releases the file handle', async () => {
    const open = fsp.open;
    let input: Awaited<ReturnType<typeof open>> | undefined;
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (...args) => {
      input = await open(...args);
      vi.spyOn(input, 'stat').mockRejectedValueOnce(new Error('Metadata unavailable'));
      return input;
    });
    await expect(zipDirectory(source, archive)).rejects.toThrow('Metadata unavailable');
    expect(input?.fd).toBe(-1);
    await expect(fsp.stat(archive)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['read', 'disk full', 'size change'])(
    'closes the active stream and can retry after %s',
    async (fault) => {
      const original = yazl.ZipFile.prototype.addReadStream;
      let input: fs.ReadStream | undefined;
      let output: fs.WriteStream | undefined;
      const write = fs.createWriteStream;
      vi.spyOn(fs, 'createWriteStream').mockImplementationOnce((...args) => {
        output = write(...args);
        return output;
      });
      vi.spyOn(yazl.ZipFile.prototype, 'addReadStream').mockImplementationOnce(function (
        this: yazl.ZipFile,
        stream,
        name,
        options,
      ) {
        input = stream as fs.ReadStream;
        // A size mismatch is reported by yazl as an asynchronous ZipFile error.
        original.call(this, stream, name, fault === 'size change' ? { ...options, size: 1 } : options);
        if (fault === 'read') queueMicrotask(() => input!.destroy(new Error('Read failed')));
        if (fault === 'disk full')
          queueMicrotask(() => output!.destroy(Object.assign(new Error('Disk full'), { code: 'ENOSPC' })));
      });
      await expect(zipDirectory(source, archive)).rejects.toThrow(
        fault === 'size change'
          ? /unexpected number of bytes/
          : fault === 'read'
            ? /Read failed/
            : /Disk full/,
      );
      expect(input?.closed).toBe(true);
      expect(output?.closed).toBe(true);
      await expect(fsp.stat(archive)).rejects.toMatchObject({ code: 'ENOENT' });
      await zipDirectory(source, archive);
      await verifyBackupZip(archive);
    },
  );
});
