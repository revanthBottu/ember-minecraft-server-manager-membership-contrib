import { promises as fs, constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BackupRecord, ServerRecord } from '../../shared/types';
import type { BackupService, RuntimeService } from '../contracts';
import { extractZip, safePath, verifyBackupZip, zipDirectory } from '../files/safety';
import { renameWithRetry } from '../atomic-rename';
import { SNAPSHOT_RECOVERY_FILE } from './process';

const excluded = (relative: string) => relative === 'session.lock' || relative.endsWith('/session.lock') || relative === 'logs' || relative.startsWith('logs/') || relative === '.ember/logs' || relative.startsWith('.ember/logs/') || relative === '.ember-transactions' || relative.startsWith('.ember-transactions/') || relative === SNAPSHOT_RECOVERY_FILE;
const unchanged = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
class UnstableBackupFileError extends Error {}

// A scanner or the game may briefly hold a file, or replace one via rename.
async function retryBusy<T>(operation: () => Promise<T>, relative: string, onRetry?: () => void): Promise<T> {
  // Older servers can acknowledge save-all while queued chunks are still
  // reaching their region files. Only a changing region gets this longer wait.
  const region = /(?:^|\/)r\.-?\d+\.-?\d+\.mc[ar]$/i.test(relative);
  for (let attempt = 1; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? '';
      if (!(error instanceof UnstableBackupFileError) && !['ENOENT', 'EBUSY', 'EACCES', 'EPERM', 'EMFILE', 'ENFILE'].includes(code)) throw error;
      const settling = region && (error instanceof UnstableBackupFileError || code==='EBUSY');
      if (attempt >= (settling ? 7 : 3)) throw new Error(`Backup could not capture a stable copy after ${attempt === 3 ? 'three' : attempt} attempts: ${relative}. Check file permissions or try again when the file is less active.`, { cause: error });
      onRetry?.();
      await delay(settling ? 100 * 2 ** (attempt - 1) : attempt * 75);
    }
  }
}

/** A bounded per-file stability check, not an atomic cross-file filesystem snapshot. */
export async function captureStableDirectory(source: string, destination: string, warnings: string[] = []): Promise<void> {
  const relativeDestination = path.relative(path.resolve(source), path.resolve(destination));
  if (!relativeDestination.startsWith(`..${path.sep}`) && relativeDestination !== '..' && !path.isAbsolute(relativeDestination)) throw new Error('Snapshot staging must be outside the server directory.');
  await safePath(source, ''); await fs.mkdir(destination, { recursive: false });
  const buffer = Buffer.allocUnsafe(1024 * 1024); let total = 0, retries = 0;
  const retried = () => { retries++; };
  const copy = async (relative: string) => {
    let input: Awaited<ReturnType<typeof fs.open>> | undefined, output: Awaited<ReturnType<typeof fs.open>> | undefined;
    let incomplete: string | undefined;
    try {
      const inputPath = await safePath(source, relative);
      const beforePath = await fs.lstat(inputPath, { bigint: true });
      if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw new Error(`Backup source is no longer a regular file: ${relative}`);
      if (beforePath.size > BigInt(2 * 1024 ** 3)) throw new Error(`Backup file exceeds the supported restore limit of 2 GiB: ${relative}`);
      const target = await safePath(destination, relative);
      input = await fs.open(inputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const before = await input.stat({ bigint: true });
      if (!before.isFile()) throw new Error(`Backup source is no longer a regular file: ${relative}`);
      if (!unchanged(beforePath, before)) throw new UnstableBackupFileError(`Backup source changed while opening: ${relative}`);
      // The entire staging tree is private. Create exclusively and remove
      // only files opened by this attempt, including on a partial write.
      output = await fs.open(target, 'wx');
      incomplete = target;
      let position = 0;
      while (true) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        if (position + bytesRead > 2 * 1024 ** 3) throw new Error(`Backup file grew beyond its supported restore limit: ${relative}`);
        if (BigInt(position + bytesRead) > before.size) throw new UnstableBackupFileError();
        let written = 0;
        while (written < bytesRead) { const result = await output.write(buffer, written, bytesRead - written, position + written); if (!result.bytesWritten) throw new Error('Backup write made no progress.'); written += result.bytesWritten; }
        position += bytesRead;
      }
      const after = await input.stat({ bigint: true });
      const afterPath = await fs.lstat(await safePath(source, relative), { bigint: true });
      if (unchanged(before, after) && unchanged(before, afterPath) && BigInt(position) === before.size) {
        if (total + position > 128 * 1024 ** 3) throw new Error('Backup exceeds the supported restore size of 128 GiB.');
        await output.close(); output = undefined;
        await input.close(); input = undefined;
        total += position; incomplete = undefined;
      } else throw new UnstableBackupFileError(`Backup source changed during its copy: ${relative}`);
    } finally {
      if (input || output) await Promise.allSettled([input?.close(), output?.close()]);
      if (incomplete) await retryBusy(() => fs.rm(incomplete!, { force: true }), relative);
    }
  };
  // Compare the path lists without retaining multiple copies of the entire
  // tree or spreading a large region folder into a single function call.
  const inventory = async (stage: boolean) => {
    const digest = createHash('sha256');
    let count = 0;
    const walk = async (relative: string): Promise<void> => {
      const entries = await retryBusy(async () => fs.readdir(await safePath(source, relative), { withFileTypes: true }), relative || 'server directory', retried);
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (excluded(child)) continue;
        if (++count > 1_000_000) throw new Error('Backup contains too many files.');
        if (entry.isSymbolicLink()) throw new Error(`Cannot back up a symbolic link: ${child}`);
        if (!entry.isDirectory() && !entry.isFile()) throw new Error(`Unsupported filesystem object: ${child}`);
        digest.update(entry.isDirectory() ? 'D' : 'F').update(child).update('\0');
        if (entry.isDirectory()) {
          if (stage) await retryBusy(async () => fs.mkdir(await safePath(destination, child)), child, retried);
          await walk(child);
        } else if (stage) await retryBusy(() => copy(child), child, retried);
      }
    };
    await walk('');
    return digest.digest('hex');
  };
  if (await inventory(true) !== await inventory(false)) warnings.push('The file list changed during staging. Newly created files may be absent. This live backup is not an atomic snapshot.');
  if (retries) warnings.push(`${retries} file operation${retries === 1 ? ' was' : 's were'} retried successfully during staging.`);
}

