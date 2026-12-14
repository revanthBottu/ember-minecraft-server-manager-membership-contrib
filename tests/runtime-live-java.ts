// Explicit opt-in live probe. Downloads actual Adoptium runtimes; never accepts a Minecraft EULA.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DownloadManager } from '../src/main/runtime/downloads';
import { JavaManager, inspectJava } from '../src/main/runtime/java';
const root = path.resolve('.local/install-live');
async function main() {
  await fs.mkdir(root, { recursive: true });
  const downloads = new DownloadManager({ root, emit: event => { if (event.type === 'download' && ['complete','failed'].includes(event.data.status)) console.log(JSON.stringify({ download: event.data.name, status: event.data.status, bytes: event.data.bytes, error: event.data.error })); } });
  const java = new JavaManager({ root, downloads });
  const results: Record<string, unknown>[] = [];
  for (const major of (process.argv[2] ?? '11,16,25').split(',').map(Number)) {
    const started = Date.now();
    try { const runtime = await java.ensure(major); const actual = await inspectJava(runtime.path); const result = { major, outcome: 'passed', version: actual.version, managed: runtime.managed, seconds: (Date.now() - started) / 1000, size: runtime.size }; results.push(result); console.log(JSON.stringify(result)); }
    catch (error) { const result = { major, outcome: 'failed', error: (error as Error).message, seconds: (Date.now() - started) / 1000 }; results.push(result); console.log(JSON.stringify(result)); }
    await fs.writeFile(path.join(root, 'results-java-runtime-probes.json'), JSON.stringify({ recordedAt: new Date().toISOString(), results }, null, 2));
  }
}
void main().catch(error => { console.error(error.message); process.exitCode = 1; });
