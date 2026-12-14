import path from 'node:path';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { finished, pipeline } from 'node:stream/promises';
import { Transform, Readable, Writable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import yazl from 'yazl';

const forbidden = /[\x00-\x1f<>:"|?*]/;
const reserved = /^(con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

/** Validate portable paths, including Windows device names and alternate data streams. */
export function validateRelative(relative: string): string[] {
  if (typeof relative !== 'string' || relative.includes('\\') || path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative)) throw new Error('An absolute or backslash path is not allowed.');
  const segments = relative.split('/').filter(Boolean);
  for (const segment of segments) {
    if (segment === '..' || segment === '.' || forbidden.test(segment) || reserved.test(segment) || /[ .]$/.test(segment)) throw new Error(`Unsafe path component: ${segment}`);
  }
  return segments;
}

export async function safePath(root: string, relative: string): Promise<string> {
  const segments = validateRelative(relative);
  const resolvedRoot = path.resolve(root);
  const rootInfo = await fsp.lstat(resolvedRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error('Managed directory is not a regular directory.');
  const canonicalRoot = await fsp.realpath(resolvedRoot);
  let current = resolvedRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const info = await fsp.lstat(current);
      if (info.isSymbolicLink()) throw new Error('Symbolic links and junctions are not allowed in managed paths.');
      const real = await fsp.realpath(current);
      const rel = path.relative(canonicalRoot, real);
      if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) throw new Error('Path escapes the managed directory.');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const relativeResult = path.relative(resolvedRoot, current);
  if (relativeResult.startsWith(`..${path.sep}`) || path.isAbsolute(relativeResult)) throw new Error('Path escapes the managed directory.');
  return current;
}

export interface ExtractOptions {
  stripPrefix?: string;
  maxBytes?: number;
  maxEntries?: number;
  /** Only for provider packs. Leave strict archive syntax in place for restores and executables. */
  modpack?: boolean;
}
export async function extractZip(archive: string, destination: string, options: ExtractOptions = {}): Promise<void> {
  await fsp.mkdir(destination, { recursive: true });
  await safePath(destination, '');
  await readZip(archive, destination, options);
}

/** Exercise the restore reader and every entry's CRC without writing another copy of the server. */
export async function verifyBackupZip(file: string): Promise<void> {
  const info = await fsp.lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('The backup archive must be a regular file.');
  await readZip(file, undefined, { maxBytes: 128 * 1024 ** 3, maxEntries: 1_000_000 });
}

async function readZip(archive: string, destination: string | undefined, options: ExtractOptions): Promise<void> {
  const maxBytes = options.maxBytes ?? 8 * 1024 ** 3;
  const maxEntries = options.maxEntries ?? 100_000;
  const prefix = options.stripPrefix ? `${validateRelative(options.stripPrefix).join('/')}/` : '';
  // In modpack mode yauzl maps Windows separators to '/' before its traversal
  // checks. Validate every resulting component again, including skipped entries.
  const modpack = options.modpack === true;
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(archive, { lazyEntries: true, validateEntrySizes: true, strictFileNames: !modpack }, (error, file) => error || !file ? reject(error ?? new Error('Cannot open ZIP.')) : resolve(file)));
  let count = 0, declared = 0, actual = 0;
  const names = new Map<string, { name: string; digest?: string }>();
  const fileNames = new Set<string>();
  const parents = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const fail = (error: unknown) => { if (finished) return; finished = true; zip.close(); reject(error); };
    zip.on('error', fail);
    // Wait for yauzl to release the file before publishing or moving it on Windows.
    zip.once('close', () => { if (!finished) { finished = true; resolve(); } });
    zip.on('entry', (entry: yauzl.Entry) => {
      void (async () => {
        const normalized = validateRelative(entry.fileName).join('/').toLowerCase();
        const directory = entry.fileName.endsWith('/');
        if (!normalized || (directory && (entry.uncompressedSize !== 0 || entry.crc32 !== 0))) throw new Error('Invalid ZIP directory entry.');
        const mode = entry.externalFileAttributes >>> 16;
        if ((mode & 0o170000) === 0o120000) throw new Error('ZIP symbolic links are not permitted.');
        if (entry.generalPurposeBitFlag & 1) throw new Error('Encrypted ZIP entries are unsupported.');
        if (++count > maxEntries) throw new Error('Archive contains too many files.');
        declared += entry.uncompressedSize;
        if (declared > maxBytes || entry.uncompressedSize > 2 * 1024 ** 3) throw new Error('Archive exceeds extraction size limits.');
        if (!modpack) {
          // A file cannot also be an implicit directory, in either entry order.
          if (!directory && parents.has(normalized)) throw new Error('Archive contains conflicting file and directory paths.');
          for (let end = normalized.lastIndexOf('/'); end > 0; end = normalized.lastIndexOf('/', end - 1)) {
            const parent = normalized.slice(0, end);
            if (parents.has(parent)) break;
            const existing = names.get(parent);
            if (existing && !existing.name.endsWith('/')) throw new Error('Archive contains conflicting file and directory paths.');
            parents.add(parent);
          }
        }
        const previous = names.get(normalized);
        if (previous) {
          if (modpack && directory && previous.name === entry.fileName) { zip.readEntry(); return; }
          // Some Windows packs export the same asset under two capitalizations.
          // Only accept distinct case spellings of an already extracted file.
          if (!modpack || !previous.digest || directory || fileNames.has(entry.fileName)
            || previous.name.toLowerCase() !== entry.fileName.toLowerCase() || !entry.fileName.startsWith(prefix)) {
            throw new Error('Archive contains conflicting duplicate paths.');
          }
        } else names.set(normalized, { name: entry.fileName });
        if (modpack && !directory) fileNames.add(entry.fileName);
        if (prefix && !entry.fileName.startsWith(prefix)) { zip.readEntry(); return; }
        const relative = prefix ? entry.fileName.slice(prefix.length) : entry.fileName;
        if (!relative) { zip.readEntry(); return; }
        const target = destination === undefined ? undefined : await safePath(destination, relative);
        if (directory) {
          if (target) await fsp.mkdir(target, { recursive: true });
          zip.readEntry(); return;
        }
        if (target && destination && !previous) {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await safePath(destination, relative);
        }
        const source = await new Promise<fs.ReadStream>((res, rej) => zip.openReadStream(entry, (error, stream) => error || !stream ? rej(error ?? new Error('ZIP entry missing.')) : res(stream as fs.ReadStream)));
        let entryBytes = 0, crc = 0;
        const hash = modpack ? createHash('sha256') : undefined;
        const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
          entryBytes += chunk.length; actual += chunk.length;
          if (entryBytes > entry.uncompressedSize || actual > maxBytes) return callback(new Error('Archive data exceeds declared extraction limits.'));
          crc = crc32(chunk, crc);
          hash?.update(chunk);
          callback(null, chunk);
        } });
        const temporary = target && !previous ? `${target}.ember-${randomUUID()}.tmp` : undefined;
        try {
          // Always decompress and verify aliases, including CRC and both byte
          // budgets. Never overwrite the first file or create a second spelling.
          const output = temporary ? fs.createWriteStream(temporary, { flags: 'wx' }) : new Writable({ write(_chunk, _encoding, callback) { callback(); } });
          await pipeline(source, limiter, output);
          if (entryBytes !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('Archive entry CRC integrity check failed.');
          const digest = hash?.digest('hex');
          if (previous) {
            if (previous.digest !== digest) throw new Error('Archive contains conflicting duplicate paths.');
          } else if (temporary && target) {
            await fsp.rename(temporary, target);
            if (digest) names.get(normalized)!.digest = digest;
          }
        } finally { if (temporary) await fsp.rm(temporary, { force: true }).catch(() => {}); }
        zip.readEntry();
      })().catch(fail);
    });
    if (zip.entryCount > maxEntries) fail(new Error('Archive contains too many files.'));
    else zip.readEntry();
  });
}

