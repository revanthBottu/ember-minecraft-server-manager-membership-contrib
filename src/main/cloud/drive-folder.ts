import { promises as fs, constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { safePath } from '../files/safety';
import type { BackupRecord } from '../../shared/types';

export interface DriveFolderIdentity {
  path: string; realPath: string; dev: string; ino: string;
  marker: string; token: string; recognized: boolean; warning?: string;
}
export interface DriveFolderCandidate { path: string; label: string; recognized: boolean; }
export interface DriveFolderStatus { installed: boolean; running: boolean; clientPath?: string; candidates: DriveFolderCandidate[]; }
export interface DriveFolderCopy { source: string; backupId: string; serverId: string; folder: DriveFolderIdentity; }
export interface DriveFolderCopyResult { path: string; sha256: string; bytes: number; }
/** A local record of an Ember copy. Keep these independently of local ZIP retention. */
export interface DriveFolderReceipt extends DriveFolderCopyResult { backupId: string; serverId: string; createdAt: string; }
export const DRIVE_FOLDER_RETENTION = 5;
export function driveFolderReceipt(backup: BackupRecord): DriveFolderReceipt | undefined {
  if (!backup.driveSync || (backup.reason !== 'cloud' && backup.reason !== 'scheduled')) return undefined;
  return { backupId: backup.id, serverId: backup.serverId, path: backup.driveSync.path,
    sha256: backup.driveSync.sha256, createdAt: backup.createdAt, bytes: backup.size };
}
const execFileAsync = promisify(execFile);
const MAX_BYTES = 128 * 1024 ** 3;
const myDriveNames = new Set(['my drive', 'meine ablage', 'mi unidad', 'mon drive', 'il mio drive', 'meu drive', 'mijn drive', 'mój dysk', 'мoй диск', 'мой диск', 'マイドライブ', '내 드라이브', '我的云端硬盘', '我的雲端硬碟']);
const samePath = (a: string, b: string) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
const within = (parent: string, child: string) => { const relative = path.relative(process.platform === 'win32' ? parent.toLowerCase() : parent, process.platform === 'win32' ? child.toLowerCase() : child); return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); };
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
const cancelled = (signal: AbortSignal) => { if (signal.aborted) throw new Error('Google Drive folder copy was cancelled.'); };
const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const serverKey = (folder: DriveFolderIdentity, serverId: string) => path.join(folder.path, 'Ember Backups', serverId).toLowerCase();

/** Neither a UUID filename nor installation metadata inside a ZIP proves Ember created that copy. */
function managedCopies(folder: DriveFolderIdentity, serverId: string, receipts: DriveFolderReceipt[]) {
  const managed = new Map<string, DriveFolderReceipt>();
  for (const receipt of receipts) {
    if (!receipt || receipt.serverId !== serverId || !validId(receipt.backupId) ||
        !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || receipt.bytes > MAX_BYTES ||
        typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
        typeof receipt.createdAt !== 'string' || !Number.isFinite(Date.parse(receipt.createdAt)) ||
        typeof receipt.path !== 'string' || !path.isAbsolute(receipt.path)) continue;
    const expected = path.join(folder.path, 'Ember Backups', serverId, `${receipt.backupId}.zip`);
    if (!samePath(expected, receipt.path)) continue;
    const key = receipt.backupId.toLowerCase(), previous = managed.get(key);
    if (previous && (previous.sha256 !== receipt.sha256 || previous.bytes !== receipt.bytes)) {
      throw new Error('Conflicting Google Drive backup records. Older copies were preserved.');
    }
    if (!previous) managed.set(key, { ...receipt, path: expected });
  }
  return [...managed.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.backupId.localeCompare(a.backupId));
}

async function powerShell(script: string): Promise<string> {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await execFileAsync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 30000, maxBuffer: 512 * 1024, encoding: 'utf8' });
  return result.stdout.trim();
}