// Only a complete, verified archive gets a public name. A hard link performs
// atomic no-replace publication without copying the data a second time.
async function publishArchive(pending: string, folder: string, id: string, verified: BigIntStats): Promise<string> {
  const destination = await safePath(folder, `${id}.zip`);
  if (!unchanged(verified, await fs.lstat(pending, { bigint: true })))
    throw new Error('The backup archive changed during verification. Please retry.');
  try {
    await fs.link(pending, destination);
    return destination;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? '';
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL', 'EPERM'].includes(code)) throw error;
  }
  // FAT and some network volumes lack hard links. An exclusively created
  // folder keeps a same-volume rename from replacing an existing backup.
  const reserved = await safePath(folder, id);
  await fs.mkdir(reserved);
  try {
    const filename = await safePath(reserved, `${id}.zip`);
    await renameWithRetry(pending, filename);
    return filename;
  } catch (error) {
    await fs.rmdir(reserved).catch(() => {});
    throw error;
  }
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
    let work: string | undefined;
    let snapshot: NonNullable<BackupRecord['snapshot']> = { mode: 'offline', warnings: [] };
    try {
      await fs.mkdir(this.root, { recursive: true });
      if (!server.id || server.id.includes('/')) throw new Error('Invalid backup server identifier.');
      const folder = await safePath(this.root, server.id);
      await fs.mkdir(folder, { recursive: true });
      work = await fs.mkdtemp(await safePath(this.root, `.capture-${id}-`));
      const staging = await safePath(work, 'files');
      const pending = await safePath(work, 'archive.part');
      if (this.runtime?.isRunning(server.id)) {
        if (!this.runtime.withLiveSnapshot) throw new Error('The active runtime does not support live backups. No server stop was requested.');
        await this.runtime.withLiveSnapshot(server, async (mode, warnings) => { snapshot = { mode, warnings: [...warnings] }; await captureStableDirectory(server.directory, staging, snapshot.warnings); });
      } else {
        this.assertStopped(server);
        await captureStableDirectory(server.directory, staging, snapshot.warnings);
        this.assertStopped(server);
      }
      // Saving has resumed. Compression and verification read immutable
      // staging and never require another full extraction on disk.
      await zipDirectory(staging, pending);
      const archive = await retryBusy(() => fs.open(pending, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)), 'backup archive');
      let verified: BigIntStats;
      try {
        await archive.sync();
        verified = await archive.stat({ bigint: true });
      } finally { await archive.close(); }
      await retryBusy(() => verifyBackupZip(pending), 'backup archive');
      const destination = await retryBusy(() => publishArchive(pending, folder, id, verified), 'backup archive');
      const size = Number(verified.size);
      return { id, serverId: server.id, name: name?.trim() || `${server.name} backup`, createdAt, size, path: destination, reason, snapshot };
    } catch (error) {
      if (['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? ''))
        throw new Error('Not enough disk space to finish the backup. Free space on the drive that stores Ember backups and try again.', { cause: error });
      throw error;
    } finally {
      if (work) await fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      this.busy.delete(server.id);
    }
  }
  async restore(server: ServerRecord, backup: BackupRecord): Promise<void> {
    this.assertStopped(server); if (backup.serverId !== server.id) throw new Error('This backup belongs to a different server.');
    if (this.busy.has(server.id)) throw new Error('A backup operation is already in progress for this server.');
    this.busy.add(server.id);
    const staging = `${server.directory}.restore-${randomUUID()}`;
    const recovery = `${server.directory}.recovery-${randomUUID()}`;
    let staged = false;
    try {
      await fs.mkdir(this.root, { recursive: true });
      const relative = path.relative(this.root, backup.path).split(path.sep).join('/'); const archive = await safePath(this.root, relative);
      await fs.mkdir(staging);
      staged = true;
      await extractZip(archive, staging, { maxBytes: 128 * 1024 ** 3, maxEntries: 1_000_000 });
      this.assertStopped(server);
      await safePath(server.directory, '');
      await renameWithRetry(server.directory, recovery);
      try { await renameWithRetry(staging, server.directory); staged = false; }
      catch (error) { await renameWithRetry(recovery, server.directory); throw error; }
      // Preserve the original directory as a recoverable snapshot. It is never silently deleted.
    } finally {
      if (staged) await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      this.busy.delete(server.id);
    }
  }
}
