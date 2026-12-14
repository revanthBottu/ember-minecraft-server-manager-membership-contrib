import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as archives from '../src/main/files/safety';
import { BackupManager, captureStableDirectory } from '../src/main/runtime/backups';
import type { RuntimeService } from '../src/main/contracts';
import type { ServerRecord } from '../src/shared/types';

let root: string, server: ServerRecord, backups: string, level: string;
let manager: BackupManager;
const fault = (code: string) => Object.assign(new Error('Injected failure'), { code });

beforeEach(async () => {
  root = path.resolve('.local', 'backup-capture-' + randomUUID());
  backups = path.join(root, 'backups');
  const directory = path.join(root, 'server');
  level = path.join(directory, 'world', 'level.dat');
  await fs.mkdir(path.dirname(level), { recursive: true });
  await fs.writeFile(level, 'original data');
  server = { id: 'world-test', directory, name: 'World', status: 'stopped' } as ServerRecord;
  manager = new BackupManager({ root });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function live() {
  const state = { saving: true };
  const runtime: Pick<RuntimeService, 'isRunning' | 'withLiveSnapshot'> = {
    isRunning: () => true,
    async withLiveSnapshot(_server, capture) {
      state.saving = false;
      try {
        return await capture('live-save', []);
      } finally {
        state.saving = true;
      }
    },
  };
  server.status = 'running';
  manager = new BackupManager({ root, runtime: runtime as RuntimeService });
  return state;
}

describe('bounded backup staging', () => {
  it.each(['EACCES', 'EPERM', 'EBUSY'])(
    'recovers from a temporary %s lock without losing the world file',
    async (code) => {
      const open = fs.open.bind(fs);
      let attempts = 0;
      vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (args[0] === level && ++attempts === 1) throw fault(code);
        return open(...args);
      });
      const backup = await manager.create(server);
      expect(attempts).toBe(2);
      expect(backup.snapshot?.warnings.join(' ')).toMatch(/retried successfully/);
      const restored = path.join(root, 'restored');
      await archives.extractZip(backup.path, restored);
      expect(await fs.readFile(path.join(restored, 'world', 'level.dat'), 'utf8')).toBe('original data');
    },
  );

  it('fails closed after a persistent lock and releases the live save lease and manager lock', async () => {
    const state = live();
    const open = fs.open.bind(fs);
    let attempts = 0;
    const lock = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === level) {
        attempts++;
        throw fault('EACCES');
      }
      return open(...args);
    });
    await expect(manager.create(server)).rejects.toThrow(/three attempts.*level.dat/);
    expect(attempts).toBe(3);
    expect(state.saving).toBe(true);
    expect(await fs.readdir(backups)).toEqual([server.id]);
    expect(await fs.readdir(path.join(backups, server.id))).toEqual([]);
    lock.mockRestore();
    expect((await manager.create(server)).snapshot?.mode).toBe('live-save');
  });

  it('does not publish a partial write on a full disk or erase the previous backup', async () => {
    const previous = await manager.create(server);
    const bytes = await fs.readFile(previous.path);
    const state = live();
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[1] === 'wx' && String(args[0]).endsWith('level.dat')) {
        const write = handle.write.bind(handle);
        handle.write = (async () => {
          await write(Buffer.from('partial'));
          throw fault('ENOSPC');
        }) as typeof handle.write;
      }
      return handle;
    });
    await expect(manager.create(server)).rejects.toThrow(/not enough disk space/i);
    expect(state.saving).toBe(true);
    expect(await fs.readdir(backups)).toEqual([server.id]);
    expect(await fs.readdir(path.join(backups, server.id))).toEqual([path.basename(previous.path)]);
    expect(await fs.readFile(previous.path)).toEqual(bytes);
    expect(await fs.readFile(level, 'utf8')).toBe('original data');
  });

  it('detects additions during staging without retaining two full inventories', async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === level) await fs.writeFile(path.join(path.dirname(level), 'new.txt'), 'later');
      return open(...args);
    });
    const warnings: string[] = [];
    await captureStableDirectory(server.directory, path.join(root, 'staging'), warnings);
    expect(warnings.join(' ')).toMatch(/file list changed/i);
  });
});

