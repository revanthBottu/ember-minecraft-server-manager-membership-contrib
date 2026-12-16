/** Official service requests: bounded retries, no credential-bearing errors, small response limits. */
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { USER_AGENT } from '../user-agent';
export { USER_AGENT } from '../user-agent';

const cache = new Map<string, { expires: number; value: unknown }>();
const metadataHosts = new Set(['api.modrinth.com', 'api.curseforge.com', 'launchermeta.mojang.com', 'piston-meta.mojang.com', 'fill.papermc.io', 'api.purpurmc.org', 'meta.fabricmc.net', 'meta.quiltmc.org', 'files.minecraftforge.net', 'maven.fabricmc.net', 'maven.minecraftforge.net', 'maven.neoforged.net']);
function validateMetadataUrl(value: string): void {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !metadataHosts.has(url.hostname)) throw new AccessError('Metadata URL is not an authorized official API endpoint.');
}
export async function boundedBytes(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new AccessError('Provider response exceeded the size limit.'); }
  const reader = response.body?.getReader(); if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > limit) throw new AccessError('Provider response exceeded the size limit.'); chunks.push(part.value); } }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function requestJson<T>(url: string, headers: Record<string, string> = {}, ttl = 60_000, options: { signal?: AbortSignal; body?: object; fresh?: boolean } = {}): Promise<T> {
  validateMetadataUrl(url);
  options.signal?.throwIfAborted();
  const body = options.body && JSON.stringify(options.body);
  const key = `${url}:${headers['x-api-key'] ? createHash('sha256').update(headers['x-api-key']).digest('hex') : 'public'}${body ? ':' + createHash('sha256').update(body).digest('hex') : ''}`;
  const prior = cache.get(key);
  if (!options.fresh && prior && prior.expires > Date.now()) return prior.value as T;
  let last: Error = new Error('Request failed');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const timeout = AbortSignal.timeout(35_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await fetch(url, { method: body ? 'POST' : 'GET', body, headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, signal, redirect: 'error' });
      if (response.status === 401 || response.status === 403) throw new AccessError('The provider denied access. Check your API key in Settings or download this file from the project’s official page.');
      if (response.status === 404) throw new AccessError('This project, version, or official download is no longer available.');
      if (response.status === 429 || response.status >= 500) {
        const retry = response.headers.get('retry-after');
        const seconds = Math.max(1, Number(retry) || (retry ? (Date.parse(retry) - Date.now()) / 1000 : 0) || Number(response.headers.get('x-ratelimit-reset')) || 2 ** attempt);
        if (seconds > 30) throw new AccessError(`Provider rate limit reached. Retry in ${Math.ceil(seconds)} seconds.`);
        last = new Error(`Provider is busy (HTTP ${response.status}). Please try again shortly.`);
        if (attempt < 2) { await delay(seconds * 1000, undefined, { signal: options.signal }); continue; }
      }
      if (!response.ok) throw new AccessError(`Provider request failed (HTTP ${response.status}).`);
      const content = (await boundedBytes(response, 32 * 1024 * 1024)).toString('utf8');
      let value: T;
      try { value = JSON.parse(content) as T; } catch { throw new AccessError('The provider returned invalid JSON.'); }
      if (cache.size > 500) cache.delete(cache.keys().next().value!);
      if (ttl > 0) cache.set(key, { expires: Date.now() + ttl, value });
      return value;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof AccessError) throw error;
      last = error instanceof Error ? error : new Error('Network request failed');
      if (attempt < 2) await delay(500 * 2 ** attempt, undefined, { signal: options.signal });
    }
  }
  throw new Error(`Could not reach ${new URL(url).hostname}: ${last.name === 'TimeoutError' ? 'request timed out' : 'network error'}. Check your connection and retry.`);
}

export async function requestText(url: string): Promise<string> {
  validateMetadataUrl(url);
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(35_000), redirect: 'error' });
  if (!response.ok) throw new Error(`Official metadata request failed at ${new URL(url).hostname} (HTTP ${response.status}).`);
  const value = (await boundedBytes(response, 16 * 1024 * 1024)).toString('utf8');
  return value;
}

export class AccessError extends Error {}
export function assertObject(value: unknown, description = 'Provider response'): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${description} has an invalid shape.`);
}
export function safeImage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try { const url = new URL(value); return url.protocol === 'https:' ? value : undefined; } catch { return undefined; }
}
