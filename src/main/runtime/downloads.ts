import { promises as fs, createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DownloadOptions, DownloadService, Emit } from '../contracts';
import type { DownloadTask } from '../../shared/types';
import { USER_AGENT } from '../user-agent';

const trustedDomains = ['mojang.com', 'minecraft.net', 'modrinth.com', 'curseforge.com', 'forgecdn.net', 'adoptium.net', 'github.com', 'githubusercontent.com', 'gitlab.com', 'papermc.io', 'fabricmc.net', 'minecraftforge.net', 'neoforged.net', 'quiltmc.org', 'purpurmc.org'];
export function validateDownloadUrl(input: string, allowHttpForTests = false): URL {
  const url = new URL(input);
  if (allowHttpForTests && url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error('Downloads require credential-free HTTPS URLs.');
  if (!trustedDomains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) throw new Error(`Download host is not an authorized distribution source: ${url.hostname}. Import the file manually from its official project page.`);
  return url;
}
export async function verifyFile(file: string, hashes: Record<string, string> = {}, size?: number): Promise<void> {
  const stat = await fs.stat(file);
  if (size && stat.size !== size) throw new Error(`Download size mismatch: expected ${size}, received ${stat.size}.`);
  const entries = Object.entries(hashes).filter(([algorithm]) => ['sha1', 'sha256', 'sha512', 'md5'].includes(algorithm.toLowerCase()));
  if (Object.keys(hashes).length && !entries.length) throw new Error('No supported checksum was supplied.');
  const calculators = entries.map(([algorithm, expected]) => ({ hash: createHash(algorithm.toLowerCase()), expected }));
  for await (const chunk of createReadStream(file)) calculators.forEach(({ hash }) => hash.update(chunk));
  for (const { hash, expected } of calculators) if (hash.digest('hex').toLowerCase() !== expected.toLowerCase()) throw new Error('Download checksum mismatch. The file was rejected.');
}
async function sha256(file: string): Promise<string> { const hash = createHash('sha256'); for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); }
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
interface Transfer { task: DownloadTask; controller?: AbortController; cancelled: boolean; paused: boolean; wake?: () => void; }

