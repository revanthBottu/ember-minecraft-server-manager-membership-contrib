/** Read-only cold/warm metadata scan timings; each pass still hashes current JAR bytes. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scanMods } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { ServerRecord } from '../src/shared/types';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--server-id' || !args[1] || args[1].startsWith('--')) {
  console.error('Usage: node --import tsx tests/benchmark-sevtech.ts --server-id <id-from-inspect-sevtech-output>'); process.exit(2);
}
const root = path.resolve('.local/sevtech-investigation');
const { servers } = JSON.parse(await fs.readFile(path.join(root, 'source-records.json'), 'utf8')) as { servers: ServerRecord[] };
const server = servers.find(item => item.id === args[1]);
if (!server) throw new Error('The selected server ID is absent from inspect-sevtech output.');
const timings = [];
for (const pass of ['cold', 'warm']) {
  const start = performance.now(); const mods = await scanMods(server.directory, [], 'forge', '1.12.2');
  const durationMs = Math.round(performance.now() - start); const issues = checkCompatibility(mods, server);
  timings.push({ pass, durationMs, records: mods.length, errors: issues.filter(issue => issue.severity === 'error'), warnings: issues.filter(issue => issue.severity === 'warning').length });
}
await fs.writeFile(path.join(root, 'timings.json'), JSON.stringify({ serverId: server.id, timings }, null, 2));
console.log(JSON.stringify(timings, null, 2));
