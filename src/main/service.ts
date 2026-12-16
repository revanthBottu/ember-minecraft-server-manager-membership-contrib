import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promises as fs, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import type {
  AppEvent,
  AppSettings,
  BackupRecord,
  Bootstrap,
  CommandName,
  Commands,
  FileEntry,
  HostStats,
  InstallJob,
  InstallRequest,
  ModRecord,
  ServerRecord,
  WorldRecord,
  DriveStatus,
  DriveBackupState,
  DriveDesktopStatus,
} from "../shared/types";
import { DriveClient, type DriveApiReceipt, type DriveCredentials } from './cloud/drive';
import { DriveFolderClient, driveFolderReceipt, type DriveFolderReceipt, type DriveFolderIdentity } from './cloud/drive-folder';
import { version as packageVersion } from '../../package.json';
import { ServerAutomation } from './automation';
import { PlayitManager, type PlayitOptions } from './playit/manager';
import { portAvailable } from './runtime/status';
import { renameWithRetry } from './atomic-rename';
import { Store } from "./store";
import { Catalog } from "./catalog";
import { Installer } from "./install";
import { parseMrpack } from './install/manifests';
import { DownloadManager } from "./runtime/downloads";
import { JavaManager, requiredJava, stopJavaHelpers } from "./runtime/java";
import { ProcessManager } from "./runtime/process";
import { BackupManager } from "./runtime/backups";
import { validateStagedContent } from "./runtime/validation";
import { readLogHistory } from './runtime/history';
import {
  directorySize,
  extractZip,
  safePath,
  validateRelative,
  verifyBackupZip,
  zipDirectory,
} from "./files/safety";
import { scanMods } from "./compatibility/metadata";
import { checkInstalledCompatibility, fabricLoaderLibraries } from "./compatibility/loader-libraries";
import { selectJavaForMods } from './compatibility/java';
import {
  fileHashes,
  ModTransactions,
  recoverTransactions,
} from "./compatibility/transactions";
import { diagnose } from "./diagnostics";
import { readProxyProperties, writeProxyProperties } from './proxy';
import {
  readProperties,
  writeProperties,
  validateProperties,
} from "./properties";

export interface DesktopActions {
  copyText?(text: string): Promise<void> | void;
  pickFile(
    type: "archive" | "jar" | "directory" | "world" | "file",
  ): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  openFolder(directory: string): Promise<void>;
  exportFile(source: string, name: string): Promise<string | null>;
  getKey(): string | undefined;
  setKey(key: string): void;
  getDriveCredentials?(): DriveCredentials | undefined;
  setDriveCredentials?(value: DriveCredentials | undefined): void;
  getPlayitKey?(): string | undefined;
  setPlayitKey?(value: string | undefined): void;
}
const exists = async (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );
const relative = (root: string, file: string) =>
  path.relative(root, file).split(path.sep).join("/");
