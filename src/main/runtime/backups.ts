import { promises as fs, constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BackupRecord, ServerRecord } from '../../shared/types';
import type { BackupService, RuntimeService } from '../contracts';
import { extractZip, safePath, zipDirectory } from '../files/safety';
import { SNAPSHOT_RECOVERY_FILE } from './process';

const excluded = (relative: string) => relative === 'session.lock' || relative.endsWith('/session.lock') || relative === 'logs' || relative.startsWith('logs/') || relative === '.ember/logs' || relative.startsWith('.ember/logs/') || relative === '.ember-transactions' || relative.startsWith('.ember-transactions/') || relative === SNAPSHOT_RECOVERY_FILE;
const unchanged = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
class UnstableBackupFileError extends Error {}

/** A bounded per-file stability check, not an atomic cross-file filesystem snapshot. */
export async function captureStableDirectory(source: string, destination: string, warnings: string[] = []): Promise<void> {
  const relativeDestination = path.relative(path.resolve(source), path.resolve(destination));
  if (!relativeDestination.startsWith(`..${path.sep}`) && relativeDestination !== '..' && !path.isAbsolute(relativeDestination)) throw new Error('Snapshot staging must be outside the server directory.');
  await safePath(source, ''); await fs.mkdir(destination, { recursive: false });
  const files: string[] = [], directories: string[] = [];
  const inventory = async (relative: string, collect: boolean): Promise<string[]> => {
    const result: string[] = [];
    for (const entry of await fs.readdir(await safePath(source, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (excluded(child)) continue;
      if (entry.isSymbolicLink()) throw new Error(`Cannot back up a symbolic link: ${child}`);
      await safePath(source, child);
      result.push(child);
      if (entry.isDirectory()) { if (collect) directories.push(child); result.push(...await inventory(child, collect)); }
      else if (entry.isFile()) { if (collect) files.push(child); }
      else throw new Error(`Unsupported filesystem object: ${child}`);
      if (result.length > 1_000_000) throw new Error('Backup contains too many files.');
    }
    return result;
  };
  const initial = (await inventory('', true)).sort();
  for (const relative of directories) await fs.mkdir(await safePath(destination, relative), { recursive: true });
  const buffer = Buffer.allocUnsafe(1024 * 1024); let total = 0, retries = 0;
  for (const relative of files) {
    let complete = false;
    for (let attempt = 0; attempt < 3 && !complete; attempt++) {
      let input: Awaited<ReturnType<typeof fs.open>> | undefined, output: Awaited<ReturnType<typeof fs.open>> | undefined, temporary: string | undefined;
      try {
        const inputPath = await safePath(source, relative);
        const beforePath = await fs.lstat(inputPath, { bigint: true });
        if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw new Error(`Backup source is no longer a regular file: ${relative}`);
        if (beforePath.size > BigInt(2 * 1024 ** 3)) throw new Error(`Backup file exceeds the supported restore limit of 2 GiB: ${relative}`);
        const target = await safePath(destination, relative);
        temporary = await safePath(destination, `${relative}.ember-${randomUUID()}.tmp`);
        input = await fs.open(inputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const before = await input.stat({ bigint: true });
        if (!before.isFile()) throw new Error(`Backup source is no longer a regular file: ${relative}`);
        if (!unchanged(beforePath, before)) throw new UnstableBackupFileError(`Backup source changed while opening: ${relative}`);
        output = await fs.open(temporary, 'wx');
        let position = 0;
        while (true) {
          const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          if (position + bytesRead > 2 * 1024 ** 3) throw new Error(`Backup file grew beyond its supported restore limit: ${relative}`);
          let written = 0;
          while (written < bytesRead) { const result = await output.write(buffer, written, bytesRead - written, position + written); if (!result.bytesWritten) throw new Error('Backup write made no progress.'); written += result.bytesWritten; }
          position += bytesRead;
        }
        const after = await input.stat({ bigint: true });
        const afterPath = await fs.lstat(await safePath(source, relative), { bigint: true });
        if (unchanged(before, after) && unchanged(before, afterPath) && BigInt(position) === before.size) {
          total += position; if (total > 128 * 1024 ** 3) throw new Error('Backup exceeds the supported restore size of 128 GiB.');
          await output.close(); output = undefined;
          await fs.rename(temporary, target); complete = true;
        } else throw new UnstableBackupFileError(`Backup source changed during its copy: ${relative}`);
      } catch (error) {
        if (!(error instanceof UnstableBackupFileError) && !['ENOENT', 'EBUSY'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
        retries++;
      } finally { await input?.close(); await output?.close(); if (temporary) await fs.rm(temporary, { force: true }).catch(() => {}); }
      if (!complete && attempt < 2) await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!complete) throw new Error(`Live backup could not capture a stable copy after three attempts: ${relative}. Retry when this file is less active.`);
  }
  const final = (await inventory('', false)).sort();
  if (initial.length !== final.length || initial.some((entry, index) => entry !== final[index])) warnings.push('The file list changed during staging. Newly created files may be absent; this live backup is not an atomic snapshot.');
  if (retries) warnings.push(`${retries} file-copy attempt${retries === 1 ? '' : 's'} changed during staging and were retried successfully.`);
}

export class BackupManager implements BackupService {
  private root: string;
  private runtime?: RuntimeService;
  private busy = new Set<string>();
  constructor(options: { root: string; runtime?: RuntimeService }) { this.root = path.join(options.root, 'backups'); this.runtime = options.runtime; }
  private assertStopped(server: ServerRecord) {
    if (this.runtime?.isRunning(server.id) || ['running', 'starting', 'stopping', 'installing'].includes(server.status)) throw new Error('Stop this server before creating or restoring a backup so all world data is saved consistently.');
  }
  async create(server: ServerRecord, name?: string, reason: BackupRecord['reason'] = 'manual'): Promise<BackupRecord> {
    if (['starting', 'stopping', 'installing'].includes(server.status)) throw new Error('Wait for this server to finish starting, stopping or installing before creating a backup.');
    if (this.busy.has(server.id)) throw new Error('A backup operation is already in progress for this server.');
    this.busy.add(server.id);
    const id = randomUUID(); const createdAt = new Date().toISOString();
    let destination: string | undefined, staging: string | undefined;
    let snapshot: NonNullable<BackupRecord['snapshot']> = { mode: 'offline', warnings: [] };
    try {
      await fs.mkdir(this.root, { recursive: true });
      destination = await safePath(this.root, `${server.id}/${id}.zip`);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      staging = await safePath(this.root, `.capture-${id}`);
      if (this.runtime?.isRunning(server.id)) {
        if (!this.runtime.withLiveSnapshot) throw new Error('The active runtime does not support live backups. No server stop was requested.');
        await this.runtime.withLiveSnapshot(server, async (mode, warnings) => { snapshot = { mode, warnings: [...warnings] }; await captureStableDirectory(server.directory, staging!, snapshot.warnings); });
      } else {
        this.assertStopped(server);
        await captureStableDirectory(server.directory, staging, snapshot.warnings);
        this.assertStopped(server);
      }
      // Saving has already been restored; compression and validation only read immutable staging.
      await zipDirectory(staging, destination);
      // Reopening all ZIP entries proves the compressed snapshot can be restored, not only written.
      const validation = path.join(this.root, `.verify-${id}`);
      try { await extractZip(destination, validation, { maxBytes: 128 * 1024 ** 3, maxEntries: 1_000_000 }); }
      finally { await fs.rm(validation, { recursive: true, force: true }).catch(() => {}); }
      const size = (await fs.stat(destination)).size;
      return { id, serverId: server.id, name: name?.trim() || `${server.name} backup`, createdAt, size, path: destination, reason, snapshot };
    } catch (error) { if (destination) await fs.rm(destination, { force: true }).catch(() => {}); throw error; }
    finally { if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {}); this.busy.delete(server.id); }
  }
  async restore(server: ServerRecord, backup: BackupRecord): Promise<void> {
    this.assertStopped(server); if (backup.serverId !== server.id) throw new Error('This backup belongs to a different server.');
    if (this.busy.has(server.id)) throw new Error('A backup operation is already in progress for this server.');
    this.busy.add(server.id);
    const staging = `${server.directory}.restore-${randomUUID()}`;
    const recovery = `${server.directory}.recovery-${randomUUID()}`;
    let moved = false;
    try {
      await fs.mkdir(this.root, { recursive: true });
      const relative = path.relative(this.root, backup.path).split(path.sep).join('/'); const archive = await safePath(this.root, relative);
      await extractZip(archive, staging, { maxBytes: 128 * 1024 ** 3, maxEntries: 1_000_000 });
      this.assertStopped(server);
      await safePath(server.directory, '');
      await fs.rename(server.directory, recovery); moved = true;
      try { await fs.rename(staging, server.directory); }
      catch (error) { await fs.rename(recovery, server.directory); moved = false; throw error; }
      // Preserve the original directory as a recoverable snapshot. It is never silently deleted.
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      if (!moved) await fs.rm(recovery, { force: true }).catch(() => {});
      this.busy.delete(server.id);
    }
  }
}
