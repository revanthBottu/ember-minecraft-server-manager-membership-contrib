import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs, createWriteStream, type WriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import pidusage from 'pidusage';
import type { ProcessOptions, RuntimeService } from '../contracts';
import type { LogLine, ServerRecord, ServerStats } from '../../shared/types';
import { javaEnvironment, killJavaTree } from './java';
import { portAvailable, queryStatus, type MinecraftStatus } from './status';
import { safePath } from '../files/safety';
import { diagnose } from '../diagnostics';

interface Running {
  process: ChildProcessWithoutNullStreams; server: ServerRecord; started: number; stopping: boolean;
  forced: boolean; exitResult?: { code: number | null; signal: NodeJS.Signals | null };
  gracefulStop?: Promise<void>; shutdownError?: string;
  readyMarker: boolean; verified: boolean; verifying: boolean; output: WriteStream;
  timer?: ReturnType<typeof setInterval>; startupTimer?: ReturnType<typeof setTimeout>;
  stats?: ServerStats; exit: Promise<void>; close: () => void;
  sequence: number; listeners: Set<(text: string, sequence: number) => void>; snapshotActive: boolean;
}
export const SNAPSHOT_RECOVERY_FILE = '.ember/live-snapshot-recovery.json';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
export function startupIndicator(text: string, kind: ServerRecord['kind']): boolean {
  return /\bDone \([\d.,]+s\)!/i.test(text) || (kind === 'velocity' && /Done \([\d.,]+s\)!/i.test(text));
}
export class ProcessManager implements RuntimeService {
  private readonly options: ProcessOptions;
  private running = new Map<string, Running>();
  private starting = new Set<string>();
  private startingPorts = new Set<number>();
  private shuttingDown = false;
  private history = new Map<string, LogLine[]>();
  private readonly spawnProcess: typeof spawn;
  private readonly snapshotCommandTimeoutMs: number;
  private snapshots = new Set<Promise<unknown>>();
  constructor(options: ProcessOptions & { spawnProcess?: typeof spawn; snapshotCommandTimeoutMs?: number }) { this.options = options; this.spawnProcess = options.spawnProcess ?? spawn; this.snapshotCommandTimeoutMs = options.snapshotCommandTimeoutMs ?? 120_000; }
  isRunning(id: string): boolean { return this.running.has(id) || this.starting.has(id); }
  logs(id: string): LogLine[] { return [...(this.history.get(id) ?? [])]; }
  stats(id: string): ServerStats | undefined { const stats = this.running.get(id)?.stats; return stats ? { ...stats } : undefined; }
  private log(id: string, text: string, level?: LogLine['level'], childOutput = false) {
    const clean = stripAnsi(text).slice(0, 65536);
    const line: LogLine = { serverId: id, time: new Date().toISOString(), level: level ?? (/\b(ERROR|FATAL|Exception)\b/i.test(clean) ? 'error' : /\bWARN(?:ING)?\b/i.test(clean) ? 'warn' : 'info'), text: clean };
    const lines = this.history.get(id) ?? []; lines.push(line); if (lines.length > 5000) lines.splice(0, lines.length - 5000); this.history.set(id, lines);
    this.running.get(id)?.output.write(`${line.time} ${line.text}\n`); this.options.emit({ type: 'log', data: line });
    const running = this.running.get(id);
    if (running && childOutput) { const sequence = ++running.sequence; for (const listener of [...running.listeners]) listener(clean, sequence); }
  }
  async start(server: ServerRecord): Promise<void> {
    if (this.shuttingDown) throw new Error('The application is shutting down. Server starts are disabled.');
    if (this.isRunning(server.id)) throw new Error('This server is already starting or running.');
    if (server.kind !== 'velocity' && !server.eulaAccepted) throw new Error('Read and explicitly accept the Minecraft EULA before starting this server.');
    if (!server.launch) throw new Error('Server installation has no validated launch command. Retry the installation.');
    if (['installing', 'failed'].includes(server.status)) throw new Error('This server installation is not complete.');
    if (!Number.isInteger(server.port) || server.port < 1024 || server.port > 65535) throw new Error('Choose a server port from 1024 to 65535.');
    if (!Number.isInteger(server.minMemory) || !Number.isInteger(server.maxMemory) || server.minMemory < 256 || server.maxMemory < server.minMemory || server.maxMemory > Math.floor(os.totalmem() / 1024 ** 2) - 512) throw new Error('Memory allocation is invalid or leaves too little memory for the operating system.');
    if (path.resolve(server.launch.cwd) !== path.resolve(server.directory)) throw new Error('Launch working directory must equal the managed server directory.');
    if (server.jvmArgs.some(arg => /[\r\n\0]/.test(arg) || /^-X[mns]x|^-Xms|^-jar$|^@|^-cp$|^-classpath$|^--class-path$|^-javaagent|^-agentlib|^-agentpath/i.test(arg))) throw new Error('Unsafe or conflicting JVM arguments.');
    if (this.startingPorts.has(server.port) || [...this.running.values()].some(item => item.server.port === server.port)) throw new Error(`Port ${server.port} is already in use. Choose another server port.`);
    this.starting.add(server.id);
    this.startingPorts.add(server.port);
    try {
      if(server.kind !== 'velocity'){
        const eula = await fs.readFile(await safePath(server.directory, 'eula.txt'), 'utf8').catch(() => '');
        if (!/^\s*eula\s*=\s*true\s*$/im.test(eula)) throw new Error('EULA acceptance has not been written to this server. Accept it in Ember first.');
      }
      if ([...this.running.values()].some(item => item.server.port === server.port) || !await portAvailable(server.port)) throw new Error(`Port ${server.port} is already in use. Choose another server port.`);
      await fs.access(server.launch.javaPath);
      const logDirectory = await safePath(server.directory, '.ember/logs'); await fs.mkdir(logDirectory, { recursive: true });
      await safePath(server.directory, '.ember/logs');
      if (this.shuttingDown) throw new Error('The application is shutting down. Server starts are disabled.');
      const output = createWriteStream(path.join(logDirectory, `${new Date().toISOString().replaceAll(':', '-')}.log`), { flags: 'wx' });
      output.on('error', () => { /* Console display stays available if the disk becomes full. */ });
      const args = [`-Xms${server.minMemory}M`, `-Xmx${server.maxMemory}M`, ...server.jvmArgs, ...server.launch.args];
      const child = this.spawnProcess(server.launch.javaPath, args, { cwd: server.directory, env: javaEnvironment(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
      child.stdin.on('error', error => this.log(server.id, `Console input closed: ${error.message}`, 'warn'));
      let close!: () => void; const exit = new Promise<void>(resolve => { close = resolve; });
      const running: Running = { process: child, server, started: Date.now(), stopping: false, forced: false, readyMarker: false, verified: false, verifying: false, output, exit, close, sequence: 0, listeners: new Set(), snapshotActive: false };
      this.running.set(server.id, running); this.options.onStatus(server.id, 'starting');
      this.log(server.id, `Starting ${server.kind} ${server.minecraftVersion} with ${server.maxMemory} MiB maximum heap. Waiting for ${server.kind === 'velocity' ? 'proxy' : 'Minecraft'} readiness.`);
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8'); let pending = '';
        stream.on('data', (data: string) => {
          pending += data;
          const lines = pending.split(/\r?\n|\r/); pending = lines.pop() ?? '';
          if (pending.length > 65536) { lines.push(pending.slice(0, 65536)); pending = ''; }
          for (const line of lines) if (line) { this.log(server.id, line, undefined, true); if (startupIndicator(stripAnsi(line), server.kind)) { running.readyMarker = true; void this.verify(running); } }
        });
        stream.on('end', () => { if (pending) this.log(server.id, pending, undefined, true); });
      }
      child.on('error', error => this.log(server.id, `Process error: ${error.message}`, 'error'));
      child.once('close', (code, signal) => {
        running.exitResult = { code, signal };
        if (running.timer) clearInterval(running.timer); if (running.startupTimer) clearTimeout(running.startupTimer);
        const outcome = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
        const premature = !running.stopping && !running.verified;
        const failed = !running.forced && (premature || code !== 0);
        let failure: string | undefined;
        if (premature) {
          // Mods can catch startup exceptions and return zero. The exit code
          // alone cannot distinguish a successful run from failed startup.
          const missing = running.readyMarker ? 'answering the Minecraft status check' : 'reporting startup completion';
          const recent = running.sequence ? this.history.get(server.id)?.slice(-Math.min(500, running.sequence)) : undefined;
          const hint = recent && diagnose(recent)[0]?.title;
          failure = `Server process exited with ${outcome} before ${missing}. ${hint ? hint + '. ' : ''}Review the console and diagnostics.`;
        } else if (failed && running.stopping) {
          running.shutdownError = failure = `Server process exited with ${outcome} during shutdown. Check the console before restarting.`;
        } else if (failed) failure = `Server process exited with ${outcome}. Review the console and diagnostics.`;
        this.log(server.id, failure ?? `Server process exited with ${outcome}.`, failed ? 'error' : 'info');
        running.output.end(); this.running.delete(server.id); running.close();
        // A failed manual stop must never trigger automatic crash recovery.
        this.options.onStatus(server.id, failed && !running.stopping ? 'crashed' : 'stopped', failure);
      });
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      running.timer = setInterval(() => { void this.sample(running); if (running.readyMarker && !running.verified) void this.verify(running); }, 2500); running.timer.unref();
      running.startupTimer = setTimeout(() => { if (!running.verified) this.log(server.id, 'Startup is taking longer than expected. No successful readiness check has passed; inspect the console for missing dependencies or networking configuration.', 'warn'); }, 10 * 60_000); running.startupTimer.unref();
    } finally { this.starting.delete(server.id); this.startingPorts.delete(server.port); }
  }
  private async verify(running: Running) {
    if (running.verifying || running.verified || running.stopping || this.running.get(running.server.id) !== running) return;
    running.verifying = true;
    try {
      const status = await queryStatus(running.server.port);
      if (this.running.get(running.server.id) !== running || running.stopping) return;
      running.verified = true; this.options.onVerified(running.server.id); this.options.onStatus(running.server.id, 'running');
      this.log(running.server.id, 'Runtime verified: successful startup marker and Minecraft protocol status response.');
      this.applyPlayers(running, status);
    } catch { /* The socket may appear a little after the startup marker; the next sample retries. */ }
    finally { running.verifying = false; }
  }
  private applyPlayers(running: Running, status: MinecraftStatus) {
    if (running.stats && status.players) { running.stats.players = status.players.online; running.stats.maxPlayers = status.players.max; }
  }
  private async sample(running: Running) {
    if (!running.process.pid || this.running.get(running.server.id) !== running) return;
    try {
      const usage = await pidusage(running.process.pid);
      if (this.running.get(running.server.id) !== running) return;
      running.stats = { serverId: running.server.id, cpu: usage.cpu, memory: usage.memory, uptime: Math.floor((Date.now() - running.started) / 1000), players: running.stats?.players, maxPlayers: running.stats?.maxPlayers };
      if (running.verified && !running.stopping) await queryStatus(running.server.port).then(status => this.applyPlayers(running, status)).catch(() => {});
      if (this.running.get(running.server.id) !== running) return;
      this.options.emit({ type: 'stats', data: { ...running.stats } });
    } catch { /* Process counters can be unavailable on an OS; do not fabricate them. */ }
  }
  command(id: string, command: string): void {
    const running = this.running.get(id); if (!running) throw new Error('Server is not running.');
    if (!command.trim() || command.length > 4096 || /[\r\n\0]/.test(command)) throw new Error('Enter one valid console command.');
    if (running.stopping) throw new Error('Server is stopping.');
    if (running.snapshotActive && /(?:^|\s)(?:\/?(?:minecraft:|bukkit:)?(?:save-on|save-off|save-all|stop|end|restart|reload))(?:\s|$)/i.test(command)) throw new Error('A live backup is staging files. Wait before sending save, reload or stop commands.');
    if (/^\/?(?:stop|end)\s*$/i.test(command)) { void this.stop(id).catch(error => this.log(id, error.message, 'error')); return; }
    running.process.stdin.write(`${command.replace(/^\//, '')}\n`); this.log(id, `> ${command}`);
  }
  async stop(id: string, force = false): Promise<void> {
    const running = this.running.get(id); if (!running) { if (this.starting.has(id)) throw new Error('Wait for the process to finish starting.'); return; }
    if (running.snapshotActive && !force && !this.shuttingDown) throw new Error('A live backup is staging files. Wait for it to finish before stopping the server.');
    if (force) return this.requestStop(running, true);
    if (running.gracefulStop) return running.gracefulStop;
    running.gracefulStop = this.requestStop(running, false);
    try { await running.gracefulStop; }
    finally { running.gracefulStop = undefined; }
  }
  private async requestStop(running: Running, force: boolean): Promise<void> {
    const id = running.server.id;
    if (!running.stopping) { running.stopping = true; this.options.onStatus(id, 'stopping'); }
    if (force) { running.forced = true; this.log(id, running.server.kind === 'velocity' ? 'Force stopping the proxy.' : 'Force stopping the server. Unsaved world changes may be lost.', 'warn'); await killJavaTree(running.process); }
    else { this.log(id, running.server.kind === 'velocity' ? 'Requesting a graceful proxy shutdown.' : 'Requesting a graceful stop and world save.'); running.process.stdin.write(running.server.kind === 'velocity' ? 'end\n' : 'stop\n'); }
    // Large modded worlds can spend over a minute flushing freshly generated
    // dimensions. Give the server time to finish writing them before timing out.
    const seconds = force || running.server.kind === 'velocity' ? 45 : 120;
    const warning = seconds > 45 ? setTimeout(() => {
      if (!running.forced && this.running.get(id) === running) this.log(id, 'Still waiting for shutdown. Large worlds may take several minutes to save.', 'warn');
    }, 45_000) : undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([running.exit, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Server did not stop within ${seconds} seconds. ${force ? 'Check the process in Task Manager.' : 'Wait for shutdown or use Force Stop if necessary.'}`)), seconds * 1000);
      })]);
      if (running.shutdownError) throw new Error(running.shutdownError);
    } finally { clearTimeout(timeout); clearTimeout(warning); }
  }
  private assertSnapshotChild(running: Running, allowShutdown = false) {
    if (this.running.get(running.server.id) !== running || running.exitResult || running.stopping || running.process.stdin.destroyed) throw new Error('Live backup cancelled because the server process changed or stopped.');
    if (this.shuttingDown && !allowShutdown) throw new Error('Live backup cancelled because the application is shutting down.');
  }
  private acknowledged(running: Running, command: string, success: RegExp, allowShutdown = false): Promise<string> {
    this.assertSnapshotChild(running, allowShutdown);
    const after = running.sequence;
    return new Promise<string>((resolve, reject) => {
      let finished = false;
      const finish = (error?: Error, text?: string) => {
        if (finished) return; finished = true; clearTimeout(timeout); running.listeners.delete(listener);
        running.process.removeListener('close', onExit);
        if (error) reject(error); else resolve(text!);
      };
      const listener = (text: string, sequence: number) => {
        if (sequence <= after) return;
        try { this.assertSnapshotChild(running, allowShutdown); } catch (error) { finish(error as Error); return; }
        // Minecraft's timestamp/thread/logger prefix is transport framing. Player chat,
        // plugin text and echoed commands remain in the body and cannot match exact replies.
        const framing = /^(?:\[[^\]\r\n]+\]\s*)+:\s*/.exec(text)?.[0] ?? '';
        const message = text.slice(framing.length);
        // Vanilla 26.4 wraps command feedback in "System chat: ". Unwrap only
        // the server thread's log envelope, never a player or plugin message.
        const body = /\[Server thread\/INFO\]/i.test(framing)
          ? message.replace(/^System chat:\s+/i, '') : message;
        if (success.test(body)) finish(undefined, body);
        else if (!/^(?:<|\[|>)/.test(body) && /Unknown (?:or incomplete )?command|Unknown argument|(?:unexpected|unknown) error occurred|(?:Failed|Could not|Couldn't) to save|command (?:is (?:not supported|disabled)|has been disabled)/i.test(body)) finish(new Error(`Server rejected ${command}: ${body}`));
      };
      const onExit = () => finish(new Error(`Server exited before confirming ${command}.`));
      const timeout = setTimeout(() => finish(new Error(`Live backup could not confirm ${command} within ${this.snapshotCommandTimeoutMs / 1000} seconds.`)), this.snapshotCommandTimeoutMs);
      running.listeners.add(listener);
      running.process.once('close', onExit);
      running.process.stdin.write(`${command}\n`, error => { if (error) finish(new Error(`Could not send ${command}: ${error.message}`)); });
      this.log(running.server.id, `> ${command} [live backup]`);
    });
  }
  async withLiveSnapshot<T>(server: ServerRecord, capture: (mode: 'live-save' | 'live-files', warnings: string[]) => Promise<T>): Promise<T> {
    const running = this.running.get(server.id);
    if (!running || !running.verified) throw new Error('Wait for this server to finish starting before creating a live backup.');
    this.assertSnapshotChild(running);
    if (path.resolve(server.directory) !== path.resolve(running.server.directory)) throw new Error('Live backup directory does not match the active server process.');
    if (running.snapshotActive) throw new Error('A live backup is already staging files for this server.');
    running.snapshotActive = true;
    const operation = this.captureLiveSnapshot(running, capture);
    this.snapshots.add(operation);
    try { return await operation; }
    finally { running.snapshotActive = false; this.snapshots.delete(operation); }
  }
  private async captureLiveSnapshot<T>(running: Running, capture: (mode: 'live-save' | 'live-files', warnings: string[]) => Promise<T>): Promise<T> {
    if (['folia', 'custom', 'velocity'].includes(running.server.kind)) {
      const result = await capture('live-files', [`${running.server.kind} has no supported coordinated world-save command in Ember. Files were copied while the process continued running; this is not an atomic or guaranteed consistent world snapshot.`, 'Files that changed during a copy were retried. Related files, player data and mod or plugin databases can still reflect different moments.']);
      this.assertSnapshotChild(running);
      return result;
    }
    const marker = await safePath(running.server.directory, SNAPSHOT_RECOVERY_FILE);
    // An earlier failed restoration on this process must be recovered before another lease.
    try {
      const info = await fs.stat(marker); if (info.size > 4096) throw new Error('Live backup recovery record is invalid.');
      const previous = JSON.parse(await fs.readFile(marker, 'utf8')) as { version?: number; restoreSaving?: boolean; pid?: number; started?: number };
      if (previous.version !== 1 || typeof previous.restoreSaving !== 'boolean') throw new Error('Live backup recovery record is invalid.');
      if (previous.restoreSaving && previous.pid === running.process.pid && previous.started === running.started) await this.acknowledged(running, 'save-on', /^(?:Automatic saving is now enabled|Turned on world auto-saving|Saving is already turned on|Saving is already enabled)\.?$/i);
      else if (previous.restoreSaving) this.log(running.server.id, 'An interrupted live backup belonged to a previous process. Its incomplete snapshot was discarded; the newly started process has its own saving state.', 'warn');
      await fs.rm(marker);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.assertSnapshotChild(running);
    const record = { version: 1, serverId: running.server.id, pid: running.process.pid, started: running.started, createdAt: new Date().toISOString(), restoreSaving: true };
    const handle = await fs.open(marker, 'wx');
    try {
      try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
    } catch (error) {
      // No command has been sent. A partial marker would block every later attempt.
      await fs.rm(marker, { force: true }).catch(() => {});
      throw error;
    }
    let restoreSaving = false, result!: T, failure: unknown;
    const warnings = ['Minecraft world saving was coordinated, but player, advancement, statistics and arbitrary mod or plugin files may still change. This is not an atomic whole-server snapshot.'];
    try {
      this.assertSnapshotChild(running);
      // No await separates this guard from the command write. If preflight is cancelled,
      // save-on must not change a pre-existing disabled state when save-off was never sent.
      restoreSaving = true;
      const off = await this.acknowledged(running, 'save-off', /^(?:Automatic saving is now disabled|Turned off world auto-saving|Saving is already turned off|Saving is already disabled)\.?$/i);
      if (/already (?:turned off|disabled)/i.test(off)) {
        restoreSaving = false; record.restoreSaving = false;
        const update = await fs.open(marker, 'r+');
        try { await update.truncate(0); await update.writeFile(JSON.stringify(record)); await update.sync(); } finally { await update.close(); }
        warnings.push('Automatic saving was already disabled before this backup and was left disabled.');
      }
      const legacy = /^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(running.server.minecraftVersion);
      if (legacy) warnings.push('This legacy Minecraft version uses save-all without flush because its flush command can fail. Stable-file copying cannot guarantee that all asynchronous writes were drained.');
      await this.acknowledged(running, legacy ? 'save-all' : 'save-all flush', /^Saved the (?:game|world)\.?$/i);
      this.assertSnapshotChild(running);
      result = await capture('live-save', warnings);
      this.assertSnapshotChild(running);
    } catch (error) { failure = error; }
    finally {
      try {
        if (restoreSaving) await this.acknowledged(running, 'save-on', /^(?:Automatic saving is now enabled|Turned on world auto-saving|Saving is already turned on|Saving is already enabled)\.?$/i, true);
        await fs.rm(marker, { force: true });
      } catch (error) {
        const message = `Automatic saving restoration could not be confirmed. The recovery record was retained. ${error instanceof Error ? error.message : String(error)}`;
        this.log(running.server.id, message, 'error');
        failure = new Error(`${failure instanceof Error ? `${failure.message} ` : ''}${message}`);
      }
    }
    if (failure) throw failure;
    return result;
  }
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    // Let active capture leases restore saving before application shutdown requests a stop.
    await Promise.allSettled([...this.snapshots]);
    await Promise.all([...this.running.keys()].map(async id => { try { await this.stop(id); } catch { await this.stop(id, true); } }));
    // A start request can only be briefly in preflight; wait so it cannot outlive app shutdown.
    for (let attempt = 0; this.starting.size && attempt < 100; attempt++) await sleep(100);
    await Promise.all([...this.running.keys()].map(id => this.stop(id, true)));
  }
}