/** Checks every ancestor, not only the final directory; junctions cannot disguise an overlap. */
async function checkedPath(value: string): Promise<string> {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n]/.test(value) || (process.platform === 'win32' && /^\\\\/.test(value))) throw new Error('Choose an absolute local Google Drive folder path. Network paths are unsupported.');
  const resolved = path.resolve(value), root = path.parse(resolved).root;
  return safePath(root, path.relative(root, resolved).split(path.sep).join('/'));
}
async function directory(value: string) {
  const checked = await checkedPath(value), info = await fs.lstat(checked, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The Google Drive folder must be an existing regular directory.');
  return { path: checked, realPath: await fs.realpath(checked), dev: String(info.dev), ino: String(info.ino) };
}

/** Only searches official installation layouts. No account databases or credential files are read. */
export async function findDriveDesktop(programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((value): value is string => !!value)): Promise<string | undefined> {
  const found: { version: string; executable: string }[] = [];
  for (const root of [...new Set(programFiles)]) {
    try {
      const base = await checkedPath(path.join(root, 'Google', 'Drive File Stream'));
      for (const entry of await fs.readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !/^\d+(?:\.\d+){1,4}$/.test(entry.name)) continue;
        const executable = await safePath(base, `${entry.name}/GoogleDriveFS.exe`), info = await fs.lstat(executable).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
        if (!info) continue;
        if (info.isFile() && !info.isSymbolicLink()) found.push({ version: entry.name, executable });
      }
    } catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code || '')) throw error; }
  }
  return found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0]?.executable;
}

async function discover(): Promise<DriveFolderStatus> {
  if (process.platform !== 'win32') return { installed: false, running: false, candidates: [] };
  const clientPath = await findDriveDesktop();
  let running = false; const candidates: DriveFolderCandidate[] = [];
  try {
    const metadata = JSON.parse(await powerShell("$ErrorActionPreference='Stop'; @{running=@(Get-Process -Name GoogleDriveFS -ErrorAction SilentlyContinue).Count -gt 0; volumes=@(Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,FileSystem)} | ConvertTo-Json -Compress")) as { running?: boolean; volumes?: { DeviceID?: string; VolumeName?: string; FileSystem?: string }[] };
    running = metadata.running === true;
    for (const volume of metadata.volumes ?? []) {
      if (!/^[A-Z]:$/i.test(volume.DeviceID || '') || !/Google\s*Drive|DriveFS/i.test(`${volume.VolumeName || ''} ${volume.FileSystem || ''}`)) continue;
      const mount = `${volume.DeviceID}\\`;
      for (const entry of await fs.readdir(mount, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !myDriveNames.has(entry.name.toLowerCase())) continue;
        try { const candidate = await directory(path.join(mount, entry.name)); candidates.push({ path: candidate.path, label: `${volume.VolumeName || 'Google Drive'} — ${entry.name}`, recognized: true }); } catch { /* Unavailable mounts are not selectable candidates. */ }
      }
    }
  } catch { /* A selected mirrored folder still works when Windows volume discovery is unavailable. */ }
  return { installed: !!clientPath, running, ...(clientPath ? { clientPath } : {}), candidates };
}

async function noOverwriteMove(source: string, destination: string) {
  if (process.platform === 'win32') {
    // Node rename replaces an existing destination. File.Move's two-argument overload never does.
    // EncodedCommand carries a fixed program with literal-quoted paths, never a provider script.
    await powerShell(`$ErrorActionPreference='Stop'; [System.IO.File]::Move(${quoted(source)},${quoted(destination)})`);
  } else { await fs.link(source, destination); await fs.unlink(source); }
}

