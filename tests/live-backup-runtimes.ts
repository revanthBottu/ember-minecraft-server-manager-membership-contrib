/** Real, consent-gated live backup/restore checks. Every mutable file stays under .local. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { safePath, extractZip } from '../src/main/files/safety';
import { writeProperties } from '../src/main/properties';
import { queryStatus, portAvailable } from '../src/main/runtime/status';
import { startupIndicator, SNAPSHOT_RECOVERY_FILE } from '../src/main/runtime/process';
import { renameWithRetry } from '../src/main/atomic-rename';
import { cloneRuntimeInstallation, discoverInstalledServers, readRuntimeConsent } from './live-server-runtimes';
import type { AppEvent, LogLine, ServerRecord } from '../src/shared/types';

const localRoot = path.resolve('.local');
const consent = () => readRuntimeConsent(path.join(localRoot, 'consent', 'minecraft-eula.json'));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fingerprint = (directory: string) => fs.readFile(path.join(directory, 'eula.txt')).then(data => createHash('sha256').update(data).digest('hex'), () => 'absent');
async function main() {
  const acceptance = await consent();
  const found = await discoverInstalledServers(['.local/install-live', '.local/live-pack-matrix', '.local/live-catalog-mods']);
  const selectors = [
    (s: ServerRecord) => s.kind === 'vanilla' && s.minecraftVersion === '26.4' && !s.modpackName,
    (s: ServerRecord) => s.kind === 'vanilla' && s.minecraftVersion === '1.21.1' && !s.modpackName,
    (s: ServerRecord) => s.kind === 'vanilla' && s.minecraftVersion === '1.12.2' && !s.modpackName,
    (s: ServerRecord) => /OptiSup/i.test(s.modpackName || ''),
    (s: ServerRecord) => s.kind === 'folia' && !s.modpackName,
  ];
  const onlyIndex = process.argv.indexOf('--only'), only = onlyIndex >= 0 ? process.argv[onlyIndex + 1]?.toLowerCase() : undefined;
  if (onlyIndex >= 0 && !only) throw new Error('--only requires a case name.');
  const sources = selectors.map(select => { const match = found.find(item => select(item.server)); assert.ok(match, 'Required live backup source is installed.'); return match; }).filter(item => !only || `${item.server.name} ${item.server.modpackName || ''} ${item.server.kind} ${item.server.minecraftVersion}`.toLowerCase().includes(only));
  assert.ok(sources.length, 'At least one live backup case must match.');
  const runId = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`;
  await fs.mkdir(path.join(localRoot, 'backup-live'), { recursive: true });
  const runRoot = await safePath(path.join(localRoot, 'backup-live'), runId); await fs.mkdir(runRoot);
  const store = await Store.open(runRoot); store.put('settings', 'app', { storagePath: runRoot, backupIntervalHours: 0 });
  const report: any = { runId, runRoot, startedAt: new Date().toISOString(), consent: acceptance, cases: [] };
  const file = path.join(runRoot, 'results.json');
  const persist = async () => { await fs.writeFile(`${file}.tmp`, JSON.stringify(report, null, 2)); await renameWithRetry(`${file}.tmp`, file); };
  const logs = new Map<string, { sequence: number; line: LogLine }[]>(); let sequence = 0;
  const emit = (event: AppEvent) => {
    if (event.type !== 'log') return;
    const list = logs.get(event.data.serverId) ?? []; list.push({ sequence: ++sequence, line: event.data }); logs.set(event.data.serverId, list);
    if (startupIndicator(event.data.text, 'vanilla') || /process exited|Runtime verified|\[live backup\]|saving is|Saved the (?:game|world)|restoration/.test(event.data.text)) console.log(`[${event.data.serverId.slice(0, 8)}] ${event.data.text}`);
  };
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async selected => selected, getKey: () => undefined, setKey: () => {} };
  const app = new AppService(runRoot, store, emit, desktop); await app.initialize();
  const fresh = (id: string, cursor: number) => (logs.get(id) ?? []).filter(item => item.sequence > cursor).map(item => item.line);
  const pid = (id: string) => (app.runtime as unknown as { running: Map<string, { process: { pid?: number } }> }).running.get(id)?.process.pid;
  const freePort = async () => { let port = 28200; while (store.servers().some(s => s.port === port) || !await portAvailable(port)) port++; return port; };
  const ready = async (server: ServerRecord, cursor: number) => {
    const start = Date.now();
    while (Date.now() - start < 600000) {
      const current = store.server(server.id);
      if (current.status === 'running' && current.runtimeVerified) { const marker = fresh(server.id, cursor).find(line => startupIndicator(line.text, server.kind)); assert.ok(marker); return { marker, status: await queryStatus(server.port), pid: pid(server.id), elapsedMs: Date.now() - start }; }
      if (['stopped', 'failed', 'crashed'].includes(current.status)) throw new Error(current.error || 'Server exited before readiness.');
      await sleep(100);
    }
    throw new Error('Live backup test startup timed out.');
  };
  const start = async (server: ServerRecord) => { await consent(); const cursor = sequence; await app.invoke('server.action', { id: server.id, action: 'start' }); return ready(server, cursor); };
  const stop = async (server: ServerRecord) => { const cursor = sequence; await app.invoke('server.action', { id: server.id, action: 'stop' }); const exit = fresh(server.id, cursor).find(line => /Server process exited with code 0\./.test(line.text)); assert.ok(exit); assert.equal(await portAvailable(server.port), true); return { exit, portReleased: true }; };
  const command = async (server: ServerRecord, command: string, match: RegExp) => {
    const cursor = sequence; await app.invoke('server.command', { id: server.id, command }); const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const responses = fresh(server.id, cursor).filter(line => !line.text.startsWith('> ') && match.test(line.text)); if (responses.length) return { command, responses };
      const rejected = fresh(server.id, cursor).find(line => /Unknown or incomplete command|An unknown error occurred/.test(line.text)); if (rejected) throw new Error(rejected.text);
      if (!app.runtime.isRunning(server.id)) throw new Error('Server exited while executing a probe.'); await sleep(50);
    }
    throw new Error(`Probe command was not acknowledged: ${command}`);
  };
  try {
    for (const source of sources) {
      const original = source.server, originalEula = await fingerprint(original.directory);
      const result: any = { name: original.modpackName || original.name, sourceId: original.id, sourceDirectory: original.directory, kind: original.kind, minecraftVersion: original.minecraftVersion, passed: false, startedAt: new Date().toISOString(), phase: 'clone' };
      report.cases.push(result); await persist(); console.log(`LIVE BACKUP ${result.name}`);
      const active: ServerRecord[] = [];
      try {
        const id = randomUUID(), directory = await safePath(runRoot, `servers/${id}`); await cloneRuntimeInstallation(original, directory);
        const port = await freePort(), worldName = `ember-backup-${id.slice(0, 8)}`;
        const server: ServerRecord = { ...original, id, directory, name: `Live backup ${result.name}`, port, minMemory: 512, maxMemory: original.modpackName ? 3072 : 2048, jvmArgs: [], eulaAccepted: false, runtimeVerified: false, status: 'awaiting-eula', error: undefined, createdAt: new Date().toISOString(), launch: { ...original.launch!, cwd: directory } };
        await writeProperties(directory, { 'server-ip': '127.0.0.1', 'server-port': String(port), 'level-name': worldName, 'online-mode': 'true', 'enable-rcon': 'false', 'enable-query': 'false', 'enable-status': 'true', 'view-distance': '2', 'simulation-distance': '2', 'spawn-chunk-radius': '0', 'pause-when-empty-seconds': '0', difficulty: 'easy' });
        store.put('server', id, server); active.push(server); result.server = { id, directory, port, worldName };
        await consent(); await app.invoke('server.action', { id, action: 'accept-eula' }); result.phase = 'start'; result.readiness = await start(server);
        const holder = `Backup_${id.slice(0, 8)}`, objective = `backup_${id.slice(0, 8)}`;
        if (server.kind === 'folia') {
          result.preparation = { reason: 'Folia has no supported live save-all. Establish a previously persisted marker before the live-file backup test.', command: await command(server, 'difficulty hard', /difficulty.*hard/i), stop: await stop(server) };
          result.preparation.restart = await start(server);
        } else {
          await command(server, `scoreboard objectives add ${objective} dummy`, new RegExp(`${objective}`));
          result.marker = await command(server, `scoreboard players set ${holder} ${objective} 314159`, /314159/);
        }
        result.seed = await command(server, 'seed', /Seed:/);
        result.phase = 'live-backup'; await persist();
        const beforePid = pid(id), cursor = sequence, began = Date.now(); let monitoring = true;
        const samples: any[] = [];
        const monitor = (async () => { while (monitoring) { const time = new Date().toISOString(); try { samples.push({ time, pid: pid(id), status: await queryStatus(port) }); } catch (error) { samples.push({ time, error: (error as Error).message }); } await sleep(200); } })();
        let backup;
        try { backup = await app.invoke('backup.create', { serverId: id, name: 'Real live runtime restore test' }); }
        finally { monitoring = false; await monitor; }
        const captureLogs = fresh(id, cursor);
        assert.ok(beforePid); assert.equal(pid(id), beforePid); assert.ok(app.runtime.isRunning(id)); assert.equal(store.server(id).status, 'running');
        assert.ok(samples.some(sample => sample.status), 'Protocol status must remain available during capture.'); assert.ok(samples.every(sample => sample.pid === beforePid));
        assert.ok(!captureLogs.some(line => /process exited|Requesting a graceful|Force stopping|^> (?:stop|end)(?:\s|$)/.test(line.text)), 'No backup-induced stop or restart is permitted.');
        assert.equal(backup.snapshot?.mode, server.kind === 'folia' ? 'live-files' : 'live-save');
        result.backup = { ...backup, elapsedMs: Date.now() - began, samePid: beforePid, samples, logs: captureLogs };
        await assert.rejects(fs.stat(path.join(directory, SNAPSHOT_RECOVERY_FILE)));
        if (server.kind !== 'folia') result.afterBackupMutation = await command(server, `scoreboard players set ${holder} ${objective} 271828`, /271828/);
        else result.afterBackupMutation = await command(server, 'difficulty easy', /difficulty.*easy/i);
        result.phase = 'restore-clone'; await persist();
        const restoredId = randomUUID(), restoredDirectory = await safePath(runRoot, `servers/${restoredId}`), restoredPort = await freePort();
        await extractZip(backup.path, restoredDirectory, { maxBytes: 128 * 1024 ** 3, maxEntries: 1_000_000 });
        const restored: ServerRecord = { ...store.server(id), id: restoredId, directory: restoredDirectory, name: `Restored ${result.name}`, port: restoredPort, status: 'awaiting-eula', eulaAccepted: false, runtimeVerified: false, launch: { ...server.launch!, cwd: restoredDirectory } };
        await writeProperties(restoredDirectory, { 'server-ip': '127.0.0.1', 'server-port': String(restoredPort) });
        store.put('server', restoredId, restored); active.push(restored); result.restored = { id: restoredId, directory: restoredDirectory, port: restoredPort };
        await consent(); await app.invoke('server.action', { id: restoredId, action: 'accept-eula' });
        result.restored.readiness = await start(restored);
        result.restored.marker = server.kind === 'folia' ? await command(restored, 'difficulty', /difficulty.*hard/i) : await command(restored, `scoreboard players list ${holder}`, new RegExp(`${objective}.*314159|314159.*${objective}`));
        result.restored.seed = await command(restored, 'seed', /Seed:/);
        const seedValue = (value: any) => value.responses[0].text.match(/Seed:\s*\[?(-?\d+)/i)?.[1]; assert.equal(seedValue(result.restored.seed), seedValue(result.seed));
        assert.equal(pid(id), beforePid, 'Original process stays online through restored clone startup.');
        result.restored.stop = await stop(restored); result.originalStop = await stop(server);
        assert.equal(await fingerprint(original.directory), originalEula); result.sourceEulaUnchanged = true; result.passed = true; result.phase = 'complete';
      } catch (error) { result.error = (error as Error).message; result.failureLogs = active.map(server => ({ id: server.id, logs: app.runtime.logs(server.id).slice(-100) })); }
      finally {
        for (const server of active) if (app.runtime.isRunning(server.id)) { try { await stop(server); } catch { await app.runtime.stop(server.id, true); result.forcedCleanup = true; } }
        result.completedAt = new Date().toISOString(); result.sourceEulaUnchanged = await fingerprint(original.directory) === originalEula; await persist(); console.log(JSON.stringify({ name: result.name, passed: result.passed, phase: result.phase, error: result.error }));
      }
    }
  } finally { await app.shutdown(); report.completedAt = new Date().toISOString(); report.passed = report.cases.every((item: any) => item.passed); await persist(); }
  console.log(JSON.stringify({ runRoot, passed: report.cases.filter((item: any) => item.passed).length, total: report.cases.length, resultsFile: file }, null, 2));
  if (!report.passed) process.exitCode = 1;
}
void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
