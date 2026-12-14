import { promises as fs } from 'node:fs';
import path from 'node:path';
import { directorySize, extractZip, safePath } from '../files/safety';

export async function findPackRoot(directory: string): Promise<string> {
  let current = directory;
  for (let depth = 0; depth < 4; depth++) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    if (entries.some(e => ['modrinth.index.json', 'manifest.json', 'mods', 'config', 'server.properties'].includes(e.name))) return current;
    const directories = entries.filter(e => e.isDirectory());
    const files = entries.filter(e => e.isFile() && !/^readme|^license|\.txt$/i.test(e.name));
    if (directories.length === 1 && files.length === 0) current = path.join(current, directories[0].name);
    else break;
  }
  return current;
}

/** Some authors publish a ZIP containing one server ZIP and explanatory text. Never choose among ambiguous archives. */
export async function unwrapServerPack(directory: string, limits: { maxBytes: number; maxEntries: number }): Promise<string> {
  let current = await findPackRoot(directory); let usedBytes = await directorySize(directory); let depth = 0;
  while (true) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    const archives = entries.filter(e => e.isFile() && /\.zip$/i.test(e.name));
    const documentsOnly = entries.every(e => e.isFile() && (/\.zip$/i.test(e.name) || /^(?:readme|license|licence|copying)(?:\.(?:txt|md))?$/i.test(e.name)));
    if (archives.length !== 1 || !documentsOnly) return current;
    if (depth >= 3) throw new Error('The official server pack exceeds the three nested archive wrapper limit.');
    if (usedBytes >= limits.maxBytes) throw new Error('The official server pack exceeds its aggregate extraction size limit.');
    const output = await safePath(path.dirname(directory), `${path.basename(directory)}-unwrapped-${++depth}`);
    await extractZip(await safePath(current, archives[0].name), output, { modpack: true, maxBytes: limits.maxBytes - usedBytes, maxEntries: limits.maxEntries });
    usedBytes += await directorySize(output);
    current = await findPackRoot(output);
  }
}