export class DriveFolderClient {
  private controller = new AbortController();
  private closing = false;
  private active = new Set<string>();
  // Reopening the five newest streamed files on every backup can force large downloads.
  // Reuse a successful read only for unchanged survivor files, never for a deletion.
  private verified = new Map<string, { info: BigIntStats; sha256: string }>();
  constructor(private options: { protectedRoots: () => string[] }) {}
  status(): Promise<DriveFolderStatus> { return discover(); }
  private async rejectOverlap(selected: { path: string; realPath: string }) {
    for (const protectedRoot of this.options.protectedRoots()) {
      const resolved = path.resolve(protectedRoot), canonical = await fs.realpath(resolved).catch(() => resolved);
      for (const candidate of [selected.path, selected.realPath]) for (const protectedPath of [resolved, canonical]) {
        if (within(candidate, protectedPath) || within(protectedPath, candidate)) throw new Error('The Google Drive destination cannot contain, or be inside, Ember data or a managed server directory.');
      }
    }
  }
  async configure(selectedPath: string): Promise<DriveFolderIdentity> {
    if (this.closing) throw new Error('Application is shutting down.');
    const selected = await directory(selectedPath); await this.rejectOverlap(selected);
    const detected = await this.status();
    const current = await directory(selected.path);
    if (!samePath(current.realPath, selected.realPath) || current.dev !== selected.dev || current.ino !== selected.ino) throw new Error('The selected Google Drive folder changed while configuring it. Choose the intended folder again.');
    const recognized = detected.candidates.some(candidate => candidate.recognized && within(candidate.path, selected.path));
    const container = await safePath(selected.path, 'Ember Backups');
    try { await fs.mkdir(container); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await safePath(selected.path, 'Ember Backups');
    if (!(await fs.lstat(container)).isDirectory()) throw new Error('Ember Backups is not a directory.');
    const marker = `Ember Backups/.ember-folder-${randomUUID()}.json`, token = randomBytes(32).toString('hex');
    const record: DriveFolderIdentity = { ...selected, marker, token, recognized, ...(!recognized ? { warning: 'This folder is not recognized as a mounted Google Drive. Confirm in Drive for desktop that this selected mirrored folder is actively syncing. Ember only verifies the local copy.' } : {}) };
    const file = await safePath(selected.path, marker), handle = await fs.open(file, 'wx');
    try { await handle.writeFile(JSON.stringify({ version: 1, token })); await handle.sync(); } finally { await handle.close(); }
    await this.validate(record);
    return record;
  }
  async validate(folder: DriveFolderIdentity): Promise<void> {
    if (!folder || typeof folder.token !== 'string' || !/^[a-f0-9]{64}$/.test(folder.token) || !/^Ember Backups\/\.ember-folder-[a-f0-9-]{36}\.json$/.test(folder.marker || '')) throw new Error('Google Drive folder configuration is invalid. Choose the folder again.');
    let current;
    try { current = await directory(folder.path); } catch (error) { throw new Error(`The selected Google Drive folder is unavailable or unsafe. Start Drive for desktop or choose the folder again. ${(error as Error).message}`); }
    await this.rejectOverlap(current);
    if (!samePath(current.realPath, folder.realPath) || current.dev !== folder.dev || current.ino !== folder.ino) throw new Error('The Google Drive destination identity changed. Choose the intended folder again before copying backups.');
    const marker = await safePath(current.path, folder.marker);
    let record: unknown;
    try {
      const before = await fs.lstat(marker, { bigint: true }); if (!before.isFile() || before.isSymbolicLink() || before.size > 4096n) throw new Error('Invalid folder marker.');
      const handle = await fs.open(marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('Folder marker changed.');
        const buffer = Buffer.alloc(4097), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096 || BigInt(bytesRead) !== before.size || !sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await fs.lstat(await safePath(current.path, folder.marker), { bigint: true }))) throw new Error('Folder marker changed.');
        record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      } finally { await handle.close(); }
    } catch { throw new Error('The Google Drive destination marker is missing or changed. The account or mount may have switched; choose the intended folder again.'); }
    if (!record || typeof record !== 'object' || (record as { version?: number }).version !== 1 || (record as { token?: string }).token !== folder.token) throw new Error('The Google Drive destination marker changed. Choose the intended folder again.');
  }
  async launch(): Promise<void> {
    if (this.closing) throw new Error('Application is shutting down.');
    const executable = await findDriveDesktop();
    if (!executable) throw new Error('Google Drive for desktop is not installed in its official Windows installation location.');
    const signature = JSON.parse(await powerShell(`$s=Get-AuthenticodeSignature -LiteralPath ${quoted(executable)}; @{status=[string]$s.Status;subject=[string]$s.SignerCertificate.Subject} | ConvertTo-Json -Compress`)) as { status?: string; subject?: string };
    if (signature.status !== 'Valid' || !/(?:^|,\s*)(?:O|CN)=Google (?:LLC|Inc\.)(?:,|$)/i.test(signature.subject || '')) throw new Error('The installed Google Drive executable does not have a valid Google signature. Reinstall Drive for desktop from Google.');
    // Called by the user's Open Google Drive action. No arbitrary executable path is accepted.
    const child = spawn(executable, [], { windowsHide: true, shell: false, detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); child.unref();
  }
  shutdown(): void { this.closing = true; this.controller.abort(); }
  async copy(input: DriveFolderCopy, progress?: (bytes: number, total: number) => void, externalSignal?: AbortSignal): Promise<DriveFolderCopyResult> {
    const signal = externalSignal ? AbortSignal.any([externalSignal, this.controller.signal]) : this.controller.signal;
    cancelled(signal); if (this.closing) throw new Error('Application is shutting down.');
    if (!validId(input.serverId) || !validId(input.backupId)) throw new Error('Invalid backup identity.');
    const key = serverKey(input.folder, input.serverId);
    if (this.active.has(key)) throw new Error('A Google Drive backup operation is already in progress for this server.');
    this.active.add(key);
    let temporary: string | undefined, owned: BigIntStats | undefined;
    let source: Awaited<ReturnType<typeof fs.open>> | undefined, output: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      await this.validate(input.folder); cancelled(signal);
      const sourcePath = await checkedPath(input.source);
      if (within(input.folder.path, sourcePath) || within(input.folder.realPath, await fs.realpath(sourcePath))) throw new Error('The source backup must be outside the Google Drive destination.');
      if (!/\.zip$/i.test(sourcePath)) throw new Error('Only immutable backup ZIP files can be handed to Google Drive.');
      const beforePath = await fs.lstat(sourcePath, { bigint: true });
      if (!beforePath.isFile() || beforePath.isSymbolicLink() || beforePath.size < 1n || beforePath.size > BigInt(MAX_BYTES)) throw new Error('The backup ZIP is missing, unsafe, empty or exceeds the 128 GiB copy limit.');
      source = await fs.open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const before = await source.stat({ bigint: true }); if (!sameFile(beforePath, before)) throw new Error('The source backup changed before copying.');
      const relativeDirectory = `Ember Backups/${input.serverId}`, targetDirectory = await safePath(input.folder.path, relativeDirectory);
      try { await fs.mkdir(targetDirectory); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      await this.validate(input.folder); await safePath(input.folder.path, relativeDirectory);
      const relativeTarget = `${relativeDirectory}/${input.backupId}.zip`, destination = await safePath(input.folder.path, relativeTarget);
      temporary = await safePath(input.folder.path, `${relativeDirectory}/.${input.backupId}.${randomUUID()}.partial`);
      output = await fs.open(temporary, 'wx'); owned = await output.stat({ bigint: true });
      const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024); let bytes = 0;
      // The open handles cannot follow a remounted path. Limit expensive DriveFS
      // marker reads during streaming, then recheck unconditionally before commit.
      let nextIdentityCheck = 0;
      progress?.(0, Number(before.size));
      while (true) {
        cancelled(signal);
        if (performance.now() >= nextIdentityCheck) {
          await this.validate(input.folder); await safePath(input.folder.path, relativeDirectory);
          cancelled(signal);
          nextIdentityCheck = performance.now() + 1_000;
        }
        const { bytesRead } = await source.read(buffer, 0, buffer.length, bytes); if (!bytesRead) break;
        if (bytes + bytesRead > Number(before.size) || bytes + bytesRead > MAX_BYTES) throw new Error('The source backup grew during copying.');
        let written = 0;
        while (written < bytesRead) { cancelled(signal); const result = await output.write(buffer, written, bytesRead - written, bytes + written); if (!result.bytesWritten) throw new Error('Google Drive folder write made no progress.'); written += result.bytesWritten; }
        hash.update(buffer.subarray(0, bytesRead)); bytes += bytesRead; progress?.(bytes, Number(before.size));
      }
      if (BigInt(bytes) !== before.size || !sameFile(before, await source.stat({ bigint: true })) || !sameFile(before, await fs.lstat(await checkedPath(sourcePath), { bigint: true }))) throw new Error('The source backup changed during copying.');
      const sha256 = hash.digest('hex'); await output.sync(); await output.close(); output = undefined;
      await this.validate(input.folder); cancelled(signal);
      if (await this.digest(temporary, bytes, signal) !== sha256) throw new Error('Google Drive folder temporary-file checksum verification failed.');
      const existing = async () => {
        try { await fs.lstat(await safePath(input.folder.path, relativeTarget)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
        if (await this.digest(await safePath(input.folder.path, relativeTarget), bytes, signal) !== sha256) throw new Error('A different backup already exists at this Google Drive destination. It was not overwritten.');
        return true;
      };
      if (!await existing()) {
        await this.validate(input.folder); await safePath(input.folder.path, relativeTarget); cancelled(signal);
        try { await noOverwriteMove(temporary, destination); }
        catch (error) { if (!await existing()) throw error; }
      }
      await this.validate(input.folder); cancelled(signal);
      if (await this.digest(await safePath(input.folder.path, relativeTarget), bytes, signal) !== sha256) throw new Error('Google Drive folder final-file checksum verification failed. The local source backup is retained.');
      await this.validate(input.folder); cancelled(signal);
      return { path: destination, sha256, bytes };
    } finally {
      await Promise.allSettled([source?.close(), output?.close()]);
      if (temporary && owned) {
        // A disconnected/replaced mount must never make cleanup delete another file.
        const current = await fs.lstat(temporary, { bigint: true }).catch(() => undefined);
        if (current && current.dev === owned.dev && current.ino === owned.ino && current.isFile() && !current.isSymbolicLink()) await fs.rm(temporary, { force: true }).catch(() => {});
      }
      this.active.delete(key);
    }
  }
  /**
   * Run only after a successful handoff. Returns IDs whose managed copies were
   * removed or already missing. Unrecorded, modified and foreign files are never
   * counted or removed. The caller retains receipts on interruption for retry.
   */
  async prune(folder: DriveFolderIdentity, serverId: string, receipts: DriveFolderReceipt[], externalSignal?: AbortSignal, latestBackupId?: string): Promise<string[]> {
    if (!validId(serverId)) throw new Error('Invalid backup identity.');
    const signal = externalSignal ? AbortSignal.any([externalSignal, this.controller.signal]) : this.controller.signal;
    cancelled(signal);
    const key = serverKey(folder, serverId);
    if (this.active.has(key)) throw new Error('A Google Drive backup operation is already in progress for this server.');
    this.active.add(key);
    try {
      const candidates = managedCopies(folder, serverId, receipts);
      if (latestBackupId !== undefined) {
        // A corrected system clock must not immediately expire the newly verified handoff.
        const latest = candidates.findIndex(receipt => receipt.backupId === latestBackupId);
        if (latest < 0) throw new Error('The latest Google Drive backup could not be identified. Older copies were preserved.');
        candidates.unshift(...candidates.splice(latest, 1));
      }
      await this.validate(folder); cancelled(signal);
      const serverPath = await safePath(folder.path, `Ember Backups/${serverId}`);
      const initial = await directory(serverPath);
      const revalidate = async () => {
        cancelled(signal); await this.validate(folder);
        const current = await directory(serverPath);
        if (initial.dev !== current.dev || initial.ino !== current.ino || !samePath(initial.realPath, current.realPath)) {
          throw new Error('The Google Drive server backup folder changed during cleanup.');
        }
        cancelled(signal);
      };
      const removed: string[] = [];
      const present: { receipt: DriveFolderReceipt; info: BigIntStats }[] = [];
      for (const receipt of candidates) {
        cancelled(signal);
        const file = await checkedPath(receipt.path);
        const info = await fs.lstat(file, { bigint: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        });
        if (!info) { removed.push(receipt.backupId); continue; }
        if (info.isFile() && !info.isSymbolicLink() && info.nlink <= 1n && info.size === BigInt(receipt.bytes)) present.push({ receipt, info });
      }
      if (latestBackupId !== undefined && present[0]?.receipt.backupId !== latestBackupId) {
        throw new Error('The latest Google Drive backup is missing or changed. Older copies were preserved.');
      }
      if (present.length > DRIVE_FOLDER_RETENTION) {
        const survivors: typeof present = [];
        for (const candidate of present) {
          const { receipt, info } = candidate;
          const expiring = survivors.length === DRIVE_FOLDER_RETENTION;
          const cached = this.verified.get(receipt.path);
          const sha256 = !expiring && cached && sameFile(info, cached.info)
            ? cached.sha256 : await this.digest(receipt.path, receipt.bytes, signal);
          if (sha256 !== receipt.sha256) {
            if (receipt.backupId === latestBackupId) throw new Error('The latest Google Drive backup changed. Older copies were preserved.');
            continue;
          }
          if (!expiring) { survivors.push(candidate); continue; }
          // Before unlinking a single file, prove all five newer copies still exist
          // in the originally selected folder and no candidate changed mid-check.
          await revalidate();
          for (const survivor of survivors) {
            if (!sameFile(survivor.info, await fs.lstat(await checkedPath(survivor.receipt.path), { bigint: true }))) {
              throw new Error('A newer Google Drive backup changed. Older copies were preserved.');
            }
          }
          await revalidate();
          const file = await checkedPath(receipt.path);
          const final = await fs.lstat(file, { bigint: true });
          if (!final.isFile() || final.isSymbolicLink() || final.nlink > 1n || !sameFile(info, final)) {
            throw new Error('The Google Drive backup changed during cleanup.');
          }
          cancelled(signal);
          await fs.unlink(file);
          this.verified.delete(file);
          removed.push(receipt.backupId);
        }
      }
      await revalidate();
      return removed;
    } finally { this.active.delete(key); }
  }
  private async digest(file: string, expected: number, signal: AbortSignal): Promise<string> {
    cancelled(signal); const checked = await checkedPath(file), before = await fs.lstat(checked, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size !== BigInt(expected)) throw new Error('An existing Google Drive backup has a different size or is unsafe. It was not overwritten.');
    const handle = await fs.open(checked, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameFile(before, await handle.stat({ bigint: true }))) throw new Error('Google Drive backup changed during verification.');
      const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024); let bytes = 0;
      while (true) { cancelled(signal); const { bytesRead } = await handle.read(buffer, 0, buffer.length, bytes); if (!bytesRead) break; bytes += bytesRead; if (bytes > expected) throw new Error('Google Drive backup changed during verification.'); hash.update(buffer.subarray(0, bytesRead)); }
      if (bytes !== expected || !sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await fs.lstat(await checkedPath(file), { bigint: true }))) throw new Error('Google Drive backup changed during verification.');
      const sha256 = hash.digest('hex');
      if (file.endsWith('.zip')) {
        this.verified.set(file, { info: before, sha256 });
        if (this.verified.size > 256) this.verified.delete(this.verified.keys().next().value!);
      }
      return sha256;
    } finally { await handle.close(); }
  }
}
