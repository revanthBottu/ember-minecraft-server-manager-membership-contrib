/** Explicit real Minecraft runtime matrix, excluded from the ordinary unit suite.
 * List only: node --import tsx tests/live-server-runtimes.ts --list
 * Run only AFTER explicit user consent has been recorded by the coordinator:
 *   .local/consent/minecraft-eula.json = {"accepted":true,"scope":"isolated-local-tests",...}
 * This script never creates that record. All mutable servers/databases/worlds stay in .local/runtime-live.
 * Console persistence probe: https://minecraft.wiki/w/Commands/scoreboard
 */
import assert from 'node:assert/strict';
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { safePath } from '../src/main/files/safety';
import { readProperties, writeProperties } from '../src/main/properties';
import { inspectJava } from '../src/main/runtime/java';
import { startupIndicator } from '../src/main/runtime/process';
import { portAvailable, queryStatus } from '../src/main/runtime/status';
import { renameWithRetry } from '../src/main/atomic-rename';
import type { AppEvent, LogLine, ServerRecord } from '../src/shared/types';

const LOCAL_ROOT = path.resolve('.local');
const CONSENT_RELATIVE = 'consent/minecraft-eula.json';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');
export interface RuntimeConsent { accepted: true; scope: 'isolated-local-tests'; file: string; sha256: string; acceptedAt?: string; }
export interface InstalledSource { server: ServerRecord; sourceRoot: string; marker: string; }
interface Options { list: boolean; sourceRoots: string[]; only: string[]; timeoutMs?: number; memoryMiB?: number; maxCases?: number; upstreamRuntimeOnly?: boolean; }

/** Pure consent-file validation; the executable always uses the fixed .local/consent path. */
export async function readRuntimeConsent(file: string): Promise<RuntimeConsent> {
  const checked = await safePath(path.dirname(file), path.basename(file));
  let bytes: Buffer;
  try {
    const stat = await fs.stat(checked);
    if (!stat.isFile() || stat.size > 16384) throw new Error('Consent record must be a small JSON file.');
    bytes = await fs.readFile(checked);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Minecraft runtime tests are blocked: explicit user EULA consent has not been recorded in .local/consent/minecraft-eula.json.');
    throw error;
  }
  const data = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  if (data.accepted !== true || data.scope !== 'isolated-local-tests') throw new Error('Minecraft runtime tests require accepted:true and scope:"isolated-local-tests" in the explicit user consent record.');
  return { accepted: true, scope: 'isolated-local-tests', file: checked, sha256: sha256(bytes), ...(typeof data.acceptedAt === 'string' ? { acceptedAt: data.acceptedAt } : {}) };
}
async function requireConsent() { return readRuntimeConsent(await safePath(LOCAL_ROOT, CONSENT_RELATIVE)); }
async function localPath(file: string) { return safePath(LOCAL_ROOT, relative(LOCAL_ROOT, path.resolve(file))); }

