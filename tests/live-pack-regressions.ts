/** Exact failed-pack regression reruns. Leaves all Minecraft EULA and runtime gates intact. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import type { AppEvent, ServerKind } from '../src/shared/types';

async function main() {
  const profile = path.resolve('.local/pack-regressions'); await fs.mkdir(profile, { recursive: true });
  const command = '$encrypted=(Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $s=ConvertTo-SecureString $encrypted; $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }';
  const credential = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000, env: { ...process.env, EMBER_KEY_FILE: path.resolve('.local/credentials/curseforge.dpapi') } });
  let key = credential.stdout.trim(); credential.stdout = '';
  const selected = (JSON.parse(await fs.readFile('.local/live-pack-matrix/selected.json', 'utf8')) as { selected: { test: { loader: ServerKind; minecraftVersion: string }; projectId: string; versionId: string; title: string; release: string }[] }).selected.filter(s => ['466901', '1091305'].includes(s.projectId));
  const store = await Store.open(profile); store.put('settings', 'app', { storagePath: profile });
  const finished = new Set<string>(); let lastProgress = 0;
  const emit = (event: AppEvent) => {
    if (event.type === 'activity' && event.data.title === 'Server installed' && event.data.serverId) finished.add(event.data.serverId);
    if (event.type === 'job' && Date.now() - lastProgress > 3000) { console.log(`${event.data.name}: ${event.data.phase} ${event.data.message}`); lastProgress = Date.now(); }
  };
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async source => source, getKey: () => key, setKey: value => { key = value; } };
  const app = new AppService(path.resolve('.local/install-live'), store, emit, desktop); await app.initialize();
  const results: Record<string, unknown>[] = [];
  try {
    for (const choice of selected.filter(s => process.argv.length <= 2 || process.argv.slice(2).some(arg => s.title.toLowerCase().includes(arg.toLowerCase())))) {
      let id: string | undefined; const startedAt = Date.now();
      try {
        const server = await app.invoke('server.create', { name: `Regression ${choice.title}`, kind: choice.test.loader, minecraftVersion: choice.test.minecraftVersion, provider: 'curseforge', projectId: choice.projectId, versionId: choice.versionId, minMemory: 512, maxMemory: 4096 }); id = server.id;
        while (!finished.has(id)) {
          const current = store.server(id); if (current.status === 'failed') throw new Error(current.error);
          if (Date.now() - startedAt > 15 * 60_000) throw new Error('Installation exceeded fifteen minutes');
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        const detail = await app.invoke('server.get', { id });
        assert.equal(detail.server.eulaAccepted, false); assert.equal(detail.server.runtimeVerified, false); assert.equal(detail.server.status, 'awaiting-eula');
        assert.equal(detail.issues.filter(issue => issue.severity === 'error').length, 0);
        await assert.rejects(app.invoke('server.action', { id, action: 'start' }), /EULA/i);
        const job = store.jobs().find(job => job.serverId === id)!;
        if (choice.projectId === '466901') {
          assert.ok(job.warnings.some(w => w.includes('nested server archive'))); assert.ok(detail.mods.length > 300);
          assert.ok(!detail.mods.some(m => m.enabled && m.file.toLowerCase().includes('sodiumextras')));
        } else {
          assert.ok(job.warnings.some(w => w.includes('harvest-1.18.1-1.1.jar') && w.includes('provider labels')));
          assert.ok(detail.mods.some(m => m.id === 'harvest' && m.enabled && m.metadata?.depends.minecraft === '[1.18.1,1.19)'));
        }
        await fs.writeFile(path.join(server.directory, '.ember-live-server.json'), JSON.stringify(detail.server, null, 2));
        results.push({ title: choice.title, release: choice.release, passed: true, serverId: id, server: detail.server, modCount: detail.mods.length, disabled: detail.mods.filter(m => !m.enabled).map(m => m.id), warnings: detail.issues.filter(issue => issue.severity !== 'error'), installationWarnings: job.warnings, eulaGateVerified: true, durationMs: Date.now() - startedAt });
      } catch (error) {
        const detail = id ? await app.invoke('server.get', { id }).catch(() => undefined) : undefined;
        if (detail) await fs.writeFile(path.join(detail.server.directory, '.ember-live-server.json'), JSON.stringify(detail.server, null, 2)).catch(() => {});
        results.push({ title: choice.title, release: choice.release, passed: false, serverId: id, error: error instanceof Error ? error.message : String(error), issues: detail?.issues, job: store.jobs().find(job => job.serverId === id), durationMs: Date.now() - startedAt });
      }
      await fs.writeFile(path.join(profile, 'results.json'), JSON.stringify(results, null, 2));
      const latest = results.at(-1)!; console.log(JSON.stringify({ title: latest.title, passed: latest.passed, serverId: latest.serverId, modCount: latest.modCount, error: latest.error, durationMs: latest.durationMs }));
    }
  } finally { await app.shutdown(); key = ''; }
  await fs.writeFile(path.join(profile, `history-${Date.now()}.json`), JSON.stringify(results, null, 2));
  if (results.some(result => !result.passed)) process.exitCode = 1;
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