export class AppService {
  readonly downloads: DownloadManager;
  readonly java: JavaManager;
  readonly runtime: ProcessManager;
  readonly catalog: Catalog;
  readonly installer: Installer;
  readonly backups: BackupManager;
  readonly mods: ModTransactions;
  readonly drive: DriveClient;
  readonly driveFolder: DriveFolderClient;
  readonly automation: ServerAutomation;
  readonly playit: PlayitManager;
  private active = new Map<string, Promise<void>>();
  private pending = new Set<Promise<unknown>>();
  private shutdownAbort = new AbortController();
  private reservedPorts = new Set<number>();
  private locks = new Set<string>();
  private scheduler?: ReturnType<typeof setInterval>;
  private closing = false;
  private scheduling = false;
  private scheduleAgain = false;
  private localRetryAt = new Map<string, number>();
  private driveProgress = new Map<string, { bytes: number; total: number }>();
  private forcedDriveBackups = new Set<string>();
  private driveGeneration = 0;
  private uploadingBackups = new Set<string>();
  private folderAbort = new AbortController();
  private desktopDriveStatus:DriveDesktopStatus={installed:false,running:false,candidates:[]};
  private driveFolderError?:string;
  private driveRefreshedAt=0;
  private driveRefresh?:Promise<void>;
  private driveSelection=0;
  private cpu = os.cpus().map((c) => c.times);
  private hostCache?: HostStats;
  private hostTime = 0;
  constructor(
    readonly root: string,
    readonly store: Store,
    private emit: (event: AppEvent) => void,
    private desktop: DesktopActions,
    private version = packageVersion,
    playitOptions?: PlayitOptions,
  ) {
    this.playit = new PlayitManager({
      root, store, version, running: id => this.runtime.isRunning(id),
      open: url => desktop.openExternal(url),
      getKey: () => desktop.getPlayitKey?.(),
      saveKey: value => {
        if (!desktop.setPlayitKey) throw new Error('Secure playit.gg storage unavailable.');
        desktop.setPlayitKey(value);
      },
      publish: data => emit({type:'playit',data}),
    }, playitOptions);
    this.drive = new DriveClient({getCredentials:()=>desktop.getDriveCredentials?.(),setCredentials:value=>{
      if(!desktop.setDriveCredentials)throw new Error('Secure Google credential storage is unavailable in this environment.');desktop.setDriveCredentials(value);
    },openExternal:url=>desktop.openExternal(url)});
    this.driveFolder=new DriveFolderClient({protectedRoots:()=>[root,...store.servers().map(server=>server.directory)]});
    this.downloads = new DownloadManager({
      root,
      emit,
      concurrency: store.settings(root).downloadConcurrency,
    });
    this.java = new JavaManager({ root, downloads: this.downloads });
    this.catalog = new Catalog({
      getCurseforgeKey: () => desktop.getKey(), indexRoot: root, wasmPath: store.wasmPath,
      onIndexPublished: () => emit({ type: 'catalogIndex' }),
    });
    this.runtime = new ProcessManager({
      emit,
      onStatus: (id, status, error) => {
        const s = store.server(id);
        this.saveServer({
          ...s,
          status,
          error,
          ...(status === "running"
            ? { lastPlayed: new Date().toISOString() }
            : {}),
        });
        if (status === "crashed")
          this.activity(
            "Server stopped unexpectedly",
            error || "Review the console.",
            id,
          );
        if(status==='crashed')this.automation.crashed(id,error);
      },
      onVerified: (id) => {
        const s = store.server(id);
        this.saveServer({ ...s, runtimeVerified: true });
        const job = store.jobs().find((j) => j.serverId === id);
        if (job) {
          this.saveJob({
            ...job,
            phase: "ready",
            progress: 100,
            message: "Runtime verified with a Minecraft status response.",
            updatedAt: new Date().toISOString(),
          });
        }
        this.activity(
          "Runtime verified",
          `${s.name} is responding to Minecraft clients.`,
          id,
        );
      },
    });
    this.automation=new ServerAutomation({
      servers:()=>store.servers(),get:id=>store.get<ServerRecord>('server',id),
      running:id=>this.runtime.isRunning(id),busy:id=>this.active.has(id)||this.locks.has(id),
      start:async(id,valid)=>{await this.action(id,'start',valid);},
      state:(id,recovery)=>{const server=store.get<ServerRecord>('server',id);if(server)this.saveServer({...server,recovery});},
      activity:(title,detail,id)=>this.activity(title,detail,id),
    });
    this.backups = new BackupManager({ root, runtime: this.runtime });
    this.installer = new Installer({
      root,
      downloads: this.downloads,
      java: this.java,
      catalog: this.catalog,
      emit,
      updateServer: (s) => this.saveServer({...s, status:s.status === 'failed' ? 'failed' : 'installing'}),
      updateJob: (j) => this.saveJob(j),
    });
    this.mods = new ModTransactions({
      catalog: this.catalog,
      downloads: this.downloads,
      backups: this.backups,
      prepareServer: (server, mods) => this.prepareJava(server, mods),
      saveMods: (id, mods, prepared) => {
        store.put("mods", id, mods);
        const s = prepared ?? store.server(id);
        this.saveServer({ ...s, runtimeVerified: false });
      },
      saveBackup: (backup) =>
        store.put("backup", backup.id, {
          ...backup,
          serverName: store.server(backup.serverId).name,
        }),
      validateStage: async (server, stage) => {
        if(this.closing)throw new Error('Application is shutting down; mod changes were not committed.');
        if((server.eulaAccepted||server.kind==='velocity')&&server.runtimeVerified)this.activity('Validating proposed changes','Starting an isolated validation copy. Your existing world is excluded.',server.id);
        await validateStagedContent(server,stage,{root:this.root,emit:this.emit,signal:this.shutdownAbort.signal});
      },
    });
  }
  async initialize() {
    for (const dir of [
      "servers",
      "staging",
      "exports",
      "backups",
      "runtimes",
      "cache",
    ])
      await fs.mkdir(path.join(this.root, dir), { recursive: true });
    for (let server of this.store.servers()) {
      if (await exists(server.directory))
        await recoverTransactions(server, (mods, runtime) => {
          this.store.put("mods", server.id, mods);
          if (runtime) { server={...server,...runtime,runtimeVerified:false}; this.saveServer(server); }
        });
      if (["running", "starting", "stopping"].includes(server.status))
        this.saveServer({
          ...server,
          status: "crashed",
          runtimeVerified: false,
          error:
            "The previous application session ended while this server was active. Inspect its files and console before restarting.",
        });
      if (server.status === "installing")
        this.saveServer({
          ...server,
          status: "failed",
          error:
            "Installation was interrupted. Retry to create a fresh instance; existing files are preserved.",
        });
    }
    for (const job of this.store.jobs())
      if (!["ready", "failed", "awaiting-eula"].includes(job.phase) && !(job.phase==='validating'&&this.store.get<ServerRecord>('server',job.serverId)?.status==='stopped'))
        this.saveJob({
          ...job,
          phase: "failed",
          error: "Installation interrupted by application shutdown.",
          message: "Retry installation; existing files are preserved.",
          updatedAt: new Date().toISOString(),
        });
    for (const saved of this.store.all<DriveBackupState & {restartPending?:boolean}>('drive-state')) {
      const {restartPending: _unused, ...state} = saved;
      if (['creating','uploading'].includes(state.status)) {
        this.saveDriveState({...state,status:'failed',error:'The previous backup was interrupted. Any completed local snapshot will be retried.',retryAt:undefined});
      } else if ((state.status as string) === 'waiting-for-stop') {
        this.saveDriveState({...state,status:'waiting'});
      } else if (_unused !== undefined) this.saveDriveState(state);
    }
    // Older versions kept copy proofs only on the local backup. Migrate them before
    // any local retention pass or manual deletion can discard that evidence.
    for (const backup of this.store.backups()) {
      const receipt = driveFolderReceipt(backup);
      if (receipt && !this.store.get('drive-receipt', backup.id))
        this.store.put('drive-receipt', backup.id, receipt);
    }
    const oldSettings=this.store.get<AppSettings & {googleDriveRunningPolicy?:string}>('settings','app');
    if(oldSettings?.googleDriveRunningPolicy!==undefined){const {googleDriveRunningPolicy:_removed,...settings}=oldSettings;this.store.put('settings','app',settings);}
    this.scheduler = setInterval(() => this.queueSchedules(), 30_000);
    this.scheduler.unref();
    if(this.settings().googleDriveMode==='desktop')await this.refreshDriveDesktop();
    this.playit.initialize();
    this.automation.startConfigured();
    this.catalog.setIndexUpdates(this.settings().backgroundPackIndex);
  }
  saveServer(server: ServerRecord) {
    this.store.put("server", server.id, server);
    this.reservedPorts.delete(server.port);
    this.emit({ type: "server", data: server });
    this.playit.changed(server);
  }
  saveJob(job: InstallJob) {
    this.store.put("job", job.id, job);
    this.emit({ type: "job", data: job });
  }
  private activity(title: string, detail: string, serverId?: string) {
    this.emit({
      type: "activity",
      data: this.store.addActivity(title, detail, serverId),
    });
  }
  settings(): AppSettings {
    return {
      ...this.store.settings(this.root),
      curseforgeConfigured: !!this.desktop.getKey(),
    };
  }
  host(): HostStats {
    if (this.hostCache && Date.now() - this.hostTime < 1000)
      return this.hostCache;
    const cpus = os.cpus();
    let total = 0,
      idle = 0;
    cpus.forEach((c, i) => {
      const prev = this.cpu[i] || c.times;
      total +=
        Object.values(c.times).reduce((a, b) => a + b, 0) -
        Object.values(prev).reduce((a, b) => a + b, 0);
      idle += c.times.idle - prev.idle;
    });
    this.cpu = cpus.map((c) => c.times);
    this.hostTime = Date.now();
    return (this.hostCache = {
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      cpu: total ? Math.max(0, Math.min(100, 100 * (1 - idle / total))) : 0,
      platform: process.platform,
      cpus: cpus.length,
      lanAddresses: Object.values(os.networkInterfaces())
        .flat()
        .filter(
          (x): x is os.NetworkInterfaceInfoIPv4 =>
            !!x && x.family === "IPv4" && !x.internal,
        )
        .map((x) => x.address),
    });
  }
  bootstrap(): Bootstrap {
    // Restore confirmation follows the current name, even for pre-rename snapshots.
    const servers = this.store.servers();
    const names = new Map([...this.store.all<ServerRecord>('archived-server'), ...servers].map(s => [s.id, s.name]));
    return {
      servers,
      settings: this.settings(),
      jobs: this.store.jobs(),
      downloads: this.downloads.list(),
      backups: this.store.backups().map(b => ({...b, serverName: names.get(b.serverId) ?? b.serverName})),
      activity: this.store.activity(),
      host: this.host(),
      appVersion: this.version,
      drive: this.driveStatus(),
      playit: this.playit.status(),
    };
  }
  private stopped(id: string) {
    const s = this.store.server(id);
    if (this.active.has(id)) throw new Error('Installation checks are still in progress. Wait for this server to finish installing.');
    if (
      this.runtime.isRunning(id) ||
      ["running", "starting", "stopping", "installing"].includes(s.status)
    )
      throw new Error(
        "Stop the server and wait for it to finish saving before making this change.",
      );
    return s;
  }
  private async locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.locks.has(id))
      throw new Error("Another operation is in progress for this server.");
    this.locks.add(id);
    try {
      return await fn();
    } finally {
      this.locks.delete(id);
    }
  }
  private validateMemory(min: number, max: number) {
    if (min > max) throw new Error("Minimum RAM cannot exceed maximum RAM.");
    if (max > Math.floor(os.totalmem() / 1024 ** 2) - 1024)
      throw new Error("Leave at least 1 GB of RAM for your operating system.");
  }
  private async prepareJava(server: ServerRecord, mods: ModRecord[]): Promise<ServerRecord> {
    const major = selectJavaForMods(mods, server, await fabricLoaderLibraries(server));
    if (major === (server.javaVersion ?? requiredJava(server.minecraftVersion, server.kind))) return server;
    if (this.closing) throw new Error('Application is shutting down; runtime changes were not committed.');
    if (!server.launch) throw new Error('The server must be installed before selecting its Java runtime.');
    this.activity('Preparing compatible Java', `${server.name}: the selected mod set requires managed Java ${major}.`, server.id);
    const runtime = await this.java.ensure(major);
    return {...server, javaVersion:major, launch:{...server.launch, javaPath:runtime.path}};
  }
  private nextPort(requested?: number) {
    const used = new Set([
      ...this.store.servers().map((s) => s.port),
      ...this.reservedPorts,
    ]);
    if (requested !== undefined) {
      if (used.has(requested))
        throw new Error(
          "Another managed server uses this port. Choose a different port.",
        );
      this.reservedPorts.add(requested);
      return requested;
    }
    let port = 25565;
    while (used.has(port) && port < 65535) port++;
    if (port >= 65535) throw new Error("No unused server port is available.");
    this.reservedPorts.add(port);
    return port;
  }
  private newRecord(request: InstallRequest): ServerRecord {
    const settings = this.settings();
    const max =
      request.maxMemory ||
      Math.min(
        settings.defaultMemory,
        Math.floor(os.totalmem() / 1024 ** 2 / 2),
      );
    const min = request.minMemory || Math.min(1024, max);
    this.validateMemory(min, max);
    const id = randomUUID();
    return {
      id,
      name: request.name,
      kind: request.kind,
      minecraftVersion: request.minecraftVersion,
      loaderVersion: request.loaderVersion,
      directory: path.join(settings.storagePath, "servers", id),
      status: "installing",
      port: this.nextPort(request.port),
      minMemory: min,
      maxMemory: max,
      eulaAccepted: false,
      createdAt: new Date().toISOString(),
      runtimeVerified: false,
      jvmArgs: [],
    };
  }
  async create(request: InstallRequest) {
    if (this.closing) throw new Error("Application is shutting down.");
    if (this.active.size + this.reservedPorts.size >= 3)
      throw new Error(
        "Three installations are already running. Wait for one to finish.",
      );
    const server = this.newRecord(request);
    try {
      await fs.mkdir(path.dirname(server.directory), { recursive: true });
      await safePath(path.dirname(server.directory), server.id);
      this.saveServer(server);
    } catch (error) {
      this.saveServer({
        ...server,
        status: "failed",
        error: (error as Error).message,
      });
      throw error;
    }
    this.store.put("request", server.id, request);
    this.playit.created(server,request);
    const now = new Date().toISOString();
    const job: InstallJob = {
      id: randomUUID(),
      serverId: server.id,
      name: server.name,
      phase: "preparing",
      progress: 0,
      message: "Preparing your server",
      startedAt: now,
      updatedAt: now,
      warnings: [],
    };
    this.saveJob(job);
    const task = this.install(server, request, job).finally(() =>
      this.active.delete(server.id),
    );
    this.active.set(server.id, task);
    return server;
  }
  private async install(
    server: ServerRecord,
    request: InstallRequest,
    job: InstallJob,
  ) {
    try {
      let installed = await this.installer.install(server, request, job);
      installed = {...installed, preserveFabricClientArtifacts:installed.kind === 'fabric' && !!(request.provider || request.localArchive)};
      await writeProperties(installed.directory, {
        "server-ip": "127.0.0.1",
        "server-port": String(installed.port),
        "online-mode": "true",
        "enable-rcon": "false",
        "enable-query": "false",
        "view-distance": "10",
        "simulation-distance": "8",
      });
      if(installed.kind!=='velocity')await fs.writeFile(
        path.join(installed.directory, "eula.txt"),
        "# Review the Minecraft EULA in Ember before starting.\neula=false\n",
      );
      let previous: ModRecord[] = [];
      try {
        previous = JSON.parse(
          await fs.readFile(
            path.join(installed.directory, ".ember-mods.json"),
            "utf8",
          ),
        );
      } catch {
        /* A standalone server has no mod manifest. */
      }
      let mods = await scanMods(installed.directory, previous, installed.kind, installed.minecraftVersion);
      const clientFiles = new Set(
        mods
          .filter((m) => m.enabled && m.metadata?.environment === "client" && !m.metadata.legacyForge && !installed.preserveFabricClientArtifacts)
          .map((m) => m.file),
      );
      for (const file of clientFiles) {
        const source = await safePath(installed.directory, `mods/${file}`);
        const target = await safePath(
          installed.directory,
          `mods/${file}.disabled`,
        );
        if (await exists(target))
          throw new Error(
            `Cannot safely disable duplicate client mod ${file}.`,
          );
        await fs.rename(source, target);
        job.warnings.push(
          `${file} is client-only and was disabled for the server.`,
        );
      }
      if (clientFiles.size)
        mods = await scanMods(installed.directory, previous, installed.kind, installed.minecraftVersion);
      this.store.put("mods", server.id, mods);
      await fs.writeFile(
        path.join(installed.directory, ".ember-mods.json"),
        JSON.stringify(mods, null, 2),
      );
      installed = await this.prepareJava(installed, mods);
      const issues = await checkInstalledCompatibility(mods, installed);
      const errors = issues.filter((x) => x.severity === "error");
      job.warnings.push(
        ...issues.filter((x) => x.severity === "warning").map((x) => x.message),
      );
      if (errors.length)
        throw new Error(
          `Compatibility check failed:\n${errors.map((x) => x.message).join("\n")}`,
        );
      this.saveServer({
        ...installed,
        status: installed.kind==='velocity'?'stopped':"awaiting-eula",
        eulaAccepted: false,
        runtimeVerified: false,
        error: undefined,
      });
      this.saveJob({
        ...job,
        phase: installed.kind==='velocity'?'validating':"awaiting-eula",
        progress: 95,
        message:
          installed.kind==='velocity'?'Proxy files installed. Start the proxy to verify its runtime.':"Files installed. Review the EULA, then start to verify the runtime.",
        updatedAt: new Date().toISOString(),
      });
      this.activity(
        "Server installed",
        installed.kind==='velocity'?`${installed.name} is ready for its first proxy startup.`:`${installed.name} is ready for EULA review and its first startup.`,
        server.id,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.saveServer({
        ...this.store.server(server.id),
        status: "failed",
        runtimeVerified: false,
        error: message,
      });
      this.saveJob({
        ...job,
        phase: "failed",
        message: "Installation needs attention",
        error: message,
        updatedAt: new Date().toISOString(),
      });
      this.activity("Installation failed", message, server.id);
    }
  }
  private async detail(id: string) {
    const server = this.store.server(id);
    let scanError:string|undefined;
    const mods = await scanMods(
      server.directory,
      this.store.mods(id),
      server.kind,
      server.minecraftVersion,
    ).catch(error => {scanError=(error as Error).message;return this.store.mods(id);});
    const current = this.store.server(id);
    if (!scanError && !this.locks.has(id) && !this.active.has(id) && current.directory===server.directory)
      this.store.put("mods", id, mods);
    const currentLogs=this.runtime.logs(id);
    const logs=currentLogs.length?currentLogs:await readLogHistory(server);
    return {
      server,
      stats: this.runtime.stats(id),
      logs,
      mods,
      diagnostics: diagnose(logs),
      properties: server.kind==='velocity'?await readProxyProperties(server):await readProperties(server.directory),
      backups: this.store.backups(id).map(b => ({...b, serverName: server.name})),
      issues: [...await checkInstalledCompatibility(mods, server),...(scanError?[{severity:'error' as const,code:'metadata-read-failed',message:`Installed files could not be inspected: ${scanError}`}]:[])],
    };
  }
  private async retryCommittedInstall(server: ServerRecord): Promise<ServerRecord | undefined> {
    // Installer commits this provenance marker only with the completed staged directory.
    // Recheck those files without reinstalling over worlds, configuration or accepted EULAs.
    if(server.status!=='failed'||!server.launch)return;
    const markerPath=await safePath(server.directory,'.ember-install.json');
    let markerInfo;
    try {markerInfo=await fs.stat(markerPath);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    if(!markerInfo.isFile()||markerInfo.size>65536)throw new Error('The installed provenance record is invalid. Keep this instance and create a fresh installation.');
    let marker:any;
    try {marker=JSON.parse(await fs.readFile(markerPath,'utf8'));}catch{throw new Error('The installed provenance record is unreadable. Keep this instance and create a fresh installation.');}
    if(!marker||marker.version!==1||['kind','minecraftVersion','loaderVersion','provider','projectId','versionId'].some(field=>marker[field]!==server[field as keyof ServerRecord]))throw new Error('The installed provenance does not match this server. Keep this instance and create a fresh installation.');
    if(path.relative(server.directory,server.launch.cwd)!=='')throw new Error('The installed launch directory does not match this server.');
    const javaInfo=await fs.stat(server.launch.javaPath);
    if(!javaInfo.isFile())throw new Error('The installed Java executable is unavailable.');
    const jarIndex=server.launch.args.indexOf('-jar');
    const argumentFiles=server.launch.args.filter(argument=>argument.startsWith('@'));
    if(jarIndex<0&&!argumentFiles.length)return;
    if(jarIndex>=0){
      const name=server.launch.args[jarIndex+1];if(!name)throw new Error('The installed launch command has no server JAR.');
      const launchFile=await safePath(server.directory,name),info=await fs.stat(launchFile);
      if(!info.isFile()||info.size<22)throw new Error('The installed server JAR is missing or invalid.');
      const handle=await fs.open(launchFile,'r'),signature=Buffer.alloc(4);
      try {await handle.read(signature,0,4,0);}finally{await handle.close();}
      if(signature.readUInt32LE()!==0x04034b50)throw new Error('The installed server JAR is not a ZIP archive.');
    }
    for(const argument of argumentFiles){const info=await fs.stat(await safePath(server.directory,argument.slice(1)));if(!info.isFile())throw new Error('An installed Java argument file is unavailable.');}
    const job=this.store.jobs().find(item=>item.serverId===server.id);
    try {
      const mods=await scanMods(server.directory,this.store.mods(server.id),server.kind,server.minecraftVersion);
      const prepared=await this.prepareJava(server,mods);
      const issues=await checkInstalledCompatibility(mods,prepared),errors=issues.filter(issue=>issue.severity==='error');
      if(errors.length)throw new Error(`Compatibility check failed:\n${errors.map(issue=>issue.message).join('\n')}`);
      if(this.closing)throw new Error('Application is shutting down; installation checks were not committed.');
      const recovered:ServerRecord={...prepared,status:prepared.kind==='velocity'||prepared.eulaAccepted?'stopped':'awaiting-eula',runtimeVerified:false,error:undefined};
      this.store.put('mods',server.id,mods);
      this.saveServer(recovered);
      if(job)this.saveJob({...job,phase:recovered.status==='awaiting-eula'?'awaiting-eula':'validating',progress:95,error:undefined,message:recovered.status==='awaiting-eula'?'Files checked. Review the EULA, then start to verify the runtime.':'Files checked. Start the server to verify its runtime.',warnings:[...new Set([...job.warnings,...issues.filter(issue=>issue.severity==='warning').map(issue=>issue.message)])],updatedAt:new Date().toISOString()});
      this.activity('Installation checks passed',`${server.name}: existing files were preserved. Runtime validation is still required.`,server.id);
      return recovered;
    }catch(error){
      if(!this.closing){const message=(error as Error).message;this.saveServer({...server,status:'failed',error:message,runtimeVerified:false});if(job)this.saveJob({...job,phase:'failed',error:message,message:'Installation needs attention',updatedAt:new Date().toISOString()});}
      throw error;
    }
  }
  private async action(
    id: string,
    action: Commands["server.action"]["input"]["action"],
    automaticGuard?:()=>boolean,
    launch?:Commands['server.launch']['input'],
  ): Promise<ServerRecord> {
    if (action === "open-folder") {
      const server = this.store.server(id);
      await this.desktop.openFolder(server.directory);
      return server;
    }
    if(!automaticGuard&&['start','stop','restart','kill'].includes(action))await this.automation.cancel(id);
    return this.locked(id, async () => {
      if(this.closing||automaticGuard&&!automaticGuard())throw new Error('Automatic start was cancelled.');
      if (this.active.has(id)) throw new Error('Installation checks are still in progress. Wait for this server to finish installing.');
      let server = this.store.server(id);
      if (action === "accept-eula") {
        this.stopped(id);
        if(server.kind==='velocity')return server;
        await fs.writeFile(
          await safePath(server.directory, "eula.txt"),
          `# Accepted explicitly in Ember on ${new Date().toISOString()}\neula=true\n`,
        );
        server = {
          ...server,
          eulaAccepted: true,
          status: server.status === "failed" ? "failed" : "stopped",
        };
        this.saveServer(server);
        this.activity("EULA accepted", server.name, id);
        const job=this.store.jobs().find(j=>j.serverId===id);
        if(job&&job.phase==='awaiting-eula')this.saveJob({...job,phase:'validating',message:'EULA accepted. Start the server to verify its runtime.',updatedAt:new Date().toISOString()});
      }
      if (action === "start" || action === "restart") {
        if (action === "restart") await this.runtime.stop(id);
        server = this.store.server(id);
        if (launch) {
          this.stopped(id);
          if (server.kind !== 'velocity' && !server.eulaAccepted)
            throw new Error('Read and explicitly accept the Minecraft EULA before starting this server.');
          if (!server.launch || server.status === 'failed') throw new Error('Finish installing this server before starting it.');
        }
        const mods = await scanMods(
          server.directory,
          this.store.mods(id),
          server.kind,
          server.minecraftVersion,
        );
        const errors = (await checkInstalledCompatibility(mods, server)).filter(
          (x) => x.severity === "error",
        );
        if (errors.length)
          throw new Error(errors.map((x) => x.message).join("\n"));
        const props = server.kind==='velocity'?await readProxyProperties(server):await readProperties(server.directory);
        if (+props["server-port"] !== server.port)
          throw new Error(
            "Server port configuration differs from Ember. Save the desired port in Server Settings.",
          );
        if(this.closing||automaticGuard&&!automaticGuard())throw new Error('Automatic start was cancelled.');
        if (launch && launch.tunnel !== 'private' && (props['online-mode'] !== 'true' || props['server-ip'] !== '127.0.0.1'))
          throw new Error('Choose Private or enable online mode and bind to 127.0.0.1 in Server Settings.');
        const port = launch && launch.port !== server.port ? this.nextPort(launch.port) : undefined;
        const original = server;
        let cancelLaunch: (() => void) | undefined, portWritten = false;
        const writePort = (value: number) => {
          const update = {'server-port': String(value)};
          return original.kind === 'velocity' ? writeProxyProperties(original, update) : writeProperties(original.directory, update);
        };
        try {
          if (port !== undefined && !await portAvailable(port))
            throw new Error('Port ' + port + ' is already in use. Choose a different local port.');
          if (launch) cancelLaunch = this.playit.beginLaunch(id, launch.tunnel);
          if (port !== undefined) {
            await writePort(port);
            portWritten = true;
            props['server-port'] = String(port);
            server = {...server, port};
            this.saveServer(server);
          }
          this.playit.beforeStart(server, props);
          await this.runtime.start(server);
        } catch (error) {
          if (!this.runtime.isRunning(id)) {
            cancelLaunch?.();
            if (portWritten) {
              await writePort(original.port);
              this.saveServer({...this.store.server(id),port:original.port});
            }
          }
          throw error;
        } finally {
          if (port !== undefined) this.reservedPorts.delete(port);
        }
      }
      if (action === "stop") await this.runtime.stop(id);
      if (action === "kill") await this.runtime.stop(id, true);
      if (action === "retry") {
        this.stopped(id);
        const recovered=await this.retryCommittedInstall(server);
        if(recovered)return recovered;
        const request = this.store.get<InstallRequest>("request", id);
        if (!request)
          throw new Error(
            "No original install request is available. Create a new instance.",
          );
        return this.create({
          ...request,
          port: undefined,
          playit: false,
          name: server.name + " (retry)",
        });
      }
      if (action === "duplicate") return this.duplicate(this.stopped(id));
      return this.store.server(id);
    });
  }
  private async restoreArchived(archived:ServerRecord, backup:BackupRecord) {
    const id=archived.id;
    if(!/^[\w-]+$/.test(id)||id!==backup.serverId)throw new Error('Invalid archived server identity.');
    const parent=path.resolve(this.settings().storagePath,'servers');
    const volume=path.parse(parent).root;
    await safePath(volume,relative(volume,parent));
    await fs.mkdir(parent,{recursive:true});
    const directory=await safePath(parent,id);
    const assertVacant=async()=>{
      await safePath(volume,relative(volume,directory));
      if(await exists(directory))throw new Error('The archived server destination already exists. Its files were preserved. Move them through Explorer before recovery.');
    };
    await assertVacant();
    const backupsRoot=path.join(this.root,'backups');
    const archive=await safePath(backupsRoot,relative(backupsRoot,backup.path));
    const staging=await fs.mkdtemp(path.join(parent,'.ember-recover-'));
    let port:number|undefined;
    try {
      await extractZip(archive,staging,{maxBytes:128*1024**3,maxEntries:1_000_000});
      let previous:ModRecord[]=[];
      try {
        const data=JSON.parse(await fs.readFile(await safePath(staging,'.ember-mods.json'),'utf8'));
        if(Array.isArray(data))previous=data;
      } catch {}
      const mods=await scanMods(staging,previous,archived.kind,archived.minecraftVersion);
      port=this.nextPort();
      const server:ServerRecord={...archived,directory,port,autoStart:false,autoRestart:false,recovery:undefined,
        eulaAccepted:false,status:archived.kind==='velocity'?'stopped':'awaiting-eula',error:undefined,runtimeVerified:false,
        launch:archived.launch?{...archived.launch,cwd:directory}:undefined};
      const properties={'server-port':String(port),'server-ip':'127.0.0.1','online-mode':'true','enable-query':'false'};
      if(server.kind==='velocity')await writeProxyProperties({...server,directory:staging},properties);
      else {
        await writeProperties(staging,{...properties,'enable-rcon':'false'});
        await fs.writeFile(path.join(staging,'eula.txt'),'eula=false\n');
      }
      await assertVacant();
      await renameWithRetry(staging,directory);
      try { this.store.restoreServer(server,mods); }
      catch(error) {
        // The original archive remains intact. Retire only this unpublished extraction.
        await renameWithRetry(directory,staging);
        throw error;
      }
      this.emit({type:'server',data:server});
      this.activity('Backup restored',backup.name,id);
    } finally {
      if(port!==undefined)this.reservedPorts.delete(port);
      await fs.rm(staging,{recursive:true,force:true}).catch(()=>{});
    }
  }
  private async deleteServer(id: string, confirmation: string) {
    await this.locked(id, async () => {
      const server = this.stopped(id);
      if (confirmation !== server.name) throw new Error('Type the exact server name to confirm deletion.');
      const state = this.store.get<DriveBackupState>('drive-state', id);
      if (state?.backupId && this.uploadingBackups.has(state.backupId))
        throw new Error('Wait for the Google Drive backup to finish before deleting this server.');
      const directory = path.resolve(server.directory);
      const parent = path.dirname(directory);
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || path.basename(directory) !== id || path.basename(parent) !== 'servers')
        throw new Error('The server directory does not match its managed identity. No files were removed.');
      const volume = path.parse(directory).root;
      await safePath(volume, relative(volume, parent));
      await safePath(parent, id);
      const inspect = async (file: string) => fs.lstat(file, {bigint:true}).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      const targets = [directory];
      if (server.status === 'failed' && this.store.get('request', id) && this.store.jobs().some(job => job.serverId === id))
        targets.push(await safePath(parent, '.ember-install-' + id));
      const protectedRoots = [this.root, this.store.get<DriveFolderIdentity>('drive-folder','selected')?.path,
        ...this.store.servers().filter(s => s.id !== id).map(s => s.directory)];
      const originals = await Promise.all(targets.map(async file => {
        for (const other of protectedRoots) {
          if (!other) continue;
          const rel = path.relative(file, other);
          if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)))
            throw new Error('Another managed folder is inside this server. No files were removed.');
        }
        const stat = await inspect(file);
        if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Unsafe server directory. No files were removed.');
        return {file, stat};
      }));
      await this.automation.cancel(id);
      // A failed download may have only a staging folder and no installed files to snapshot.
      if (originals[0].stat && (await fs.readdir(directory)).length)
        await this.backup(server, 'Before removing server', 'pre-modification');
      const moved: {file: string; retired: string}[] = [];
      try {
        for (const {file, stat} of originals) {
          await safePath(volume, relative(volume, file));
          const current = await inspect(file);
          if (!stat && !current) continue;
          if (!stat || !current || current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino)
            throw new Error('The server folder changed during deletion. Try again.');
          const retired = await safePath(parent, '.ember-removed-' + randomUUID());
          await renameWithRetry(file, retired);
          moved.push({file, retired});
        }
        this.store.archiveServer(server);
      } catch (error) {
        for (const {file, retired} of moved.reverse()) {
          if (await inspect(file)) throw new Error('The original directory changed. Recovery files are preserved at ' + retired);
          await renameWithRetry(retired, file);
        }
        throw error;
      }
      this.forcedDriveBackups.delete(id);
      this.playit.removed(id);
      for (const {retired} of moved) {
        try {
          await safePath(volume, relative(volume, retired));
          await fs.rm(retired, {recursive:true, maxRetries:3});
        } catch {
          this.activity('Server folder cleanup incomplete', 'Files awaiting cleanup at ' + retired);
        }
      }
      this.activity('Server removed', server.name + '. Existing backups were retained.');
    });
  }
  private async duplicate(original: ServerRecord) {
    const id = randomUUID();
    const directory = path.join(this.settings().storagePath, "servers", id);
    await fs.mkdir(path.dirname(directory), { recursive: true });
    await fs.cp(original.directory, directory, {
      recursive: true,
      errorOnExist: true,
      force: false,
      filter: async (file) => {
        const rel = relative(original.directory, file);
        await safePath(original.directory, rel);
        return (
          !rel.startsWith(".ember-transactions") &&
          !rel.startsWith(".ember/logs")
        );
      },
    });
    const port = this.nextPort();
    const server = {
      ...original,
      id,
      name: original.name + " (copy)",
      directory,
      port,
      status: original.kind==='velocity'?'stopped' as const:"awaiting-eula" as const,
      eulaAccepted: false,
      runtimeVerified: false,
      createdAt: new Date().toISOString(),
      lastPlayed: undefined,
      autoStart: false,
      autoRestart: false,
      recovery: undefined,
      launch: original.launch
        ? { ...original.launch, cwd: directory }
        : undefined,
    };
    try {
      await writeProperties(directory, {"server-port":String(port),"server-ip":"127.0.0.1"});
      if(server.kind==='velocity')await writeProxyProperties(server,{'server-port':String(port),'server-ip':'127.0.0.1','enable-query':'false'});
      if(server.kind!=='velocity')await fs.writeFile(path.join(directory, "eula.txt"), "eula=false\n");
      this.store.put("mods", id, this.store.mods(original.id));
      this.saveServer(server);
    } catch(error) {
      this.saveServer({...server,status:'failed',error:(error as Error).message});
      throw error;
    }
    this.activity("Server duplicated", server.name, id);
    return server;
  }
  private async backup(
    server: ServerRecord,
    name?: string,
    reason: BackupRecord["reason"] = "manual",
  ) {
    const backup = {
      ...(await this.backups.create(server, name, reason)),
      serverName: server.name,
    };
    this.store.put("backup", backup.id, backup);
    this.activity("Backup created", backup.name, server.id);
    return backup;
  }
  private async scheduledBackups() {
    const captured = new Map<string, BackupRecord | Error>();
    const hours = this.settings().backupIntervalHours;
    if (!hours || this.closing) return captured;
    for (const server of this.store.servers()) {
      if (this.closing) break;
      if (
        (this.localRetryAt.get(server.id) ?? 0) > Date.now() ||
        this.active.has(server.id) ||
        this.locks.has(server.id) ||
        !["running", "stopped", "awaiting-eula"].includes(server.status)
      )
        continue;
      const last = this.store
        .backups(server.id)
        .find((b) => b.reason === "scheduled");
      if (last && Date.now() - Date.parse(last.createdAt) < hours * 3600_000)
        continue;
      try {
        await this.locked(server.id, async () => {
          const fresh = await this.backup(this.backupServer(server.id), "Scheduled backup", "scheduled");
          this.localRetryAt.delete(server.id);
          captured.set(server.id, fresh);
          const pending = this.store.get<DriveBackupState>('drive-state', server.id)?.backupId;
          const old = this.store.backups(server.id)
            .filter(b => b.reason === 'scheduled' && b.id !== fresh.id)
            .slice(Math.max(0, this.settings().backupRetention - 1));
          for (const b of old) {
            if (b.id === pending && !b.drive && !b.driveSync && !b.driveExpiredAt) continue;
            try {
              const root = path.join(this.root, 'backups');
              await fs.rm(await safePath(root, relative(root, b.path)), { force:true });
              this.store.remove("backup", b.id);
            } catch (error) {
              this.activity('Local backup cleanup deferred', (error as Error).message, server.id);
            }
          }
        });
      } catch (error) {
        captured.set(server.id, error instanceof Error ? error : new Error('Scheduled backup failed.'));
        this.localRetryAt.set(server.id, Date.now() + 5 * 60_000);
        this.activity(
          "Scheduled backup could not run",
          (error as Error).message,
          server.id,
        );
      }
    }
    return captured;
  }
  private driveStatus(): DriveStatus {
    const backups=this.store.all<DriveBackupState>('drive-state').map(state=>
      state.status==='uploading' && state.backupId ? {...state,...this.driveProgress.get(state.backupId)} : state);
    if(this.settings().googleDriveMode==='api')return{...this.drive.status(),mode:'api',backups};
    const folder=this.store.get<DriveFolderIdentity>('drive-folder','selected');
    return{mode:'desktop',configured:!!folder,connected:!!folder&&!this.driveFolderError,connecting:false,error:this.driveFolderError,
      desktop:{...this.desktopDriveStatus,folder:folder?.path,recognized:folder?.recognized,warning:folder?.warning},backups};
  }
  private async refreshDriveDesktop(force=false):Promise<void> {
    if(this.closing)return;
    if(this.driveRefresh)return this.driveRefresh;
    if(!force&&Date.now()-this.driveRefreshedAt<15_000)return;
    const generation=this.driveGeneration;
    const refresh=(async()=>{
      try {
        const {installed,running,candidates}=await this.driveFolder.status();
        const folder=this.store.get<DriveFolderIdentity>('drive-folder','selected');
        if(folder)await this.driveFolder.validate(folder);
        if(generation===this.driveGeneration&&!this.closing){this.desktopDriveStatus={installed,running,candidates};this.driveFolderError=undefined;}
      }catch(error){if(generation===this.driveGeneration&&!this.closing)this.driveFolderError=(error as Error).message;}
      finally {if(generation===this.driveGeneration)this.driveRefreshedAt=Date.now();}
    })();
    this.driveRefresh=refresh;
    try {await refresh;}finally{if(this.driveRefresh===refresh)this.driveRefresh=undefined;}
  }
  private cancelDriveWork(){this.driveGeneration++;this.forcedDriveBackups.clear();this.folderAbort.abort();this.folderAbort=new AbortController();}
  private resetDriveStates(){for(const state of this.store.all<DriveBackupState>('drive-state'))this.store.remove('drive-state',state.serverId);}
  private backupServer(id: string): ServerRecord {
    const server=this.store.server(id);
    if(this.active.has(id)||['starting','stopping','installing'].includes(server.status))throw new Error('Wait for the current server operation to finish before creating a snapshot.');
    return server;
  }
  private queueSchedules(requested = false) {
    if(this.closing)return;
    if(this.scheduling) {
      if(requested) this.scheduleAgain = true;
      return;
    }
    this.scheduling=true;
    const task=(async()=>{
      const generation=this.driveGeneration;
      const captured=await this.scheduledBackups();
      // One snapshot per timer cycle. Never reuse a capture across account changes.
      if(!this.closing && generation===this.driveGeneration) await this.scheduledDriveBackups(captured);
    })().catch(error=>{
      if(this.closing)return;
      // A full or unavailable volume can prevent saving the failure itself.
      try { this.activity('Scheduled backup needs attention',(error as Error).message); }
      catch { console.warn('Ember could not persist the backup status. Check available disk space.'); }
    }).finally(()=>{
      this.scheduling=false;
      this.pending.delete(task);
      if (this.scheduleAgain) {this.scheduleAgain=false;this.queueSchedules();}
    });
    this.pending.add(task);
  }
  private saveDriveState(state: DriveBackupState) {this.store.put('drive-state',state.serverId,state);}
  private retireDriveCopies(serverId: string, removed: string[], kind: 'drive-receipt'|'drive-api-receipt') {
    for (const id of removed) {
      const backup = this.store.get<BackupRecord>('backup', id);
      if (backup?.serverId === serverId && (backup.reason === 'cloud' || backup.reason === 'scheduled')) {
        this.store.put('backup', id, { ...backup, driveSync: undefined, drive: undefined,
          driveExpiredAt: new Date().toISOString() } satisfies BackupRecord);
      }
      this.store.remove(kind, id);
    }
  }
  private async pendingDriveArchive(serverId: string, id?: string):Promise<BackupRecord | undefined> {
    const pending=id && this.store.get<BackupRecord>('backup',id);
    if(!pending || pending.serverId!==serverId || !['cloud','scheduled'].includes(pending.reason) ||
      pending.drive || pending.driveSync || pending.driveExpiredAt) return;
    const root=path.join(this.root,'backups');
    const archive=await safePath(root,relative(root,pending.path));
    try {
      // An interrupted transfer may have been waiting for hours. Verify the original
      // archive again before it can displace a known-good Drive copy.
      const info=await fs.lstat(archive);
      if(!info.isFile() || info.size!==pending.size) throw new Error('The local backup size changed.');
      await verifyBackupZip(archive);
      return pending;
    } catch (error) {
      const code=(error as NodeJS.ErrnoException).code;
      if(code && code!=='ENOENT' && !code.startsWith('Z_'))throw error;
      this.activity('Backup needs a fresh copy','The pending archive is missing or no longer passes verification. Ember will take a new snapshot.',serverId);
    }
  }
  private async scheduledDriveBackups(captured = new Map<string, BackupRecord | Error>()) {
    if(!this.settings().googleDriveBackupEnabled&&!this.forcedDriveBackups.size)return;
    if(this.settings().googleDriveMode==='desktop')await this.refreshDriveDesktop();
    if(this.closing||!this.driveStatus().connected||this.driveStatus().connecting)return;
    const settings=this.settings(),generation=this.driveGeneration;
    const current=()=>{
      if(this.closing||generation!==this.driveGeneration)return false;
      const status=this.driveStatus();
      return status.connected && !status.connecting;
    };
    const checkDestination=()=>{
      if(!current())throw new Error('Google Drive became unavailable. The local backup was kept for retry.');
    };
    for(const initial of this.store.servers()) {
      if(!current())break;
      if(!this.store.get('server',initial.id))continue;
      const forced=this.forcedDriveBackups.has(initial.id);
      if(!this.settings().googleDriveBackupEnabled&&!forced)continue;
      const prior=this.store.get<DriveBackupState>('drive-state',initial.id)??{serverId:initial.id,status:'idle' as const};
      const last= settings.googleDriveMode==='desktop'?prior.lastCopiedAt:prior.lastUploadedAt;
      const due=last?Date.parse(last)+settings.googleDriveBackupIntervalMinutes*60_000:0;
      const next=prior.status==='failed' ? (prior.retryAt ? Date.parse(prior.retryAt) : 0) : due;
      if(!forced&&next>Date.now()){
        if(prior.nextDueAt!==new Date(next).toISOString())this.saveDriveState({...prior,nextDueAt:new Date(next).toISOString()});
        continue;
      }
      if(this.active.has(initial.id)||this.locks.has(initial.id)||['starting','stopping','installing'].includes(initial.status)) {
        this.saveDriveState({...prior,status:'waiting',nextDueAt:new Date(due||Date.now()).toISOString(),error:undefined});
        continue;
      }
      let state:DriveBackupState={...prior,status:'creating',error:undefined,retryAt:undefined,retentionWarning:undefined};
      this.saveDriveState(state);
      let uploadId:string|undefined;
      try {
        const backup=await this.locked(initial.id,async()=>{
          const server=this.backupServer(initial.id);
          const pending=await this.pendingDriveArchive(server.id,state.backupId);
          if(pending)return pending;
          if(!current())throw new Error('Drive destination changed while preparing the backup.');
          const local=captured.get(server.id);
          if(local instanceof Error)throw local;
          if(local && this.store.get('backup',local.id))return local;
          return this.backup(server,'Google Drive backup','cloud');
        });
        state={...state,status:'uploading',destination:settings.googleDriveMode,backupId:backup.id,bytes:0,total:backup.size,snapshot:backup.snapshot};
        checkDestination();
        this.saveDriveState(state);
        uploadId=backup.id;this.uploadingBackups.add(uploadId);
        let lastProgress=0;
        const progress=(bytes:number,total:number)=>{
          if((Date.now()-lastProgress>500||bytes===total)&&this.uploadingBackups.has(backup.id)&&current()){
            lastProgress=Date.now();
            // The resume point is the verified ZIP. Byte counts are only for display.
            this.driveProgress.set(backup.id,{bytes,total});
          }
        };
        const archive=await safePath(path.join(this.root,'backups'),relative(path.join(this.root,'backups'),backup.path));
        checkDestination();
        if(settings.googleDriveMode==='desktop'){
          const folder=this.store.get<DriveFolderIdentity>('drive-folder','selected');if(!folder)throw new Error('Choose your Google Drive folder before backing up.');
          const copied=await this.driveFolder.copy({source:archive,backupId:backup.id,serverId:initial.id,folder},progress,this.folderAbort.signal);
          checkDestination();
          const time=new Date().toISOString();
          const completed:BackupRecord={...backup,driveSync:{path:copied.path,sha256:copied.sha256,copiedAt:time}};
          this.store.put('backup',backup.id,completed);
          this.store.put('drive-receipt',backup.id,driveFolderReceipt(completed)!);
          try {
            const receipts=this.store.all<DriveFolderReceipt>('drive-receipt').filter(r=>r.serverId===initial.id);
            const removed=await this.driveFolder.prune(folder,initial.id,receipts,this.folderAbort.signal,backup.id);
            if(this.closing||generation!==this.driveGeneration)break;
            this.retireDriveCopies(initial.id,removed,'drive-receipt');
          } catch (error) {
            if(this.closing||generation!==this.driveGeneration)break;
            state.retentionWarning='Backup copied. Cleanup of older Drive backups will retry after the next copy. '+(error as Error).message;
            this.activity('Drive cleanup deferred',state.retentionWarning,initial.id);
          }
          this.saveDriveState({...state,status:'sync-pending',lastCopiedAt:time,copyPath:copied.path,lastUploadedAt:undefined,fileId:undefined,webViewLink:undefined,nextDueAt:new Date(Date.now()+settings.googleDriveBackupIntervalMinutes*60_000).toISOString(),bytes:backup.size,total:backup.size,error:undefined,retryAt:undefined});
          this.activity('Backup copied to Google Drive folder',`${initial.name}: local copy checksum verified. Google Drive for desktop manages cloud sync.`,initial.id);
        }else{
          const uploaded=await this.drive.upload({path:archive,id:backup.id,serverId:initial.id,serverName:initial.name,createdAt:backup.createdAt},progress);
          checkDestination();
          const time=new Date().toISOString();
          this.store.put('backup',backup.id,{...backup,drive:{fileId:uploaded.id,webViewLink:uploaded.webViewLink!,uploadedAt:time}} satisfies BackupRecord);
          if(uploaded.md5Checksum&&uploaded.parents?.length===1) {
            const receipt:DriveApiReceipt={serverId:initial.id,backupId:backup.id,createdAt:backup.createdAt,
              fileId:uploaded.id,parentId:uploaded.parents[0],bytes:backup.size,md5:uploaded.md5Checksum.toLowerCase()};
            this.store.put('drive-api-receipt',backup.id,receipt);
            try {
              const removed=await this.drive.prune(receipt,this.store.all<DriveApiReceipt>('drive-api-receipt'));
              if(this.closing||generation!==this.driveGeneration)break;
              this.retireDriveCopies(initial.id,removed,'drive-api-receipt');
            } catch(error) {
              if(this.closing||generation!==this.driveGeneration)break;
              state.retentionWarning='Backup uploaded. Cleanup of older Drive backups will retry after the next upload. '+(error as Error).message;
              this.activity('Drive cleanup deferred',state.retentionWarning,initial.id);
            }
          }
          this.saveDriveState({...state,status:'complete',lastUploadedAt:time,lastCopiedAt:undefined,copyPath:undefined,nextDueAt:new Date(Date.now()+settings.googleDriveBackupIntervalMinutes*60_000).toISOString(),fileId:uploaded.id,webViewLink:uploaded.webViewLink,bytes:backup.size,total:backup.size,error:undefined,retryAt:undefined});
          this.activity('Google Drive backup verified',`${initial.name}: uploaded and checksum verified.`,initial.id);
        }
        this.forcedDriveBackups.delete(initial.id);
        // Local retention is independent of the five verified copies kept in Drive.
        const older=this.store.backups(initial.id)
          .filter(b=>b.reason==='cloud'&&(b.drive||b.driveSync||b.driveExpiredAt))
          .sort((a,b)=>Number(b.id===backup.id)-Number(a.id===backup.id))
          .slice(settings.backupRetention);
        for(const old of older){try{await fs.rm(await safePath(path.join(this.root,'backups'),relative(path.join(this.root,'backups'),old.path)),{force:true});this.store.remove('backup',old.id);}catch(error){this.activity('Local backup retention deferred',(error as Error).message,initial.id);}}
      } catch(error) {
        if(generation!==this.driveGeneration)break;
        this.forcedDriveBackups.delete(initial.id);
        this.saveDriveState({...state,status:'failed',error:this.closing?'Backup transfer interrupted by application shutdown. Local backup retained.':(error as Error).message,retryAt:new Date(Date.now()+5*60_000).toISOString()});
        if(!this.closing)this.activity('Google Drive backup will retry',(error as Error).message,initial.id);
      } finally {
        if(uploadId){this.uploadingBackups.delete(uploadId);this.driveProgress.delete(uploadId);}
      }
    }
  }
  private fileProtected(relativePath: string) {
    const p = validateRelative(relativePath).join('/').toLowerCase();
    return (
      p.split("/").some((x) => x.startsWith(".ember")) ||
      p === "eula.txt" ||
      /^(mods|libraries|versions|plugins)(\/|$)/.test(p) ||
      /\.(jar|exe|dll|bat|cmd|ps1|sh)$/.test(p)
    );
  }
  private async listFiles(id: string, rel: string): Promise<FileEntry[]> {
    const server = this.store.server(id);
    const base = await safePath(server.directory, rel);
    const entries = await fs.readdir(base, { withFileTypes: true });
    const result: FileEntry[] = [];
    for (const e of entries) {
      if (e.isSymbolicLink() || e.name.startsWith(".ember")) continue;
      const full = await safePath(
        server.directory,
        [rel, e.name].filter(Boolean).join("/"),
      );
      const stat = await fs.stat(full);
      result.push({
        name: e.name,
        path: [rel, e.name].filter(Boolean).join("/"),
        directory: e.isDirectory(),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      });
    }
    return result.sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name),
    );
  }
  private async worlds(id: string): Promise<WorldRecord[]> {
    const s = this.store.server(id);
    const props = await readProperties(s.directory);
    const names = await fs.readdir(s.directory, { withFileTypes: true });
    const result: WorldRecord[] = [];
    for (const name of names) {
      if (
        name.isDirectory() &&
        !name.isSymbolicLink() &&
        (await exists(path.join(s.directory, name.name, "level.dat")))
      )
        result.push({
          name: name.name,
          active: name.name === (props["level-name"] || "world"),
          size: await directorySize(await safePath(s.directory, name.name)),
        });
    }
    return result;
  }
  private async worldAction(input: Commands["worlds.action"]["input"]) {
    return this.locked(input.serverId, async () => {
      const server = this.stopped(input.serverId);
      const target = await safePath(server.directory, input.name);
      if (input.action === "switch") {
        if (!(await exists(path.join(target, "level.dat"))))
          throw new Error("This folder does not contain a Minecraft world.");
        await this.backup(
          server,
          "Before switching worlds",
          "pre-modification",
        );
        await writeProperties(server.directory, { "level-name": input.name });
      } else if (input.action === "export") {
        if (!(await exists(path.join(target, "level.dat"))))
          throw new Error("World not found.");
        const zip = path.join(
          this.root,
          "exports",
          `${server.id}-${input.name}-${Date.now()}.zip`,
        );
        await zipDirectory(target, zip);
        await this.desktop.exportFile(zip, `${input.name}.zip`);
      } else {
        if (await exists(target))
          throw new Error("A folder with that name already exists.");
        if (input.action === "create") {
          await this.backup(
            server,
            "Before creating a world",
            "pre-modification",
          );
          await fs.mkdir(target);
          await writeProperties(server.directory, { "level-name": input.name });
        }
        if (input.action === "duplicate") {
          if (!input.source) throw new Error("Choose the source world.");
          const source = await safePath(server.directory, input.source);
          if (!(await exists(path.join(source, "level.dat"))))
            throw new Error("Source world not found.");
          await fs.cp(source, target, {
            recursive: true,
            force: false,
            errorOnExist: true,
            filter: async (p) => {
              await safePath(source, relative(source, p));
              return path.basename(p) !== "session.lock";
            },
          });
        }
        if (input.action === "import") {
          if (!input.source) throw new Error("Choose a world ZIP.");
          const stage=await safePath(server.directory,`.ember-world-import-${randomUUID()}`);
          try {
            await extractZip(input.source,stage,{maxBytes:64*1024**3});
            let source=stage;
            if(!await exists(path.join(stage,'level.dat'))){
              const candidates=[];
              for(const entry of await fs.readdir(stage,{withFileTypes:true}))if(entry.isDirectory()&&await exists(path.join(stage,entry.name,'level.dat')))candidates.push(await safePath(stage,entry.name));
              if(candidates.length!==1)throw new Error('The ZIP must contain one Minecraft world, identified by level.dat.');
              source=candidates[0];
            }
            await fs.rename(source,target);
          } finally { await fs.rm(stage,{recursive:true,force:true}); }
        }
      }
      this.saveServer({ ...server, runtimeVerified: false });
      return this.worlds(server.id);
    });
  }
  private async exportPack(server: ServerRecord) {
    if(!['fabric','quilt','forge','neoforge'].includes(server.kind))throw new Error('MRPACK export is available for modded servers. Plugins stay with the server and do not form a client modpack.');
    const mods = this.store.mods(server.id).filter((m) => m.enabled || m.metadata?.environment==='client');
    const unsupported = mods.filter(
      (m) => !m.downloadUrl || m.provider !== "modrinth",
    );
    if (unsupported.length)
      throw new Error(
        `Cannot redistribute files without an authorized export URL: ${unsupported.map((m) => m.name).join(", ")}. Export supports Modrinth-sourced mods; local and CurseForge JARs are not bundled.`,
      );
    const files = [];
    const clientIndex=await safePath(server.directory,'.ember-client-index.json');
    if(await exists(clientIndex)){
      if((await fs.stat(clientIndex)).size>8*1024*1024)throw new Error('Original client manifest exceeds the export inspection limit.');
      const original=parseMrpack(JSON.parse(await fs.readFile(clientIndex,'utf8')));
      for(const file of original.files)if(file.env?.server==='unsupported'&&file.env?.client!=='unsupported')files.push(file);
    }
    for (const mod of mods) {
      const file = await safePath(server.directory, `mods/${mod.file}`);
      files.push({
        path: `mods/${mod.file.replace(/\.disabled$/,'')}`,
        hashes: await fileHashes(file),
        downloads: [mod.downloadUrl],
        fileSize: (await fs.stat(file)).size,
        env: {
          client:
            mod.metadata?.environment === "server" ? "unsupported" : "required",
          server: mod.metadata?.environment==='client'?'unsupported':'required',
        },
      });
    }
    const loaderKey: { [key: string]: string } = {
      fabric: "fabric-loader",
      quilt: "quilt-loader",
      forge: "forge",
      neoforge: "neoforge",
    };
    const dependencies: Record<string, string> = {
      minecraft: server.minecraftVersion,
    };
    if (loaderKey[server.kind] && server.loaderVersion)
      dependencies[loaderKey[server.kind]] = server.loaderVersion;
    const manifest = {
      formatVersion: 1,
      game: "minecraft",
      versionId: new Date().toISOString(),
      name: server.name,
      summary:
        "Exported from Ember. Server-only mods are marked for compatible launchers.",
      files,
      dependencies,
    };
    const destination = path.join(
      this.root,
      "exports",
      `${server.id}-${Date.now()}.mrpack`,
    );
    const zip = new yazl.ZipFile();
    zip.addBuffer(
      Buffer.from(JSON.stringify(manifest, null, 2)),
      "modrinth.index.json",
    );
    // Include only configuration folders, never worlds, player data, credentials or executables.
    for (const folder of ["config", "defaultconfigs"]) {
      const dir = path.join(server.directory, folder);
      if (!(await exists(dir))) continue;
      const add = async (base: string) => {
        for (const entry of await fs.readdir(base, { withFileTypes: true })) {
          const p = await safePath(
            server.directory,
            relative(server.directory, path.join(base, entry.name)),
          );
          if (entry.isDirectory()) await add(p);
          else if (
            entry.isFile() &&
            !/\.(jar|exe|dll|bat|cmd|ps1|sh)$/i.test(p)
          )
            zip.addFile(p, "overrides/" + relative(server.directory, p));
        }
      };
      await add(dir);
    }
    zip.end();
    await pipeline(
      zip.outputStream,
      createWriteStream(destination, { flags: "wx" }),
    );
    return (
      (await this.desktop.exportFile(
        destination,
        `${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}.mrpack`,
      )) || destination
    );
  }
  invoke<K extends CommandName>(method:K,input:Commands[K]['input']):Promise<Commands[K]['output']> {
    const operation=this.execute(method,input);
    this.pending.add(operation);
    return operation.finally(()=>this.pending.delete(operation));
  }
  private async execute<K extends CommandName>(
    method: K,
    input: Commands[K]["input"],
  ): Promise<Commands[K]["output"]> {
    const p = input as any;
    let result: unknown;
    if (this.closing) throw new Error("Application is shutting down.");
    switch (method) {
      case "app.copy":
        if (!this.desktop.copyText) throw new Error("Clipboard unavailable. Select the text and press Ctrl+C.");
        await this.desktop.copyText(p.text);
        break;
      case "app.bootstrap":
        result = this.bootstrap();
        break;
      case "playit.status":
        result = this.playit.status(); break;
      case "playit.setup":
        this.playit.setup(); result = this.playit.status(); break;
      case "playit.reopen":
        await this.playit.reopen(); result = this.playit.status(); break;
      case "playit.cancel":
        this.playit.cancel(); result = this.playit.status(); break;
      case "playit.manage":
        await this.playit.manage(); result = this.playit.status(); break;
      case "playit.disconnect":
        await this.playit.disconnect(); result = this.playit.status(); break;
      case "playit.retry":
        this.playit.retry(); result = this.playit.status(); break;
      case "playit.defaults":
        this.playit.defaults(p.autoShareNew); result = this.playit.status(); break;
      case "playit.share":
        this.playit.setShare(p.id,p.enabled,p.slotId); result = this.playit.status(); break;
      case "playit.reserve":
        this.playit.reserve(); result = this.playit.status(); break;
      case "playit.importSlot":
        this.playit.importSlot(p.candidateId); result = this.playit.status(); break;
      case "playit.releaseSlot":
        await this.playit.releaseSlot(p.slotId); result = this.playit.status(); break;
      case "playit.release":
        await this.playit.release(p.id); result = this.playit.status(); break;
      case "app.settings": {
        const { curseforgeApiKey, ...changes } = p;
        if(changes.googleDriveMode&&changes.googleDriveMode!==this.settings().googleDriveMode){this.driveSelection++;this.cancelDriveWork();await this.drive.disconnect();this.resetDriveStates();}
        if (curseforgeApiKey !== undefined)
          this.desktop.setKey(curseforgeApiKey.trim());
        if (changes.storagePath) {
          if (!path.isAbsolute(changes.storagePath))
            throw new Error("Storage must be an absolute directory.");
          await fs.mkdir(path.join(changes.storagePath, "servers"), {
            recursive: true,
          });
          await safePath(changes.storagePath, "servers");
        }
        const settings = { ...this.settings(), ...changes };
        this.validateMemory(256, settings.defaultMemory);
        this.store.put("settings", "app", settings);
        this.downloads.setConcurrency(settings.downloadConcurrency);
        if (changes.backgroundPackIndex !== undefined) this.catalog.setIndexUpdates(settings.backgroundPackIndex);
        result = this.settings();
        break;
      }
      case "app.pickFile":
        result = await this.desktop.pickFile(p.type);
        break;
      case "app.openExternal": {
        const url = new URL(p.url);
        if (url.protocol !== "https:")
          throw new Error("Only HTTPS project and help links can be opened.");
        await this.desktop.openExternal(p.url);
        break;
      }
      case "app.runtimes":
        result = await this.java.list();
        break;
      case "drive.status":
        if(this.settings().googleDriveMode==='desktop')await this.refreshDriveDesktop();
        result = this.driveStatus();
        break;
      case "drive.desktop.open":
        await this.driveFolder.launch();await this.refreshDriveDesktop(true);result=this.driveStatus();break;
      case "drive.desktop.connect": {
        const selection=++this.driveSelection;
        await this.refreshDriveDesktop(true);
        let folder=p.folder as string|undefined;
        if(!folder){
          if(this.desktopDriveStatus.candidates.length!==1)throw new Error(this.desktopDriveStatus.candidates.length?'Choose the Google Drive folder for the account you want to use.':'Open Google Drive, sign in, then choose your synced Drive folder.');
          folder=this.desktopDriveStatus.candidates[0].path;
        }
        const identity=await this.driveFolder.configure(folder);
        if(this.closing||selection!==this.driveSelection)throw new Error('Drive folder selection was cancelled.');
        this.cancelDriveWork();
        if(this.drive.status().connected||this.drive.status().connecting)await this.drive.disconnect();
        if(this.closing||selection!==this.driveSelection)throw new Error('Drive folder selection was cancelled.');
        this.store.put('drive-folder','selected',identity);
        this.store.put('settings','app',{...this.settings(),googleDriveMode:'desktop'});
        this.driveFolderError=undefined;this.resetDriveStates();
        this.activity('Google Drive folder selected','Backups will be copied here on your timer. Google Drive for desktop manages cloud sync.');
        this.queueSchedules(true);result=this.driveStatus();break;
      }
      case "drive.desktop.openFolder": {
        const folder=this.store.get<DriveFolderIdentity>('drive-folder','selected');if(!folder)throw new Error('Choose a Google Drive folder first.');
        await this.driveFolder.validate(folder);
        if(p.serverId)this.store.server(p.serverId);
        const directory=await safePath(folder.path,['Ember Backups',p.serverId].filter(Boolean).join('/'));
        if(!await exists(directory))throw new Error('No backup has been copied to that folder yet.');
        await this.desktop.openFolder(directory);break;
      }
      case "drive.configure": {
        const selection=++this.driveSelection;
        let clientId=p.clientId,clientSecret=p.clientSecret;
        if(p.credentialsFile){
          const stat=await fs.stat(p.credentialsFile);
          if(!stat.isFile()||stat.size>32768)throw new Error('Choose the small OAuth Desktop client JSON downloaded from Google Cloud.');
          let value:any;
          try{value=JSON.parse(await fs.readFile(p.credentialsFile,'utf8'));}catch{throw new Error('The selected file is not valid OAuth client JSON.');}
          if(!value.installed||typeof value.installed.client_id!=='string')throw new Error('Choose Google OAuth credentials for a Desktop app, not a web or service account.');
          clientId=value.installed.client_id;clientSecret=typeof value.installed.client_secret==='string'?value.installed.client_secret:undefined;
        }
        if(typeof clientId!=='string')throw new Error('Enter an OAuth Desktop client ID or import its Google Cloud JSON file.');
        if(this.closing||selection!==this.driveSelection)throw new Error('Drive configuration was cancelled.');
        this.drive.configure(clientId,clientSecret);this.cancelDriveWork();this.store.put('settings','app',{...this.settings(),googleDriveMode:'api'});this.resetDriveStates();result=this.driveStatus();break;
      }
      case "drive.connect":
        if(this.settings().googleDriveMode==='desktop')throw new Error('Use Google Drive for desktop to sign in, then choose its synced folder.');
        this.driveSelection++;
        this.cancelDriveWork();
        await this.drive.connect();
        this.resetDriveStates();
        this.activity('Google Drive connected','Automatic backups use your configured interval while Ember is open.');
        this.queueSchedules(true);result=this.driveStatus();break;
      case "drive.disconnect":
        this.driveSelection++;
        this.cancelDriveWork();
        if(this.settings().googleDriveMode==='desktop'){this.store.remove('drive-folder','selected');this.driveFolderError=undefined;}
        else await this.drive.disconnect();
        this.resetDriveStates();
        this.activity('Google Drive disconnected','Local backups and destination copies are preserved.');result=this.driveStatus();break;
      case "drive.backupNow": {
        if(this.settings().googleDriveMode==='desktop')await this.refreshDriveDesktop(true);
        if(!this.driveStatus().connected)throw new Error(this.driveFolderError||'Connect Google Drive in Settings first.');
        if(this.driveStatus().connecting)throw new Error('Finish Google sign-in before starting a backup.');
        const servers=p.serverId?[this.store.server(p.serverId)]:this.store.servers();
        let requested=false;
        for(const server of servers){
          const prior=this.store.get<DriveBackupState>('drive-state',server.id);
          if(this.scheduling && (this.forcedDriveBackups.has(server.id) || prior&&['creating','uploading'].includes(prior.status)))continue;
          requested=true;
          this.forcedDriveBackups.add(server.id);this.saveDriveState({...prior,serverId:server.id,status:'waiting',retryAt:undefined,error:undefined,nextDueAt:new Date().toISOString()});
        }
        if(requested)this.queueSchedules(true);
        result=this.driveStatus();break;
      }
      case "app.installJava":
        result = await this.java.ensure(p.major);
        break;
      case "catalog.search":
        result = await this.catalog.search(p);
        break;
      case "catalog.indexPacks":
        result = await this.catalog.indexPacks(p);
        break;
      case "catalog.project":
        result = await this.catalog.project(p.provider, p.id);
        break;
      case "catalog.versions":
        result = await this.catalog.versions(
          p.provider,
          p.id,
          p.minecraftVersion,
          p.loader,
        );
        break;
      case "software.versions":
        result = await this.installer.versions(p.kind, p.minecraftVersion);
        break;
      case "server.create":
        result = await this.create(p);
        break;
      case "server.get":
        result = await this.detail(p.id);
        break;
      case "server.launch":
        result = await this.action(p.id, "start", undefined, p);
        break;
      case "server.action":
        result = await this.action(p.id, p.action);
        break;
      case "server.automation": {
        const previous=this.store.server(p.id);
        if(p.autoStart===false&&previous.autoStart||p.autoRestart===false&&previous.autoRestart)await this.automation.cancel(p.id);
        const server=this.store.server(p.id);
        result={...server,...(p.autoStart!==undefined?{autoStart:p.autoStart}:{}),...(p.autoRestart!==undefined?{autoRestart:p.autoRestart}:{})};
        this.saveServer(result as ServerRecord);break;
      }
      case "server.command":
        this.runtime.command(p.id, p.command);
        break;
      case "server.update":
        result = await this.locked(p.id, async () => {
          let s = this.stopped(p.id);
          this.validateMemory(
            p.minMemory ?? s.minMemory,
            p.maxMemory ?? s.maxMemory,
          );
          if (
            p.jvmArgs?.some(
              (x: string) =>
                /[\r\n\0]/.test(x) ||
                !x.startsWith("-") ||
                /^-Xms|^-Xmx|^-jar|^-cp|^-classpath|^-javaagent|^-agentlib|^-agentpath|^--class-path/i.test(
                  x,
                ),
            )
          )
            throw new Error(
              "Unsupported or unsafe JVM argument. Configure RAM using the memory controls.",
            );
          let reservedPort: number | undefined;
          try {
            if (p.properties) {
              validateProperties(p.properties);
              const port = +p.properties["server-port"];
              if (port && port !== s.port) reservedPort = this.nextPort(port);
              await writeProperties(s.directory, p.properties);
              if (s.kind === "velocity") await writeProxyProperties(s, p.properties);
              if (port) s.port = port;
            }
            s = {
              ...s,
              name: p.name ?? s.name,
              minMemory: p.minMemory ?? s.minMemory,
              maxMemory: p.maxMemory ?? s.maxMemory,
              jvmArgs: p.jvmArgs ?? s.jvmArgs,
              runtimeVerified: false,
            };
            this.saveServer(s);
            return s;
          } finally {
            if (reservedPort !== undefined) this.reservedPorts.delete(reservedPort);
          }
        });
        break;
      case "server.delete":
        await this.deleteServer(p.id, p.confirmation);
        break;
      case "server.import":
        result = await this.importServer(p);
        break;
      case "server.updates": {
        const s = this.store.server(p.id);
        if (s.provider && s.projectId && s.versionId) {
          const [current, versions] = await Promise.all([
            this.catalog.version(s.provider, s.projectId, s.versionId),
            this.catalog.versions(
              s.provider,
              s.projectId,
              s.minecraftVersion,
              s.kind,
            ),
          ]);
          result = versions.filter(
            (v) =>
              v.id !== s.versionId &&
              Date.parse(v.publishedAt) > Date.parse(current.publishedAt),
          );
        } else result = [];
        break;
      }
      case "mod.add":
      case "mod.local":
      case "mod.toggle":
      case "mod.remove":
        result = await this.locked(p.serverId, async () => {
          const s = this.stopped(p.serverId);
          if (
            ![
              "fabric",
              "quilt",
              "forge",
              "neoforge",
              "paper",
              "purpur",
              "folia",
              "velocity",
            ].includes(s.kind)
          )
            throw new Error(
              "This server does not support mods or plugins. Create a compatible modded or plugin server first.",
            );
          const prior = await scanMods(
            s.directory,
            this.store.mods(s.id),
            s.kind,
            s.minecraftVersion,
          );
          if (method === "mod.add")
            return this.mods.add(
              s,
              prior,
              p.provider,
              p.projectId,
              p.versionId,
            );
          if (method === "mod.local") return this.mods.local(s, prior, p.path);
          if (method === "mod.toggle")
            return this.mods.toggle(s, prior, p.file, p.enabled);
          return this.mods.remove(s, prior, p.file);
        });
        break;
      case "mod.export":
        result = await this.locked(p.serverId, () =>
          this.exportPack(this.stopped(p.serverId)),
        );
        break;
      case "files.list":
        result = await this.listFiles(p.serverId, p.path);
        break;
      case "files.read": {
        const s = this.store.server(p.serverId);
        if (this.fileProtected(p.path))
          throw new Error(
            "This file is managed by Ember. Use its dedicated settings or mod controls.",
          );
        const file = await safePath(s.directory, p.path);
        if ((await fs.stat(file)).size > 2 * 1024 * 1024)
          throw new Error(
            "Text editor is limited to 2 MB. Export the file to inspect it.",
          );
        const content = await fs.readFile(file, "utf8");
        if (content.includes("\0"))
          throw new Error("This is a binary file. Export it instead.");
        result = content;
        break;
      }
      case "files.write":
      case "files.mkdir":
      case "files.rename":
      case "files.import":
        await this.locked(p.serverId, async () => {
          const s = this.stopped(p.serverId);
          if (
            this.fileProtected(p.path) ||
            (p.destination && this.fileProtected(p.destination))
          )
            throw new Error(
              "Use dedicated mod and server controls for managed files.",
            );
          const file = await safePath(s.directory, p.path);
          if (method === "files.mkdir")
            await fs.mkdir(file, { recursive: false });
          if (method === "files.write") {
            if (validateRelative(p.path).join('/').toLowerCase() === "server.properties") {
              const { parseProperties } = await import("./properties");
              const props = parseProperties(p.content);
              validateProperties(props);
              if (+props["server-port"] !== s.port)
                throw new Error("Change the port through Server Settings.");
            }
            await this.backup(
              s,
              "Before editing " + p.path,
              "pre-modification",
            );
            const temporary = await safePath(
              s.directory,
              p.path + ".ember-" + randomUUID() + ".tmp",
            );
            try {
              await fs.writeFile(temporary, p.content, { flag: "wx" });
              await fs.rename(temporary, file);
            } finally {
              await fs.rm(temporary, { force: true });
            }
          }
          if (method === "files.rename") {
            const target = await safePath(s.directory, p.destination);
            if (await exists(target))
              throw new Error("Destination already exists.");
            await this.backup(
              s,
              "Before renaming " + p.path,
              "pre-modification",
            );
            await fs.rename(file, target);
          }
          if (method === "files.import") {
            if (
              !/\.(json|toml|properties|txt|yml|yaml|conf|cfg|xml|png|dat|mca)$/i.test(
                p.source,
              )
            )
              throw new Error(
                "Import configuration files here. Use Import JAR for mods and Import World for worlds.",
              );
            const target = (await fs.stat(file)).isDirectory()
              ? await safePath(
                  s.directory,
                  [p.path, path.basename(p.source)].filter(Boolean).join("/"),
                )
              : file;
            if(this.fileProtected(relative(s.directory,target)))throw new Error('Use dedicated mod and server controls for managed files.');
            if (await exists(target))
              throw new Error("Destination already exists. Rename it first.");
            await fs.copyFile(p.source, target);
          }
          this.saveServer({ ...s, runtimeVerified: false });
        });
        break;
      case "files.export": {
        const s = this.store.server(p.serverId);
        const file = await safePath(s.directory, p.path);
        if ((await fs.stat(file)).isDirectory())
          throw new Error(
            "Select a file to export, or use Worlds / Backups for directories.",
          );
        result = await this.desktop.exportFile(file, path.basename(file));
        break;
      }
      case "worlds.list":
        result = await this.worlds(p.serverId);
        break;
      case "worlds.action":
        result = await this.worldAction(p);
        break;
      case "backup.create":
        result = await this.locked(p.serverId, () =>
          this.backup(this.backupServer(p.serverId), p.name),
        );
        break;
      case "backup.restore": {
        const b = this.store.get<BackupRecord>("backup", p.id);
        if (!b) throw new Error("Backup not found.");
        await this.locked(b.serverId, async () => {
          const archived = !this.store.get<ServerRecord>("server", b.serverId)
            ? this.store.get<ServerRecord>("archived-server", b.serverId)
            : undefined;
          const s = archived || this.stopped(b.serverId);
          if (p.confirmation !== s.name)
            throw new Error(
              "Type the exact server name to confirm restoration.",
            );
          if (archived) return this.restoreArchived(archived,b);
          await this.backup(s, "Before restoring " + b.name, "pre-restore");
          await this.backups.restore(s,b);
          let mods: ModRecord[] = [];
          try {
            mods = JSON.parse(
              await fs.readFile(
                path.join(s.directory, ".ember-mods.json"),
                "utf8",
              ),
            );
          } catch {}
          this.store.put(
            "mods",
            s.id,
            await scanMods(s.directory, mods, s.kind, s.minecraftVersion),
          );
          await writeProperties(s.directory, { "server-port": String(s.port) });
          if(s.kind==='velocity')await writeProxyProperties(s,{'server-port':String(s.port),'server-ip':'127.0.0.1','enable-query':'false'});
          if(s.kind!=='velocity')await fs.writeFile(
            path.join(s.directory, "eula.txt"),
            `eula=${s.eulaAccepted}\n`,
          );
          this.saveServer({
            ...s,
            status: s.eulaAccepted || s.kind==='velocity' ? "stopped" : "awaiting-eula",
            runtimeVerified: false,
            error: undefined,
          });
          this.activity("Backup restored", b.name, s.id);
        });
        break;
      }
      case "backup.delete": {
        const b = this.store.get<BackupRecord>("backup", p.id);
        if (!b) throw new Error("Backup not found.");
        if(this.uploadingBackups.has(b.id))throw new Error('This snapshot is being transferred to Google Drive. Wait for the transfer to finish before deleting its local copy.');
        await this.locked(b.serverId,async()=>{
          await fs.rm(
            await safePath(
              path.join(this.root, "backups"),
              relative(path.join(this.root, "backups"), b.path),
            ),
          );
          this.store.remove("backup", p.id);
          if(!this.store.backups(b.serverId).length && this.store.get("archived-server",b.serverId))
            this.store.remove("archived-server",b.serverId);
        });
        break;
      }
      case "download.action":
        this.downloads.action(p.id, p.action);
        break;
      default:
        throw new Error("Unsupported command.");
    }
    return result as Commands[K]["output"];
  }
  private async importServer(p: Commands["server.import"]["input"]) {
    const s = this.newRecord({
      name: p.name,
      kind: p.kind,
      minecraftVersion: p.minecraftVersion,
    });
    try {
      await fs.mkdir(path.dirname(s.directory), { recursive: true });
      if ((await fs.stat(p.path)).isDirectory()) {
        await fs.cp(p.path, s.directory, {
          recursive: true,
          errorOnExist: true,
          force: false,
          filter: async (source) => {
            const rel = relative(p.path, source);
            await safePath(p.path, rel);
            return !rel
              .split("/")
              .some((part) => part.toLowerCase().startsWith(".ember"));
          },
        });
      } else {
        await extractZip(p.path, s.directory, { maxBytes: 64 * 1024 ** 3 });
        const removeForeignState = async (dir: string): Promise<void> => {
          for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const full = await safePath(
              s.directory,
              relative(s.directory, path.join(dir, entry.name)),
            );
            if (entry.name.toLowerCase().startsWith(".ember"))
              await fs.rm(full, {
                recursive: entry.isDirectory(),
                force: true,
              });
            else if (entry.isDirectory()) await removeForeignState(full);
          }
        };
        await removeForeignState(s.directory);
      }
      const jar = p.jar || "server.jar";
      if (!jar.toLowerCase().endsWith(".jar"))
        throw new Error("Choose the relative executable server JAR.");
      await fs.access(await safePath(s.directory, jar));
      const major = requiredJava(p.minecraftVersion, p.kind);
      const java = await this.java.ensure(major);
      s.javaVersion = major;
      s.launch = {
        javaPath: java.path,
        cwd: s.directory,
        args: ["-jar", jar, ...(s.kind==='velocity'?[]:['nogui'])],
      };
      s.status = s.kind==='velocity'?'stopped':"awaiting-eula";
      await writeProperties(s.directory, {
        "server-port": String(s.port),
        "server-ip": "127.0.0.1",
        "online-mode": "true",
        "enable-rcon": "false",
        "enable-query": "false",
      });
      if(s.kind!=='velocity')await fs.writeFile(path.join(s.directory, "eula.txt"), "eula=false\n");
      if(s.kind==='velocity')await writeProxyProperties(s,{'server-port':String(s.port),'server-ip':'127.0.0.1','online-mode':'true','enable-query':'false'});
      this.store.put("mods", s.id, await scanMods(s.directory, [], s.kind, s.minecraftVersion));
      this.saveServer(s);
      this.activity(
        "Existing server imported",
        `${s.name}; original files were preserved.`,
        s.id,
      );
      return s;
    } catch (error) {
      s.status = "failed";
      s.error = (error as Error).message;
      this.saveServer(s);
      throw error;
    }
  }
  async shutdown() {
    this.closing = true;
    this.driveSelection++;
    this.shutdownAbort.abort();
    this.folderAbort.abort();
    this.driveFolder.shutdown();
    this.drive.shutdown();
    if (this.scheduler) clearInterval(this.scheduler);
    await Promise.all([
      this.playit.shutdown(),
      this.automation.shutdown(),
      this.downloads.shutdown(),
      this.catalog.shutdown(),
      this.runtime.shutdown(),
      stopJavaHelpers(),
    ]);
    await Promise.allSettled([...this.active.values(),...this.pending]);
    if(this.driveRefresh)await this.driveRefresh;
    this.store.close();
  }
}
