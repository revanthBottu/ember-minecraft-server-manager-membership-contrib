/** Explicit live integration harness. Not part of the ordinary unit suite.
 * Run: node --import tsx tests/install-live.ts [vanilla|paper|fabric|forge|neoforge|quilt|purpur|legacy|catalog|modrinth|curseforge]
 * All data stays under .local/install-live. This harness never accepts the Minecraft EULA or launches a server.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Catalog } from '../src/main/catalog';
import { Installer } from '../src/main/install';
import { DownloadManager } from '../src/main/runtime/downloads';
import { JavaManager } from '../src/main/runtime/java';
import type { AppEvent, InstallJob, InstallRequest, ServerKind, ServerRecord } from '../src/shared/types';

async function main() {
  const root = path.resolve('.local/install-live'); await fs.mkdir(root, { recursive: true });
  let lastProgress = 0;
  const emit = (event: AppEvent) => {
    if (event.type === 'job' && Date.now() - lastProgress > 2500) { console.log(`${event.data.name}: ${event.data.phase} ${event.data.message}`); lastProgress = Date.now(); }
  };
  const downloads = new DownloadManager({ root, emit, concurrency: 4 }); const java = new JavaManager({ root, downloads });
  let curseforgeKey = process.env.CURSEFORGE_API_KEY;
  if (process.argv.includes('curseforge') && !curseforgeKey) {
    const credentialPath = path.resolve('.local/credentials/curseforge.dpapi').replaceAll("'", "''");
    const command = `$taskEncrypted = (Get-Content -LiteralPath '${credentialPath}' -Raw).Trim(); $taskSecure = ConvertTo-SecureString $taskEncrypted; $taskPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($taskSecure); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($taskPointer) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($taskPointer) }`;
    const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, maxBuffer: 8192 });
    curseforgeKey = result.stdout.trim();
  }
  const catalog = new Catalog({ getCurseforgeKey: () => curseforgeKey });
  const installer = new Installer({ root, downloads, java, catalog, emit, updateServer() {}, updateJob() {} });
  const kinds = process.argv.slice(2); if (!kinds.length) kinds.push('catalog');
  const results: unknown[] = [];
  for (const requested of kinds) {
    const started = Date.now();
    try {
      if (requested === 'catalog') {
        const search = await catalog.search({ provider: 'modrinth', type: 'modpack', query: 'server', limit: 3 });
        const project = await catalog.project('modrinth', search.projects[0].id);
        const versions = await catalog.versions('modrinth', project.id);
        const matrix: Record<string, number> = {};
        for (const [kind, mc] of [['vanilla', undefined], ['paper', '1.21.1'], ['fabric', '1.21.1'], ['forge', '1.20.1'], ['neoforge', '1.21.1'], ['quilt', '1.20.1']] as const) matrix[kind] = (await installer.versions(kind, mc)).length;
        results.push({ test: requested, passed: true, project: project.title, total: search.total, releases: versions.length, matrix, durationMs: Date.now() - started });
        continue;
      }
      const kind = (requested === 'legacy' || requested === 'modern' ? 'vanilla' : requested === 'legacy-forge' ? 'forge' : requested === 'modrinth' || requested === 'curseforge' ? 'fabric' : requested) as ServerKind;
      const mc = kind === 'velocity' || kind === 'folia' ? (await installer.versions(kind)).find(v => v.stable)?.id ?? 'unavailable' : requested.startsWith('legacy') ? '1.12.2' : requested === 'modern' ? '26.4' : kind === 'forge' || kind === 'quilt' ? '1.20.1' : '1.21.1';
      const id = randomUUID(); const now = new Date().toISOString();
      const server: ServerRecord = { id, name: `Live ${requested}`, kind, minecraftVersion: mc, directory: path.join(root, 'servers', id), status: 'installing', port: 25900, minMemory: 512, maxMemory: 2048, eulaAccepted: false, createdAt: now, runtimeVerified: false, jvmArgs: [] };
      const request: InstallRequest = { name: server.name, kind, minecraftVersion: mc };
      if (requested === 'modrinth' || requested === 'curseforge') {
        const provider = requested;
        const testVersion = process.env.EMBER_LIVE_PACK_MINECRAFT ?? '1.21.1'; const testLoader = process.env.EMBER_LIVE_PACK_LOADER ?? 'fabric';
        const search = await catalog.search({ provider, type: 'modpack', query: process.env.EMBER_LIVE_PACK_QUERY ?? 'server', minecraftVersion: testVersion, loader: testLoader, limit: 12, sort: process.env.EMBER_LIVE_PACK_QUERY ? 'relevance' : 'downloads' });
        let project = search.projects.find(p => p.serverSide !== 'unsupported'); let selected;
        for (const candidate of search.projects.filter(p => p.serverSide !== 'unsupported')) {
          const versions = await catalog.versions(provider, candidate.id, testVersion, testLoader);
          selected = versions.find(v => v.serverPackFileId && v.releaseType === 'release' && v.files.some(f => f.url)) ?? versions.find(v => v.releaseType === 'release' && v.files.some(f => f.url)) ?? versions.find(v => v.files.some(f => f.url));
          if (selected) { project = candidate; break; }
          console.log(`Provider restricts all matching releases of ${candidate.title}; trying another authorized project.`);
        }
        if (!project || !selected) throw new Error('No compatible, third-party-download-permitted test pack was returned.');
        Object.assign(request, { provider, projectId: project.id, versionId: selected.id });
        console.log(`Testing ${provider} pack: ${project.title}, release ${selected.name}`);
      }
      const job: InstallJob = { id: randomUUID(), serverId: id, name: server.name, phase: 'preparing', progress: 0, message: '', startedAt: now, updatedAt: now, warnings: [] };
      const installed = await installer.install(server, request, job);
      if (installed.kind === 'velocity') {
        if (installed.status !== 'stopped' || installed.runtimeVerified || installed.eulaAccepted) throw new Error('Proxy installation incorrectly claimed runtime verification or EULA acceptance.');
      } else {
        const eula = await fs.readFile(path.join(installed.directory, 'eula.txt'), 'utf8');
        if (!eula.includes('eula=false') || installed.status !== 'awaiting-eula' || installed.runtimeVerified) throw new Error('Installation incorrectly bypassed explicit EULA or runtime validation.');
      }
      await fs.writeFile(path.join(installed.directory, '.ember-live-server.json'), JSON.stringify(installed, null, 2));
      results.push({ test: requested, passed: true, filesVerified: true, runtimeVerified: false, eulaAccepted: false, server: installed, warnings: job.warnings, durationMs: Date.now() - started });
      console.log(`PASS install ${requested} (${Math.round((Date.now() - started) / 1000)}s), ${installed.kind === 'velocity' ? 'proxy runtime unverified' : 'runtime awaiting explicit EULA'}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ test: requested, passed: false, error: message, durationMs: Date.now() - started }); console.log(`FAIL ${requested}: ${message}`);
    }
    await fs.writeFile(path.join(root, `results-${kinds.join('-')}.json`), JSON.stringify(results, null, 2));
  }
  await fs.writeFile(path.join(root, `results-${kinds.join('-')}.json`), JSON.stringify(results, null, 2));
  await fs.writeFile(path.join(root, `history-${Date.now()}.json`), JSON.stringify(results, null, 2));
  await downloads.shutdown();
  console.log(JSON.stringify(results.map((r: any) => ({ test: r.test, passed: r.passed, durationMs: r.durationMs, error: r.error })), null, 2));
  if (results.some((r: any) => !r.passed)) process.exitCode = 1;
}
void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