export class DownloadManager implements DownloadService {
  private readonly root: string;
  private readonly emit: Emit;
  private concurrency: number;
  private readonly allowHttpForTests: boolean;
  private active = 0;
  private queue: (() => void)[] = [];
  private transfers = new Map<string, Transfer>();
  private flights = new Map<string, Promise<string>>();
  private closing = false;
  constructor(options: { root: string; emit: Emit; concurrency?: number; allowHttpForTests?: boolean }) {
    this.root = path.join(options.root, 'cache', 'downloads'); this.emit = options.emit;
    this.concurrency = Math.min(8, Math.max(1, options.concurrency ?? 4)); this.allowHttpForTests = options.allowHttpForTests ?? false;
  }
  setConcurrency(value: number) { this.concurrency = Math.min(8, Math.max(1, Math.floor(value))); this.drain(); }
  async shutdown(): Promise<void> { this.closing = true; for (const [id, transfer] of this.transfers) if (!['complete', 'failed', 'cancelled'].includes(transfer.task.status)) this.action(id, 'cancel'); await Promise.allSettled(this.flights.values()); }
  private ensureOpen() { if (this.closing) throw new Error('The application is shutting down. Downloads are disabled.'); }
  list(): DownloadTask[] { return [...this.transfers.values()].map(t => ({ ...t.task })); }
  private update(transfer: Transfer) { this.emit({ type: 'download', data: { ...transfer.task } }); }
  action(id: string, action: 'pause' | 'resume' | 'cancel'): void {
    const transfer = this.transfers.get(id); if (!transfer) throw new Error('Download not found.');
    if (['complete', 'failed', 'cancelled'].includes(transfer.task.status)) return;
    if (action === 'cancel') { transfer.cancelled = true; transfer.task.status = 'cancelled'; transfer.controller?.abort(); transfer.wake?.(); }
    if (action === 'pause') { transfer.paused = true; transfer.task.status = 'paused'; transfer.controller?.abort(); }
    if (action === 'resume') { transfer.paused = false; transfer.task.status = 'queued'; transfer.wake?.(); }
    this.update(transfer);
  }
  private drain() { while (this.active < this.concurrency && this.queue.length) { this.active++; this.queue.shift()!(); } }
  private async slot(): Promise<() => void> { await new Promise<void>(resolve => { this.queue.push(resolve); this.drain(); }); return () => { this.active--; this.drain(); }; }
  async download(options: DownloadOptions): Promise<string> {
    this.ensureOpen();
    validateDownloadUrl(options.url, this.allowHttpForTests);
    const key = createHash('sha256').update(options.url + JSON.stringify(options.hashes ?? {}) + (options.size ?? '')).digest('hex');
    let flight = this.flights.get(key);
    if (!flight) {
      flight = this.transfer(options, key); this.flights.set(key, flight);
      void flight.finally(() => this.flights.delete(key)).catch(() => {});
    }
    const cached = await flight;
    this.ensureOpen();
    await fs.mkdir(path.dirname(options.destination), { recursive: true });
    this.ensureOpen();
    const temporary = `${options.destination}.ember-${randomUUID()}.tmp`;
    try { await fs.copyFile(cached, temporary); await verifyFile(temporary, options.hashes, options.size); this.ensureOpen(); await fs.rename(temporary, options.destination); }
    finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    return options.destination;
  }
  private async transfer(options: DownloadOptions, key: string): Promise<string> {
    await fs.mkdir(this.root, { recursive: true });
    this.ensureOpen();
    const cached = path.join(this.root, key), partial = `${cached}.part`, sidecar = `${cached}.json`, partialMeta = `${cached}.part.json`;
    try {
      const metadata = JSON.parse(await fs.readFile(sidecar, 'utf8')) as { sha256: string };
      await verifyFile(cached, options.hashes, options.size); await verifyFile(cached, { sha256: metadata.sha256 }); this.ensureOpen(); return cached;
    } catch { /* A partial or damaged cache entry must be downloaded and verified again. */ }
    this.ensureOpen();
    const transfer: Transfer = { task: { id: randomUUID(), name: options.name ?? path.basename(new URL(options.url).pathname), url: new URL(options.url).origin + new URL(options.url).pathname, bytes: 0, total: options.size ?? 0, speed: 0, status: 'queued' }, cancelled: false, paused: false };
    this.transfers.set(transfer.task.id, transfer); this.update(transfer);
    // Keep completed history bounded without discarding any active operation.
    if (this.transfers.size > 250) for (const [id, value] of this.transfers) { if (['complete', 'failed', 'cancelled'].includes(value.task.status)) { this.transfers.delete(id); if (this.transfers.size <= 200) break; } }
    let attempts = 0;
    try {
      while (true) {
        if (transfer.cancelled) throw new Error('Download cancelled.');
        if (transfer.paused) { await new Promise<void>(resolve => { transfer.wake = resolve; }); transfer.wake = undefined; continue; }
        const release = await this.slot();
        let idle: ReturnType<typeof setTimeout> | undefined;
        try {
          if (transfer.cancelled) throw new Error('Download cancelled.');
          if (transfer.paused) continue;
          let offset = 0, validator: string | undefined;
          try { offset = (await fs.stat(partial)).size; const metadata = JSON.parse(await fs.readFile(partialMeta, 'utf8')); validator = metadata.validator; } catch { /* New transfer or no validator. */ }
          if (transfer.cancelled) throw new Error('Download cancelled.');
          this.ensureOpen();
          if (offset && !validator && !Object.keys(options.hashes ?? {}).length) offset = 0;
          transfer.controller = new AbortController();
          const resetIdle = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => transfer.controller?.abort(new Error('Download timed out.')), 60_000); };
          resetIdle();
          let url = options.url, response: Response | undefined;
          for (let redirect = 0; redirect <= 5; redirect++) {
            validateDownloadUrl(url, this.allowHttpForTests);
            const headers: Record<string,string> = { 'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity', ...(redirect === 0 ? options.headers : {}), ...(offset ? { Range: `bytes=${offset}-`, ...(validator ? { 'If-Range': validator } : {}) } : {}) };
            response = await fetch(url, { headers, redirect: 'manual', signal: transfer.controller.signal });
            if (response.status >= 300 && response.status < 400) { const location = response.headers.get('location'); await response.body?.cancel(); if (!location) throw new Error('Download redirect omitted its destination.'); url = new URL(location, url).href; continue; }
            break;
          }
          if (!response || (response.status >= 300 && response.status < 400)) throw new Error('Too many download redirects.');
          if (response.status === 416 && offset) { await response.body?.cancel(); await fs.rm(partial, { force: true }); throw new Error('Partial download must restart.'); }
          if (response.status === 429 || response.status === 503) {
            const retry = response.headers.get('retry-after'); await response.body?.cancel();
            const retryMs = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - Date.now())) : 1000;
            await delay(Math.min(30_000, Number.isFinite(retryMs) ? retryMs : 1000)); throw new Error(`Distribution service rate limited this download (${response.status}).`);
          }
          if (!response.ok || !response.body) throw new Error(`Download failed with HTTP ${response.status}.`);
          if (offset && response.status === 206) {
            const range = response.headers.get('content-range');
            if (!range?.startsWith(`bytes ${offset}-`)) throw new Error('Server returned an invalid partial download range.');
          } else offset = 0;
          const length = Number(response.headers.get('content-length') ?? 0);
          const etag = response.headers.get('etag');
          const newValidator = etag && !etag.startsWith('W/') ? etag : response.headers.get('last-modified');
          await fs.writeFile(partialMeta, JSON.stringify({ validator: newValidator }), 'utf8');
          if (transfer.cancelled) throw new Error('Download cancelled.');
          transfer.task.bytes = offset; transfer.task.total = options.size || (length ? length + offset : 0); transfer.task.status = 'downloading';
          if (transfer.task.total > 10 * 1024 ** 3) throw new Error('Download exceeds the 10 GiB file limit.');
          const started = Date.now(); let lastEmit = 0;
          const progress = new Transform({ transform: (chunk, _encoding, callback) => {
            resetIdle(); transfer.task.bytes += chunk.length;
            transfer.task.speed = (transfer.task.bytes - offset) / Math.max(0.001, (Date.now() - started) / 1000);
            if (Date.now() - lastEmit > 200) { lastEmit = Date.now(); this.update(transfer); }
            callback(transfer.task.bytes > (options.size || 10 * 1024 ** 3) ? new Error('Download exceeded its declared size.') : null, chunk);
          } });
          this.update(transfer);
          await pipeline(Readable.fromWeb(response.body as never), progress, createWriteStream(partial, { flags: offset ? 'a' : 'w' }));
          if (idle) clearTimeout(idle);
          try { await verifyFile(partial, options.hashes, options.size); }
          catch (error) { await fs.rm(partial, { force: true }); throw error; }
          const checksum = await sha256(partial);
          if (transfer.cancelled) throw new Error('Download cancelled.');
          this.ensureOpen();
          await fs.rename(partial, cached); await fs.writeFile(sidecar, JSON.stringify({ sha256: checksum }), 'utf8'); await fs.rm(partialMeta, { force: true });
          transfer.task.status = 'complete'; transfer.task.speed = 0; transfer.task.total = transfer.task.bytes; this.update(transfer); return cached;
        } catch (error) {
          if (transfer.cancelled) throw new Error('Download cancelled.');
          if (transfer.paused) continue;
          if (++attempts >= 4) throw error;
          await delay(Math.min(8000, 500 * 2 ** attempts));
        } finally { if (idle) clearTimeout(idle); transfer.controller = undefined; release(); }
      }
    } catch (error) {
      transfer.task.status = transfer.cancelled ? 'cancelled' : 'failed'; transfer.task.error = error instanceof Error ? error.message : 'Download failed.'; transfer.task.speed = 0;
      if (transfer.cancelled) { await fs.rm(partial, { force: true }).catch(() => {}); await fs.rm(partialMeta, { force: true }).catch(() => {}); }
      this.update(transfer); throw error;
    }
  }
}
