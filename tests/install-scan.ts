/** Inspect actual live-install mod metadata; never starts or modifies servers. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scanMods } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { ServerRecord, ModRecord } from '../src/shared/types';
async function main() {
  const root = path.resolve('.local/install-live'); const results = [];
  for (const id of await fs.readdir(path.join(root, 'servers'))) {
    if (id.startsWith('.')) continue;
    if (process.argv.length > 2 && !process.argv.slice(2).includes(id)) continue;
    const directory = path.join(root, 'servers', id);
    try {
      const server: ServerRecord = JSON.parse(await fs.readFile(path.join(directory, '.ember-live-server.json'), 'utf8'));
      const prior: ModRecord[] = JSON.parse(await fs.readFile(path.join(directory, '.ember-mods.json'), 'utf8'));
      const mods = await scanMods(directory, prior, server.kind); const issues = checkCompatibility(mods, server);
      const afterClientFiltering = checkCompatibility(mods.map(m => m.metadata?.environment === 'client' ? { ...m, enabled: false } : m), server);
      const result = { id, name: server.name, modpack: server.modpackName, kind: server.kind, count: mods.length, clientOnly: mods.filter(m => m.metadata?.environment === 'client').map(m => m.name), issues, afterClientFiltering };
      results.push(result); console.log(JSON.stringify({ id, name: result.modpack ?? result.name, count: result.count, clientOnly: result.clientOnly, errorCount: issues.filter(i => i.severity === 'error').length, warningCount: issues.filter(i => i.severity === 'warning').length, afterClientFilterErrorCount: afterClientFiltering.filter(i => i.severity === 'error').length, firstErrors: issues.filter(i => i.severity === 'error').slice(0, 8) }));
    } catch (error) { results.push({ id, error: error instanceof Error ? error.message : String(error) }); }
  }
  await fs.writeFile(path.join(root, `compatibility-results${process.argv.length > 2 ? '-selected' : ''}.json`), JSON.stringify(results, null, 2));
}
void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