export async function directorySize(root: string): Promise<number> {
  const info = await fsp.lstat(root);
  if (info.isSymbolicLink()) throw new Error('Cannot measure a symbolic link.');
  if (info.isFile()) return info.size;
  let total = 0;
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    total += await directorySize(path.join(root, entry.name));
  }
  return total;
}

export async function zipDirectory(root: string, destination: string, exclude: (relative: string) => boolean = () => false): Promise<void> {
  const relativeDestination = path.relative(path.resolve(root), path.resolve(destination));
  if (!relativeDestination.startsWith(`..${path.sep}`) && relativeDestination !== '..' && !path.isAbsolute(relativeDestination)) throw new Error('Archive destination must be outside its source directory.');
  await safePath(root, '');
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await safePath(path.dirname(destination), path.basename(destination));
  const zip = new yazl.ZipFile();
  const stream = zip.outputStream as Readable;
  const output = fs.createWriteStream(destination, { flags: 'wx' });
  let created = false, failure: Error | undefined, input: fs.ReadStream | undefined;
  output.once('open', () => { created = true; });
  // yazl reports errors on the ZipFile itself, separately from its output.
  // A failed destination must also release a backpressured source file.
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    input?.destroy(error);
    stream.destroy(error);
  };
  zip.on('error', fail);
  const complete = pipeline(stream, output);
  complete.catch(fail);
  const walk = async (relative: string) => {
    for (const entry of await fsp.readdir(await safePath(root, relative), { withFileTypes: true })) {
      if (failure) throw failure;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (exclude(child)) continue;
      if (entry.isSymbolicLink()) throw new Error(`Cannot back up a symbolic link: ${child}`);
      const absolute = await safePath(root, child);
      if (entry.isDirectory()) { zip.addEmptyDirectory(child); await walk(child); }
      else if (entry.isFile()) {
        // Keep ownership of one input at a time. addFile() opens files later,
        // beyond the lifetime of the walk and out of reach on write failure.
        const handle = await fsp.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
          const info = await handle.stat();
          if (!info.isFile()) throw new Error(`Backup source is no longer a regular file: ${child}`);
          if (failure) throw failure;
          input = handle.createReadStream();
          zip.addReadStream(input, child, { size: info.size, mtime: info.mtime, mode: info.mode });
          await finished(input, { cleanup: true });
        } finally {
          input?.destroy();
          input = undefined;
          await handle.close();
        }
      } else throw new Error(`Unsupported filesystem object: ${child}`);
    }
  };
  try {
    await walk('');
    if (failure) throw failure;
    zip.end();
    await complete;
  } catch (error) {
    fail(error as Error);
    await complete.catch(() => {});
    if (created) await fsp.rm(destination, { force: true }).catch(() => {});
    throw failure;
  }
}