describe('verified backup publication', () => {
  it('resumes saving before compression, verifies in private without extracting and then publishes', async () => {
    const state = live();
    const extract = vi.spyOn(archives, 'extractZip');
    const zip = archives.zipDirectory;
    const verify = archives.verifyBackupZip;
    const build = vi.spyOn(archives, 'zipDirectory').mockImplementation(async (source, file) => {
      expect(state.saving).toBe(true);
      await zip(source, file);
    });
    const validate = vi.spyOn(archives, 'verifyBackupZip').mockImplementation(async (file) => {
      expect(state.saving).toBe(true);
      expect(path.basename(file)).toBe('archive.part');
      expect(await fs.readdir(path.join(backups, server.id))).toEqual([]);
      await verify(file);
    });
    const backup = await manager.create(server);
    expect(build).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(extract).not.toHaveBeenCalled();
    expect(await fs.readdir(backups)).toEqual([server.id]);
    expect((await fs.stat(backup.path)).size).toBe(backup.size);
  });

  it('discards a corrupt ZIP, keeps unrelated directories and allows an immediate retry', async () => {
    const other = path.join(backups, '.capture-' + randomUUID() + '-a1b2c3');
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, 'keep.txt'), 'unrelated');
    const verify = archives.verifyBackupZip;
    vi.spyOn(archives, 'verifyBackupZip').mockImplementationOnce(async (file) => {
      await fs.truncate(file, 8);
      await verify(file);
    });
    await expect(manager.create(server)).rejects.toThrow();
    expect(await fs.readdir(path.join(backups, server.id))).toEqual([]);
    expect((await fs.readdir(backups)).sort()).toEqual([path.basename(other), server.id]);
    expect(await fs.readFile(path.join(other, 'keep.txt'), 'utf8')).toBe('unrelated');
    await expect(manager.create(server)).resolves.toMatchObject({ serverId: server.id });
  });

  it('refuses to replace an archive created at the destination immediately before publication', async () => {
    const link = fs.link.bind(fs);
    let original = '';
    vi.spyOn(fs, 'link').mockImplementationOnce(async (source, destination) => {
      original = String(destination);
      await fs.writeFile(destination, 'already exists', { flag: 'wx' });
      return link(source, destination);
    });
    await expect(manager.create(server)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(original, 'utf8')).toBe('already exists');
    expect(await fs.readdir(backups)).toEqual([server.id]);
  });

  it('refuses to publish a file replaced after verification', async () => {
    const verify = archives.verifyBackupZip;
    vi.spyOn(archives, 'verifyBackupZip').mockImplementationOnce(async (file) => {
      await verify(file);
      await fs.writeFile(file, 'different contents');
    });
    await expect(manager.create(server)).rejects.toThrow(/changed during verification/);
    expect(await fs.readdir(path.join(backups, server.id))).toEqual([]);
    expect(await fs.readdir(backups)).toEqual([server.id]);
  });

  it('retries publication if a Windows scanner temporarily holds the new archive', async () => {
    const link = vi.spyOn(fs, 'link').mockRejectedValueOnce(fault('EBUSY'));
    const backup = await manager.create(server);
    expect(link).toHaveBeenCalledTimes(2);
    await archives.verifyBackupZip(backup.path);
  });

  it('publishes and restores through a fresh folder on volumes without hard links', async () => {
    vi.spyOn(fs, 'link').mockRejectedValueOnce(fault('ENOTSUP'));
    const backup = await manager.create(server);
    expect(path.dirname(backup.path)).toBe(path.join(backups, server.id, backup.id));
    await fs.writeFile(level, 'changed data');
    await manager.restore(server, backup);
    expect(await fs.readFile(level, 'utf8')).toBe('original data');
  });
});
