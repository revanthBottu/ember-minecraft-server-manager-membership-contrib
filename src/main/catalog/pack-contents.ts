import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import type { CatalogFile, Provider } from '../../shared/types';
import { validateRelative } from '../files/safety';
import { parseCurseForgeManifest, parseMrpack } from '../install/manifests';
import { boundedBytes, requestJson, USER_AGENT } from './http';

const archiveLimit = 32 * 1024 * 1024;
const manifestLimit = 8 * 1024 * 1024;

export interface PackContents { modIds: string[]; complete: boolean; }

function archiveUrl(value: string, provider: Provider): URL {
  const url = new URL(value);
  const allowed = provider === 'modrinth' ? url.hostname === 'cdn.modrinth.com' : ['edge.forgecdn.net', 'mediafilez.forgecdn.net', 'media.forgecdn.net', 'cdn.curseforge.com'].includes(url.hostname);
  if (!allowed || url.protocol !== 'https:' || url.port || url.username || url.password) throw new Error('Pack archive is outside the official distribution service.');
  return url;
}

async function fetchArchive(file: CatalogFile, provider: Provider, signal: AbortSignal): Promise<Buffer> {
  if (!file.url || file.size > archiveLimit) throw new Error('Pack archive is unavailable for indexing.');
  let url = archiveUrl(file.url, provider);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  for (let redirect = 0; redirect < 4; redirect++) {
    const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: deadline });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next) break;
      url = archiveUrl(new URL(next, url).href, provider);
      continue;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error('Official pack archive is unavailable.'); }
    const bytes = await boundedBytes(response, archiveLimit);
    if (file.size && bytes.length !== file.size) throw new Error('Pack archive size mismatch.');
    for (const algorithm of ['sha512', 'sha1', 'md5']) {
      const hash = file.hashes?.[algorithm];
      if (hash && createHash(algorithm).update(bytes).digest('hex') !== hash.toLowerCase()) throw new Error('Pack archive checksum mismatch.');
    }
    return bytes;
  }
  throw new Error('Too many pack archive redirects.');
}

async function readManifest(bytes: Buffer, name: string, signal: AbortSignal) {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true, autoClose: false, strictFileNames: false }, (error, zip) => error ? reject(error) : resolve(zip)));
  try {
    if (zip.entryCount > 25_000) throw new Error('Pack archive contains too many entries.');
    const entries = new Set<string>();
    let manifest: { value: unknown; directory: string } | undefined;
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject);
      zip.once('end', resolve);
      zip.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          signal.throwIfAborted();
          const segments = validateRelative(entry.fileName);
          if (!segments.length || ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000 || (entry.generalPurposeBitFlag & 1)) throw new Error('Unsafe pack archive entry.');
          if (!entry.fileName.endsWith('/')) {
            const relative = segments.join('/').toLowerCase();
            entries.add(relative);
            if (segments.at(-1)?.toLowerCase() === name && segments.length <= 2) {
              if (manifest || entry.uncompressedSize > manifestLimit) throw new Error('Invalid pack archive manifest.');
              const stream = await new Promise<NodeJS.ReadableStream>((res, rej) => zip.openReadStream(entry, (error, stream) => error ? rej(error) : res(stream)));
              const chunks: Buffer[] = []; let size = 0;
              for await (const chunk of stream) {
                const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                size += bytes.length;
                if (size > manifestLimit) throw new Error('Pack manifest exceeds its size limit.');
                chunks.push(bytes);
              }
              const contents = Buffer.concat(chunks);
              if (crc32(contents) !== entry.crc32) throw new Error('Pack manifest checksum mismatch.');
              manifest = { value: JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, '')), directory: segments.length === 2 ? `${segments[0].toLowerCase()}/` : '' };
            }
          }
          zip.readEntry();
        })().catch(reject);
      });
      zip.readEntry();
    });
    if (!manifest) throw new Error('Pack archive is missing its manifest.');
    return { ...manifest, entries };
  } finally { zip.close(); }
}

export async function inspectPackArchive(file: CatalogFile, provider: Provider, signal: AbortSignal): Promise<PackContents> {
  const bytes = await fetchArchive(file, provider, signal);
  const archive = await readManifest(bytes, provider === 'modrinth' ? 'modrinth.index.json' : 'manifest.json', signal);
  const hasOverrideMods = (folders: string[]) => [...archive.entries].some(entry => entry.endsWith('.jar') && folders.some(folder => entry.startsWith(`${archive.directory}${folder}/mods/`)));
  if (provider === 'curseforge') {
    const manifest = parseCurseForgeManifest(archive.value);
    return { modIds: manifest.files.filter(file => file.required).map(file => String(file.projectID)), complete: !hasOverrideMods([validateRelative(manifest.overrides).join('/').toLowerCase()]) };
  }
  const manifest = parseMrpack(archive.value);
  const hashes = [...new Set(manifest.files.filter(file => /^mods\/.+\.jar$/i.test(file.path) && (!file.env || file.env.client === 'required')).map(file => file.hashes.sha1.toLowerCase()))];
  const modIds = new Set<string>();
  let complete = !hasOverrideMods(['overrides', 'client-overrides']);
  for (let offset = 0; offset < hashes.length; offset += 100) {
    const batch = hashes.slice(offset, offset + 100);
    const versions = await requestJson<Record<string, { project_id?: string }>>('https://api.modrinth.com/v2/version_files', {}, 0, { body: { hashes: batch, algorithm: 'sha1' }, signal });
    for (const hash of batch) {
      const id = versions[hash]?.project_id;
      if (id && /^[a-zA-Z0-9]{1,64}$/.test(id)) modIds.add(id);
      else complete = false;
    }
  }
  return { modIds: [...modIds], complete };
}
