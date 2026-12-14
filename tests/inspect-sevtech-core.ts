/** Read-only constant-bytecode evidence for manifest-declared legacy coremods. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import yauzl from 'yauzl';
import { parseLegacyCorePluginClass, parseLegacyCoreContainerClass } from '../src/main/compatibility/forge-legacy';
import type { ServerRecord } from '../src/shared/types';

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--server-id' || !args[1] || args[1].startsWith('--')) {
  console.error('Usage: node --import tsx tests/inspect-sevtech-core.ts --server-id <id-from-inspect-sevtech-output>'); process.exit(2);
}
const output = path.resolve('.local/sevtech-investigation');
const { servers } = JSON.parse(await fs.readFile(path.join(output, 'source-records.json'), 'utf8')) as { servers: ServerRecord[] };
const source = servers.find(server => server.id === args[1]);
if (!source) throw new Error('The selected server ID is absent from inspect-sevtech output.');
async function readEntry(file: string, target: string): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true }, (error, zip) => {
    if (error || !zip) return reject(error || new Error('JAR missing'));
    zip.on('error', reject); zip.on('end', () => resolve(undefined));
    zip.on('entry', entry => {
      if (entry.fileName !== target) return zip.readEntry();
      if (entry.uncompressedSize > 4 * 1024 * 1024) { zip.close(); return reject(new Error('Entry too large')); }
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) return reject(error || new Error('Entry missing'));
        const chunks: Buffer[] = []; stream.on('error', reject); stream.on('data', chunk => chunks.push(chunk)); stream.on('end', () => { zip.close(); resolve(Buffer.concat(chunks)); });
      });
    }); zip.readEntry();
  }));
}
const evidence = [];
for (const file of (await fs.readdir(path.join(source.directory, 'mods'))).filter(name => name.endsWith('.jar'))) {
  const jar = path.join(source.directory, 'mods', file), manifest = (await readEntry(jar, 'META-INF/MANIFEST.MF'))?.toString('utf8').replace(/\r?\n /g, '');
  const pluginClass = manifest?.match(/^FMLCorePlugin:\s*(.+)$/m)?.[1]?.trim(); if (!pluginClass) continue;
  const bytes = await readEntry(jar, pluginClass.replaceAll('.', '/') + '.class'); if (!bytes) throw new Error(`Missing plugin class ${pluginClass}`);
  const declaration = parseLegacyCorePluginClass(bytes); const containers = [];
  for (const container of declaration?.containers || []) {
    const data = await readEntry(jar, container.className.replaceAll('.', '/') + '.class');
    containers.push({ ...container, sha256: data && createHash('sha256').update(data).digest('hex'), metadata: data && parseLegacyCoreContainerClass(data, file) });
  }
  evidence.push({ file, pluginClass, pluginSha256: createHash('sha256').update(bytes).digest('hex'), parsed: !!declaration, containers });
}
await fs.writeFile(path.join(output, 'core-containers.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