export async function discoverInstalledServers(sourceRoots: string[]): Promise<InstalledSource[]> {
  const found: InstalledSource[] = [];
  for (const requested of sourceRoots) {
    const sourceRoot = await localPath(requested);
    const servers = await safePath(sourceRoot, 'servers');
    let entries;
    try { entries = await fs.readdir(servers, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const marker = await safePath(servers, `${entry.name}/.ember-live-server.json`);
      let data: ServerRecord;
      try {
        if ((await fs.stat(marker)).size > 1024 * 1024) throw new Error(`Server marker exceeds the inspection limit: ${marker}`);
        data = JSON.parse(await fs.readFile(marker, 'utf8')) as ServerRecord;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (!data.launch || data.kind === 'velocity' || ['failed', 'installing', 'running', 'starting', 'stopping'].includes(data.status)) continue;
      const directory = await safePath(servers, entry.name);
      if (path.resolve(data.directory).toLowerCase() !== directory.toLowerCase() || path.resolve(data.launch.cwd).toLowerCase() !== directory.toLowerCase()) throw new Error(`Server marker refers outside its installation: ${marker}`);
      await localPath(data.launch.javaPath);
      found.push({ server: data, sourceRoot, marker });
    }
  }
  // Duplicate downloads of the same pack release do not constitute additional runtime coverage.
  const unique = new Map<string, InstalledSource>();
  for (const item of found.sort((a, b) => a.server.createdAt.localeCompare(b.server.createdAt))) {
    const s = item.server;
    const key = s.provider && s.projectId && s.versionId ? `${s.provider}:${s.projectId}:${s.versionId}` : s.directory.toLowerCase();
    unique.set(key, item);
  }
  const order: Record<string, number> = { vanilla: 0, paper: 1, fabric: 2, forge: 3, neoforge: 4, quilt: 5, purpur: 6, folia: 7, custom: 8 };
  return [...unique.values()].sort((a, b) => Number(!!a.server.modpackName) - Number(!!b.server.modpackName) || (order[a.server.kind] ?? 99) - (order[b.server.kind] ?? 99) || a.server.minecraftVersion.localeCompare(b.server.minecraftVersion, undefined, { numeric: true }) || a.server.name.localeCompare(b.server.name));
}

const excludedDirectories = new Set(['world', 'world_nether', 'world_the_end', 'playerdata', 'players', 'advancements', 'stats', 'region', 'entities', 'poi', 'dim-1', 'dim1', 'logs', 'crash-reports', 'backups']);
const excludedFiles = new Set(['eula.txt', 'level.dat', 'level.dat_old', 'session.lock', 'uid.dat', 'usercache.json', 'usernamecache.json', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json']);
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);

/** Copies installed artifacts only. Never accepts an EULA, starts a child, or copies a world/player record. */
export async function cloneRuntimeInstallation(source: ServerRecord, destination: string, checkInterrupted: () => void = () => {}): Promise<void> {
  const sourceRoot = await localPath(source.directory);
  const target = await localPath(destination);
  const withinSource = path.relative(sourceRoot, target);
  if (!withinSource || (!withinSource.startsWith(`..${path.sep}`) && withinSource !== '..' && !path.isAbsolute(withinSource)) || !source.launch) throw new Error('A distinct isolated destination outside the source and an installed launch command are required.');
  const properties = await readProperties(sourceRoot);
  const worldName = (properties['level-name'] || 'world').toLowerCase();
  let count = 0, bytes = 0;
  await fs.mkdir(target, { recursive: false });
  const walk = async (part = ''): Promise<void> => {
    for (const entry of await fs.readdir(await safePath(sourceRoot, part), { withFileTypes: true })) {
      checkInterrupted();
      if (++count > 200000) throw new Error('Runtime clone exceeds 200,000 files/directories.');
      const name = entry.name.toLowerCase();
      if (entry.isSymbolicLink() || name.startsWith('.ember') || excludedDirectories.has(name) || excludedFiles.has(name) || (!part && name === worldName)) continue;
      const child = part ? `${part}/${entry.name}` : entry.name;
      const from = await safePath(sourceRoot, child), to = await safePath(target, child);
      if (entry.isDirectory()) {
        if (await exists(path.join(from, 'level.dat')) || await exists(path.join(from, 'level.dat_old'))) continue;
        await fs.mkdir(to); await walk(child);
      } else if (entry.isFile()) {
        bytes += (await fs.stat(from)).size;
        if (bytes > 32 * 1024 ** 3) throw new Error('Runtime clone exceeds the 32 GiB per-instance limit.');
        await fs.copyFile(from, to, constants.COPYFILE_EXCL);
      }
    }
  };
  await walk();
  const originalPath = sourceRoot.toLowerCase().replaceAll('\\', '/');
  for (const argument of source.launch.args) {
    if (argument.toLowerCase().replaceAll('\\', '/').includes(originalPath)) throw new Error('An installed launch argument references the source instance. Refusing isolated execution.');
    if (argument.startsWith('@')) {
      const argumentFile = await safePath(target, argument.slice(1));
      if ((await fs.stat(argumentFile)).size > 1024 * 1024) throw new Error('Launch argument file exceeds the inspection limit.');
      const text = await fs.readFile(argumentFile, 'utf8');
      if (text.toLowerCase().replaceAll('\\', '/').includes(originalPath)) throw new Error('An argument file references the source instance. Refusing isolated execution.');
    }
  }
}

function parseOptions(args: string[]): Options {
  const options: Options = { list: false, sourceRoots: [path.join(LOCAL_ROOT, 'install-live'), path.join(LOCAL_ROOT, 'live-pack-matrix'), path.join(LOCAL_ROOT, 'live-catalog-mods')], only: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--list') options.list = true;
    else if (arg === '--upstream-runtime-only') options.upstreamRuntimeOnly = true;
    else if (arg === '--source-root') options.sourceRoots.push(path.resolve(args[++index] || ''));
    else if (arg === '--only') options.only.push((args[++index] || '').toLowerCase());
    else if (arg === '--timeout-seconds') options.timeoutMs = Number(args[++index]) * 1000;
    else if (arg === '--memory-mib') options.memoryMiB = Number(args[++index]);
    else if (arg === '--max-cases') options.maxCases = Number(args[++index]);
    else throw new Error(`Unknown runtime-test option: ${arg}`);
  }
  if (options.timeoutMs !== undefined && (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 10000 || options.timeoutMs > 1800000)) throw new Error('Timeout must be 10–1800 seconds.');
  if (options.memoryMiB !== undefined && (!Number.isInteger(options.memoryMiB) || options.memoryMiB < 512 || options.memoryMiB > Math.floor(os.totalmem() / 1024 ** 2) - 2048)) throw new Error('Memory must leave at least 2 GiB for the operating system.');
  if (options.maxCases !== undefined && (!Number.isInteger(options.maxCases) || options.maxCases < 1)) throw new Error('max-cases must be a positive integer.');
  if (options.only.some(value => !value)) throw new Error('--only requires a nonempty name, pack, or id substring.');
  return options;
}

async function sourceEulaFingerprint(directory: string): Promise<string> {
  try { return sha256(await fs.readFile(await safePath(directory, 'eula.txt'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error; }
}
async function worldEvidence(server: ServerRecord, worldName: string, holder?: string, objective?: string) {
  const world = await safePath(server.directory, worldName);
  const level = await safePath(world, 'level.dat');
  const levelData = await fs.readFile(level);
  assert.ok(levelData.length > 32, 'Minecraft must save a nonempty level.dat.');
  const scoreboards: { path: string; bytes: number; sha256: string }[] = [];
  if (!holder || !objective) return { directory: world, levelDatBytes: levelData.length, levelDatSha256: sha256(levelData), scoreboards };
  const inspect = async (part = '', depth = 0): Promise<void> => {
    if (depth > 5) return;
    for (const entry of await fs.readdir(await safePath(world, part), { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ['region', 'entities', 'poi', 'playerdata', 'advancements', 'stats'].includes(entry.name.toLowerCase())) continue;
      const child = part ? `${part}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { await inspect(child, depth + 1); continue; }
      if (entry.name !== 'scoreboard.dat') continue;
      const file = await safePath(world, child);
      assert.ok((await fs.stat(file)).size < 8 * 1024 * 1024, 'Scoreboard evidence exceeded its inspection limit.');
      const bytes = await fs.readFile(file);
      const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }) : bytes;
      if (decoded.includes(Buffer.from(holder)) && decoded.includes(Buffer.from(objective))) scoreboards.push({ path: relative(server.directory, file), bytes: bytes.length, sha256: sha256(bytes) });
    }
  };
  await inspect();
  assert.ok(scoreboards.length, 'The saved world must contain the scoreboard probe in its actual scoreboard.dat.');
  return { directory: world, levelDatBytes: levelData.length, levelDatSha256: sha256(levelData), scoreboards };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  // Consent is checked before creating any mutable test state. --list is strictly read-only.
  const consent = options.list ? undefined : await requireConsent();
  let sources = await discoverInstalledServers([...new Set(options.sourceRoots)]);
  if (options.only.length) sources = sources.filter(item => options.only.some(value => `${item.server.id} ${item.server.name} ${item.server.modpackName || ''} ${item.server.kind} ${item.server.minecraftVersion} ${path.basename(item.sourceRoot)}`.toLowerCase().includes(value)));
  if (options.maxCases) sources = sources.slice(0, options.maxCases);
  if (options.list) {
    console.log(JSON.stringify(sources.map(({ server: s, sourceRoot }) => ({ id: s.id, name: s.name, pack: s.modpackName, provider: s.provider, kind: s.kind, minecraftVersion: s.minecraftVersion, java: s.javaVersion, sourceRoot, directory: s.directory })), null, 2));
    return;
  }
  if (!sources.length) throw new Error('No installed server markers matched the requested runtime matrix.');
  const runId = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`;
  const parent = await safePath(LOCAL_ROOT, options.upstreamRuntimeOnly ? 'upstream-runtime-live' : 'runtime-live'); await fs.mkdir(parent, { recursive: true });
  const runRoot = await safePath(parent, runId); await fs.mkdir(runRoot);
  const store = await Store.open(runRoot);
  store.put('settings', 'app', { storagePath: runRoot, backupIntervalHours: 0 });
  const events = new Map<string, { sequence: number; line: LogLine }[]>(); let sequence = 0, interrupted = false;
  const checkInterrupted = () => { if (interrupted) throw new Error('Runtime test matrix was interrupted.'); };
  const handleSignal = () => { interrupted = true; };
  process.once('SIGINT', handleSignal); process.once('SIGTERM', handleSignal);
  const emit = (event: AppEvent) => {
    if (event.type !== 'log') return;
    const list = events.get(event.data.serverId) ?? [];
    list.push({ sequence: ++sequence, line: event.data }); if (list.length > 20000) list.splice(0, list.length - 20000);
    events.set(event.data.serverId, list);
    if (startupIndicator(event.data.text, 'vanilla') || /process exited|Runtime verified|Requesting a graceful|Force stopping/.test(event.data.text)) console.log(`[${event.data.serverId.slice(0, 8)}] ${event.data.text}`);
  };
  const desktop: DesktopActions = { pickFile: async () => null, openExternal: async () => {}, openFolder: async () => {}, exportFile: async file => file, getKey: () => undefined, setKey: () => {} };
  const app = new AppService(runRoot, store, emit, desktop); await app.initialize();
  const report: Record<string, any> = { schemaVersion: 1, runId, runRoot, startedAt: new Date().toISOString(), consent, requestedCases: sources.length, mode: options.upstreamRuntimeOnly ? 'isolated-upstream-runtime-only' : 'app-service-lifecycle', compatibilityGateTested: !options.upstreamRuntimeOnly, cases: [] };
  const resultsFile = path.join(runRoot, 'results.json');
  const persist = async () => { const temporary = `${resultsFile}.tmp`; await fs.writeFile(temporary, JSON.stringify(report, null, 2)); await renameWithRetry(temporary, resultsFile); };
  const fresh = (id: string, cursor: number) => (events.get(id) ?? []).filter(event => event.sequence > cursor).map(event => event.line);
  async function waitForReady(server: ServerRecord, cursor: number, timeout: number) {
    const began = Date.now(); let incompleteStatusSince: number | undefined;
    while (Date.now() - began < timeout) {
      checkInterrupted();
      const current = store.server(server.id);
      if (current.status === 'running' && current.runtimeVerified) {
        const marker = fresh(server.id, cursor).find(line => startupIndicator(line.text, server.kind));
        assert.ok(marker, 'A fresh genuine startup-completion marker is required.');
        const status = await queryStatus(server.port);
        if (status.version && status.players) return { durationMs: Date.now() - began, marker, status };
        // Older Forge can advertise its version before the first player-count snapshot.
        incompleteStatusSince ??= Date.now();
        if (Date.now() - incompleteStatusSince > 10000) throw new Error(`Minecraft status fields stayed incomplete after readiness: ${JSON.stringify(status)}`);
      }
      if (['crashed', 'stopped', 'failed'].includes(current.status)) throw new Error(current.error || 'Server exited before runtime verification.');
      await sleep(200);
    }
    throw new Error(`Minecraft did not reach verified readiness within ${timeout / 1000} seconds.`);
  }
  async function command(server: ServerRecord, text: string, matches: (line: string) => boolean) {
    const cursor = sequence;
    await app.invoke('server.command', { id: server.id, command: text });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      checkInterrupted();
      const lines = fresh(server.id, cursor).filter(line => !line.text.startsWith('> ') && matches(line.text));
      if (lines.length) return { command: text, responses: lines };
      const rejected = fresh(server.id, cursor).find(line => /Unknown or incomplete command|An unknown error occurred while attempting to perform this command|Couldn't process command:/i.test(line.text));
      if (rejected) throw new Error(`Console rejected ${text}: ${rejected.text}`);
      if (!app.runtime.isRunning(server.id)) throw new Error(`Server exited while executing ${text}.`);
      await sleep(100);
    }
    throw new Error(`No genuine console response confirmed command: ${text}`);
  }
  async function gracefulStop(server: ServerRecord) {
    const cursor = sequence;
    await app.invoke('server.action', { id: server.id, action: 'stop' });
    const exit = fresh(server.id, cursor).find(line => /Server process exited with code 0\./.test(line.text));
    assert.ok(exit, 'A clean actual child exit with code 0 is required.');
    assert.equal(app.runtime.isRunning(server.id), false);
    assert.equal(store.server(server.id).status, 'stopped');
    assert.equal(await portAvailable(server.port), true, 'The server port must be released after shutdown.');
    return { exit, portReleased: true };
  }
  try {
    await persist();
    for (const source of sources) {
      checkInterrupted(); await requireConsent();
      const began = Date.now(); const original = source.server;
      const sourceEula = await sourceEulaFingerprint(original.directory);
      const id = randomUUID(); const directory = await safePath(runRoot, `servers/${id}`);
      const result: Record<string, any> = { sourceId: original.id, sourceDirectory: original.directory, name: original.modpackName || original.name, provider: original.provider, kind: original.kind, minecraftVersion: original.minecraftVersion, loaderVersion: original.loaderVersion, serverId: id, directory, passed: false, phase: 'cloning', startedAt: new Date().toISOString(), compatibilityGateTested: !options.upstreamRuntimeOnly };
      report.cases.push(result); await persist();
      console.log(`RUNTIME ${result.name} (${original.kind} ${original.minecraftVersion})`);
      let server: ServerRecord | undefined;
      try {
        await cloneRuntimeInstallation(original, directory, checkInterrupted);
        const java = await inspectJava(original.launch!.javaPath); result.java = java;
        if (original.javaVersion !== undefined) assert.equal(java.major, original.javaVersion, 'Managed Java must match the installed runtime requirement.');
        let port = 27000; while (store.servers().some(record => record.port === port) || !await portAvailable(port)) { if (++port > 65000) throw new Error('No isolated test port is available.'); }
        const desiredMemory = options.memoryMiB ?? (original.modpackName ? (/All the Mods/i.test(original.modpackName) ? 8192 : 6144) : Math.max(original.maxMemory, 2048));
        const maxMemory = Math.min(desiredMemory, Math.floor(os.totalmem() / 1024 ** 2) - 2048);
        assert.ok(maxMemory >= 512, 'Insufficient memory for an isolated runtime test.');
        const worldName = `ember-runtime-${id.slice(0, 8)}`;
        server = { ...original, id, directory, name: `Runtime ${result.name}`, port, minMemory: 512, maxMemory, status: 'awaiting-eula', eulaAccepted: false, runtimeVerified: false, createdAt: new Date().toISOString(), lastPlayed: undefined, error: undefined, jvmArgs: [], launch: { ...original.launch!, cwd: directory } };
        await writeProperties(directory, { 'server-ip': '127.0.0.1', 'server-port': String(port), 'level-name': worldName, 'online-mode': 'true', 'enable-rcon': 'false', 'enable-query': 'false', 'enable-status': 'true', 'view-distance': '2', 'simulation-distance': '2', 'spawn-chunk-radius': '0', 'pause-when-empty-seconds': '0', 'motd': 'Ember isolated runtime test', ...(server.kind === 'folia' ? { difficulty: 'easy' } : {}) });
        store.put('server', id, server);
        await fs.writeFile(await safePath(directory, '.ember-live-server.json'), JSON.stringify(server, null, 2));
        result.port = port; result.maxMemory = maxMemory; result.worldName = worldName;
        result.phase = 'accepting-consented-eula'; await persist();
        await requireConsent(); checkInterrupted();
        await app.invoke('server.action', { id, action: 'accept-eula' });
        result.eulaAcceptedInCloneOnly = true;
        result.phase = 'first-start'; await persist();
        await requireConsent(); checkInterrupted();
        let cursor = sequence;
        if (options.upstreamRuntimeOnly) await app.runtime.start(store.server(id));
        else await app.invoke('server.action', { id, action: 'start' });
        const timeout = options.timeoutMs ?? (original.modpackName ? 15 * 60_000 : 5 * 60_000);
        result.firstReadiness = await waitForReady(server, cursor, timeout); await persist();
        const objective = `ember_${id.slice(0, 8)}`, holder = `Probe_${id.slice(0, 8)}`, value = 314159;
        result.commands = [];
        result.commands.push(await command(server, 'list', text => /players? online|online players?/i.test(text)));
        const seed = await command(server, 'seed', text => /\bSeed:\s*\[?-?\d+/i.test(text)); result.commands.push(seed);
        result.seed = seed.responses[0].text.match(/\bSeed:\s*\[?(-?\d+)/i)![1];
        const folia = server.kind === 'folia';
        if (folia) {
          result.persistenceProbe = 'difficulty and world seed';
          result.limitations = ['Folia intentionally disables scoreboard and save-all; persistence is checked after its graceful save-on-stop. https://docs.papermc.io/folia/faq/'];
          result.commands.push(await command(server, 'difficulty hard', text => /difficulty.*hard/i.test(text)));
        } else {
          result.persistenceProbe = 'scoreboard and world seed';
          result.commands.push(await command(server, `scoreboard objectives add ${objective} dummy`, text => text.includes(objective) && /added|created/i.test(text)));
          result.commands.push(await command(server, `scoreboard players set ${holder} ${objective} ${value}`, text => text.includes(String(value)) && text.includes(objective)));
          // MC-106551 affects the synchronous flush command in legacy Minecraft.
          // Normal save plus the subsequent clean stop/restart still verifies durable world data.
          const legacy = /^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(server.minecraftVersion);
          result.commands.push(await command(server, legacy ? 'save-all' : 'save-all flush', text => /saved (?:the )?(?:game|world|all)|save complete/i.test(text)));
        }
        result.phase = 'first-stop'; await persist();
        result.firstStop = await gracefulStop(server);
        result.savedWorld = await worldEvidence(server, worldName, folia ? undefined : holder, folia ? undefined : objective); await persist();
        result.phase = 'restart'; await persist();
        await requireConsent(); checkInterrupted(); cursor = sequence;
        if (options.upstreamRuntimeOnly) await app.runtime.start(store.server(id));
        else await app.invoke('server.action', { id, action: 'start' });
        result.restartReadiness = await waitForReady(server, cursor, timeout);
        const restored = folia ? await command(server, 'difficulty', text => /difficulty.*hard/i.test(text)) : await command(server, `scoreboard players list ${holder}`, text => text.includes(objective) && text.includes(String(value)));
        result.commands.push(restored);
        const restoredSeed = await command(server, 'seed', text => /\bSeed:\s*\[?-?\d+/i.test(text)); result.commands.push(restoredSeed);
        assert.equal(restoredSeed.responses[0].text.match(/\bSeed:\s*\[?(-?\d+)/i)![1], result.seed, 'World seed must persist across restart.');
        if (folia) result.savedDifficultyRestored = { value: 'hard', response: restored.responses };
        else result.savedScoreRestored = { holder, objective, value, response: restored.responses };
        result.phase = 'second-stop'; await persist();
        result.secondStop = await gracefulStop(server);
        result.restartedWorld = await worldEvidence(server, worldName, folia ? undefined : holder, folia ? undefined : objective);
        assert.equal(await sourceEulaFingerprint(original.directory), sourceEula, 'The source installation EULA must remain unchanged.');
        result.sourceEulaUnchanged = true; result.runtimeVerified = store.server(id).runtimeVerified;
        result.passed = true; result.phase = 'complete';
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
        result.failureLogs = app.runtime.logs(id).slice(-100);
        if (server && app.runtime.isRunning(id)) {
          try { result.failureCleanup = await gracefulStop(server); }
          catch (stopError) {
            result.stopError = (stopError as Error).message;
            await app.runtime.stop(id, true); result.forcedCleanup = true;
          }
        }
        result.sourceEulaUnchanged = (await sourceEulaFingerprint(original.directory)) === sourceEula;
      } finally {
        result.durationMs = Date.now() - began;
        result.logFiles = await fs.readdir(path.join(directory, '.ember', 'logs')).then(names => names.filter(name => name.endsWith('.log')).map(name => path.join(directory, '.ember', 'logs', name)), () => []);
        await persist();
        console.log(JSON.stringify({ name: result.name, passed: result.passed, phase: result.phase, error: result.error, durationMs: result.durationMs }));
      }
      if (app.runtime.isRunning(id)) throw new Error('A failed test process could not be stopped; no further servers will be launched.');
    }
  } finally {
    await app.shutdown();
    process.removeListener('SIGINT', handleSignal); process.removeListener('SIGTERM', handleSignal);
    report.completedAt = new Date().toISOString(); report.passed = report.cases.length === sources.length && report.cases.every((item: any) => item.passed);
    report.interrupted = interrupted;
    const reopened = await Store.open(runRoot);
    try { report.persistedStates = reopened.servers().map(s => ({ id: s.id, status: s.status, runtimeVerified: s.runtimeVerified, eulaAccepted: s.eulaAccepted })); }
    finally { reopened.close(); }
    await persist();
  }
  console.log(JSON.stringify({ runRoot, resultsFile, passed: report.cases.filter((item: any) => item.passed).length, total: report.cases.length, allPassed: report.passed }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
