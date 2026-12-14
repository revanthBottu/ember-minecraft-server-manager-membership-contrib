/** Recheck previous local installations without opening stores, downloading, or launching. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { scanMods } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import { safePath } from '../src/main/files/safety';
import type { ServerRecord } from '../src/shared/types';

const markers = process.argv.slice(2);
if (!markers.length || markers.some(marker => marker.startsWith('-'))) {
  console.error('Usage: node --import tsx tests/inspect-legacy-regression.ts <isolated-server-marker.json> [additional-marker.json ...]');
  process.exit(2);
}
const localRoot = path.resolve('.local');
const results = [];
async function hashes(directory: string) {
  const result: Record<string, string> = {}; let files: string[];
  try { files = await fs.readdir(path.join(directory, 'mods')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result; throw error; }
  for (const file of files.filter(value => /\.jar(?:\.disabled)?$/i.test(value)).sort()) result[file] = createHash('sha256').update(await fs.readFile(path.join(directory, 'mods', file))).digest('hex');
  return result;
}
for (const input of markers) {
  const marker = await safePath(localRoot, path.relative(localRoot, path.resolve(input)).split(path.sep).join('/'));
  if (path.basename(marker) !== '.ember-live-server.json') throw new Error('An isolated .ember-live-server.json marker is required.');
  const server = JSON.parse(await fs.readFile(marker, 'utf8')) as ServerRecord;
  const directory = await safePath(localRoot, path.relative(localRoot, path.resolve(server.directory)).split(path.sep).join('/'));
  if (directory.toLowerCase() !== path.dirname(marker).toLowerCase()) throw new Error('The marker must describe its own isolated directory.');
  const before = await hashes(directory);
  const start = performance.now(), mods = await scanMods(server.directory, [], server.kind, server.minecraftVersion), issues = checkCompatibility(mods, server), after = await hashes(server.directory);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Source mods changed during read-only inspection.');
  results.push({ id: server.id, name: server.name, kind: server.kind, minecraftVersion: server.minecraftVersion, records: mods.length, durationMs: Math.round(performance.now() - start), errors: issues.filter(item => item.severity === 'error'), warnings: issues.filter(item => item.severity === 'warning').length, sourceUnchanged: true, hashes: before });
}
await fs.mkdir('.local/sevtech-investigation', { recursive: true });
await fs.writeFile('.local/sevtech-investigation/previous-installations.json', JSON.stringify(results, null, 2));
console.log(JSON.stringify(results.map(({ hashes: _, ...result }) => result), null, 2));
if (results.some(result => result.errors.length)) process.exitCode = 1;
