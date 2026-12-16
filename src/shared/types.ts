export type Provider = 'modrinth' | 'curseforge';
export type ServerKind = 'vanilla' | 'paper' | 'purpur' | 'folia' | 'fabric' | 'forge' | 'neoforge' | 'quilt' | 'velocity' | 'custom';
export type ServerStatus = 'installing' | 'awaiting-eula' | 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'failed';
export type InstallPhase = 'preparing' | 'resolving' | 'java' | 'server' | 'loader' | 'mods' | 'overrides' | 'compatibility' | 'awaiting-eula' | 'validating' | 'ready' | 'failed' | 'rolling-back';
export interface LaunchSpec { javaPath: string; args: string[]; cwd: string; }
export interface ServerRecord {
  id: string; name: string; kind: ServerKind; minecraftVersion: string; loaderVersion?: string;
  directory: string; status: ServerStatus; port: number; minMemory: number; maxMemory: number;
  javaVersion?: number; launch?: LaunchSpec; eulaAccepted: boolean; createdAt: string; lastPlayed?: string;
  iconUrl?: string; provider?: Provider; projectId?: string; versionId?: string; modpackName?: string;
  runtimeVerified: boolean; error?: string; description?: string; jvmArgs: string[];
  preserveFabricClientArtifacts?: boolean;
  autoStart?: boolean; autoRestart?: boolean;
  recovery?: {attempts:number;nextAttemptAt?:string;paused?:boolean;error?:string};
}
export interface ServerStats { serverId: string; cpu: number; memory: number; uptime: number; players?: number; maxPlayers?: number; tps?: number; mspt?: number; }
export interface HostStats { totalMemory: number; freeMemory: number; cpu: number; platform: string; cpus: number; lanAddresses: string[]; }
export interface CatalogProject {
  id: string; provider: Provider; slug: string; title: string; description: string; author: string;
  iconUrl?: string; coverUrl?: string; screenshots: string[]; downloads: number; follows?: number;
  categories: string[]; gameVersions: string[]; loaders: string[]; updatedAt?: string; createdAt?: string; categorySlugs?: string[];
  serverSide?: 'required' | 'optional' | 'unsupported' | 'unknown'; body?: string; websiteUrl: string;
  projectType: 'modpack' | 'mod' | 'plugin';
}
export interface CatalogFile { id?: string; name: string; url?: string; size: number; hashes: Record<string,string>; primary?: boolean; }
export interface CatalogDependency { projectId?: string; versionId?: string; type: 'required' | 'optional' | 'incompatible' | 'embedded'; }
export interface CatalogVersion {
  id: string; projectId: string; provider: Provider; name: string; version: string; gameVersions: string[];
  loaders: string[]; publishedAt: string; releaseType: 'release' | 'beta' | 'alpha';
  files: CatalogFile[]; dependencies: CatalogDependency[]; serverPackFileId?: string;
}
export interface PackIndexScope { provider: Provider; query: string; minecraftVersion?: string; loader?: string; category?: string; }
export interface PackModFilter { modId: string; mode: 'include' | 'exclude'; }
export interface PackIndexCoverage { checked: number; complete: number; scanned: number; total?: number; canContinue: boolean; }
export interface SearchQuery extends PackIndexScope { type: 'modpack' | 'mod' | 'plugin'; sort?: 'relevance' | 'downloads' | 'updated' | 'newest'; offset?: number; limit?: number; modFilter?: PackModFilter; }
export interface SearchResult { projects: CatalogProject[]; total: number; offset: number; packIndex?: PackIndexCoverage; }
export interface InstallRequest { name: string; kind: ServerKind; minecraftVersion: string; loaderVersion?: string; port?: number; minMemory?: number; maxMemory?: number; provider?: Provider; projectId?: string; versionId?: string; localArchive?: string; customJar?: string; playit?: boolean; }
export interface InstallJob { id: string; serverId: string; name: string; phase: InstallPhase; progress: number; message: string; startedAt: string; updatedAt: string; error?: string; warnings: string[]; }
export interface DownloadTask { id: string; name: string; url: string; bytes: number; total: number; speed: number; status: 'queued' | 'downloading' | 'paused' | 'complete' | 'failed' | 'cancelled'; error?: string; }
export interface LogLine { serverId: string; time: string; level: 'info' | 'warn' | 'error'; text: string; }
export interface Diagnostic { id: string; title: string; explanation: string; suggestion: string; evidence: string; confidence: 'high' | 'medium'; fix?: 'eula' | 'java' | 'port'; }
export interface ModMetadata { id: string; name: string; version: string; loader: string; environment: 'client' | 'server' | 'both' | 'unknown'; depends: Record<string,string | string[]>; optionalDependencies?:Record<string,string|string[]>; legacyDependencyConstraints?:{id:string;range:string;required:boolean}[]; legacyForge?:boolean; legacyCoremod?:{plugin:string;container:string;conditional:boolean}; breaks: Record<string,string | string[]>; provides: string[]; minecraft?: string; java?: string; file: string; nested?: ModMetadata[]; schemaVersion?: number; languageLoader?: { id: string; range: string }; plugin?: { foliaSupported?: boolean; apiVersion?: string }; }
export interface CompatibilityIssue { severity: 'error' | 'warning' | 'info'; code: string; modId?: string; dependencyId?: string; message: string; }
export interface ModRecord { id: string; name: string; version: string; file: string; enabled: boolean; provider?: Provider; projectId?: string; versionId?: string; metadata?: ModMetadata; hashes?: Record<string,string>; downloadUrl?: string; environment?: string; }
export interface BackupRecord { id: string; serverId: string; serverName?: string; name: string; createdAt: string; size: number; path: string; reason: 'manual' | 'scheduled' | 'pre-update' | 'pre-restore' | 'pre-modification' | 'cloud'; snapshot?: {mode:'offline'|'live-save'|'live-files';warnings:string[]}; drive?: {fileId:string;webViewLink:string;uploadedAt:string}; driveSync?:{path:string;copiedAt:string;sha256:string}; driveExpiredAt?:string; }
export interface FileEntry { name: string; path: string; directory: boolean; size: number; modifiedAt: string; }
export interface WorldRecord { name: string; active: boolean; size: number; }
export interface JavaRuntime { major: number; path: string; version: string; managed: boolean; size?: number; }
export interface AppSettings { theme: 'dark' | 'light' | 'system'; storagePath: string; downloadConcurrency: number; backgroundPackIndex: boolean; defaultMemory: number; backupRetention: number; backupIntervalHours: number; curseforgeConfigured: boolean; onboardingComplete: boolean; favorites: string[]; googleDriveBackupEnabled: boolean; googleDriveBackupIntervalMinutes: number; googleDriveMode:'desktop'|'api'; }
export interface DriveBackupState { serverId: string; status: 'idle' | 'waiting' | 'creating' | 'uploading' | 'complete' | 'sync-pending' | 'failed'; nextDueAt?: string; lastUploadedAt?: string; lastCopiedAt?:string; copyPath?:string; destination?:'desktop'|'api'; backupId?: string; fileId?: string; webViewLink?: string; bytes?: number; total?: number; error?: string; retryAt?: string; retentionWarning?: string; snapshot?:BackupRecord['snapshot']; }
export interface DriveDesktopStatus {installed:boolean;running:boolean;candidates:{path:string;label:string}[];folder?:string;recognized?:boolean;warning?:string;}
export interface DriveStatus { configured: boolean; connected: boolean; connecting: boolean; mode?:'desktop'|'api'; desktop?:DriveDesktopStatus; clientId?: string; email?: string; displayName?: string; folderUrl?: string; error?: string; backups: DriveBackupState[]; }
export interface Activity { id: string; time: string; title: string; detail: string; serverId?: string; }
export interface PlayitTunnelSlot {
  id: string;
  number: number;
  imported?: boolean;
  state: 'available' | 'in-use' | 'pending' | 'error';
  address?: string;
  serverId?: string;
  port?: number;
  error?: string;
}
export interface PlayitServerStatus {
  serverId: string;
  slotId?: string;
  enabled: boolean;
  state: 'private' | 'waiting' | 'connecting' | 'ready' | 'error';
  address?: string;
  reserved?: boolean;
  error?: string;
}
export interface PlayitStatus {
  state: 'disconnected' | 'installing' | 'claiming' | 'linked' | 'error';
  linked: boolean;
  agent: 'offline' | 'connecting' | 'online';
  autoShareNew: boolean;
  slots: PlayitTunnelSlot[];
  importable: {id:string;address:string}[];
  poolBusy: boolean;
  poolError?: string;
  otherPorts: number;
  error?: string;
  servers: PlayitServerStatus[];
}
export interface Bootstrap { servers: ServerRecord[]; settings: AppSettings; jobs: InstallJob[]; downloads: DownloadTask[]; backups: BackupRecord[]; activity: Activity[]; host: HostStats; appVersion: string; drive: DriveStatus; playit: PlayitStatus; }
export interface ServerDetail { server: ServerRecord; stats?: ServerStats; logs: LogLine[]; mods: ModRecord[]; diagnostics: Diagnostic[]; properties: Record<string,string>; backups: BackupRecord[]; issues: CompatibilityIssue[]; }
export interface SoftwareVersion { id: string; stable: boolean; javaVersion?: number; }
export interface Commands {
  'app.bootstrap': { input: undefined; output: Bootstrap };
  'app.copy': { input:{text:string;kind:'address'|'logs'}; output:void };
  'app.settings': { input: Partial<Omit<AppSettings,'curseforgeConfigured'>> & { curseforgeApiKey?: string }; output: AppSettings };
  'app.pickFile': { input: { type: 'archive' | 'jar' | 'directory' | 'world' | 'file' }; output: string | null };
  'app.openExternal': { input: { url: string }; output: void };
  'app.runtimes': { input: undefined; output: JavaRuntime[] };
  'app.installJava': { input: { major: number }; output: JavaRuntime };
  'drive.status': { input: undefined; output: DriveStatus };
  'playit.status': { input: undefined; output: PlayitStatus };
  'playit.setup': { input: undefined; output: PlayitStatus };
  'playit.reopen': { input: undefined; output: PlayitStatus };
  'playit.cancel': { input: undefined; output: PlayitStatus };
  'playit.manage': { input: undefined; output: PlayitStatus };
  'playit.disconnect': { input: undefined; output: PlayitStatus };
  'playit.retry': { input: undefined; output: PlayitStatus };
  'playit.defaults': { input: {autoShareNew:boolean}; output: PlayitStatus };
  'playit.share': { input: {id:string;enabled:boolean;slotId?:string}; output: PlayitStatus };
  'playit.reserve': { input: undefined; output: PlayitStatus };
  'playit.importSlot': { input: {candidateId:string}; output: PlayitStatus };
  'playit.releaseSlot': { input: {slotId:string}; output: PlayitStatus };
  'playit.release': { input: {id:string}; output: PlayitStatus };
  'drive.configure': { input: { clientId?: string; clientSecret?: string; credentialsFile?: string }; output: DriveStatus };
  'drive.connect': { input: undefined; output: DriveStatus };
  'drive.disconnect': { input: undefined; output: DriveStatus };
  'drive.backupNow': { input: { serverId?: string }; output: DriveStatus };
  'drive.desktop.open': {input:undefined;output:DriveStatus};
  'drive.desktop.connect': {input:{folder?:string};output:DriveStatus};
  'drive.desktop.openFolder': {input:{serverId?:string};output:void};
  'catalog.search': { input: SearchQuery; output: SearchResult };
  'catalog.indexPacks': { input: PackIndexScope & { advance?: boolean }; output: PackIndexCoverage };
  'catalog.project': { input: { provider: Provider; id: string }; output: CatalogProject };
  'catalog.versions': { input: { provider: Provider; id: string; minecraftVersion?: string; loader?: string }; output: CatalogVersion[] };
  'software.versions': { input: { kind: ServerKind; minecraftVersion?: string }; output: SoftwareVersion[] };
  'server.create': { input: InstallRequest; output: ServerRecord };
  'server.get': { input: { id: string }; output: ServerDetail };
  'server.action': { input: { id: string; action: 'start' | 'stop' | 'restart' | 'kill' | 'accept-eula' | 'duplicate' | 'open-folder' | 'retry' }; output: ServerRecord };
  'server.launch': { input:{id:string;port:number;tunnel:'private'|'auto'|string}; output:ServerRecord };
  'server.automation': { input: {id:string;autoStart?:boolean;autoRestart?:boolean}; output:ServerRecord };
  'server.command': { input: { id: string; command: string }; output: void };
  'server.update': { input: { id: string; name?: string; minMemory?: number; maxMemory?: number; jvmArgs?: string[]; properties?: Record<string,string> }; output: ServerRecord };
  'server.delete': { input: { id: string; confirmation: string }; output: void };
  'server.import': { input: { path: string; name: string; kind: ServerKind; minecraftVersion: string; jar?: string }; output: ServerRecord };
  'server.updates': { input: { id: string }; output: CatalogVersion[] };
  'mod.add': { input: { serverId: string; provider: Provider; projectId: string; versionId: string }; output: ModRecord[] };
  'mod.local': { input: { serverId: string; path: string }; output: ModRecord[] };
  'mod.toggle': { input: { serverId: string; file: string; enabled: boolean }; output: ModRecord[] };
  'mod.remove': { input: { serverId: string; file: string }; output: ModRecord[] };
  'mod.export': { input: { serverId: string }; output: string };
  'files.list': { input: { serverId: string; path: string }; output: FileEntry[] };
  'files.read': { input: { serverId: string; path: string }; output: string };
  'files.write': { input: { serverId: string; path: string; content: string }; output: void };
  'files.mkdir': { input: { serverId: string; path: string }; output: void };
  'files.rename': { input: { serverId: string; path: string; destination: string }; output: void };
  'files.import': { input: { serverId: string; path: string; source: string }; output: void };
  'files.export': { input: { serverId: string; path: string }; output: string | null };
  'worlds.list': { input: { serverId: string }; output: WorldRecord[] };
  'worlds.action': { input: { serverId: string; action: 'create' | 'switch' | 'duplicate' | 'import' | 'export'; name: string; source?: string }; output: WorldRecord[] };
  'backup.create': { input: { serverId: string; name?: string }; output: BackupRecord };
  'backup.restore': { input: { id: string; confirmation: string }; output: void };
  'backup.delete': { input: { id: string }; output: void };
  'download.action': { input: { id: string; action: 'pause' | 'resume' | 'cancel' }; output: void };
}
export type CommandName = keyof Commands;
export type AppEvent = { type: 'server'; data: ServerRecord } | { type: 'job'; data: InstallJob } | { type: 'download'; data: DownloadTask } | { type: 'log'; data: LogLine } | { type: 'stats'; data: ServerStats } | { type: 'activity'; data: Activity } | {type:'playit';data:PlayitStatus} | { type: 'catalogIndex' };
export interface EmberApi { invoke<K extends CommandName>(method: K, input: Commands[K]['input']): Promise<Commands[K]['output']>; onEvent(callback: (event: AppEvent) => void): () => void; }
declare global { interface Window { ember: EmberApi; } }
