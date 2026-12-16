import { useEffect, useState } from 'react';
import { Activity, ArrowDownToLine, ArrowRight, Box, Check, ChevronRight, Clock, Cpu, Download, ExternalLink, Flame, Folder, FolderArchive, HardDrive, Heart, Info, Layers3, LoaderCircle, Pause, Play, Plus, RefreshCw, Search, Server, Settings, ShieldCheck, Square, Trash2, X } from 'lucide-react';
import type { AppSettings, BackupRecord, JavaRuntime, ServerRecord } from '../shared/types';
import { useApp } from './context';
import { Badge, Button, bytes, compact, date, Empty, ErrorBox, Field, IconButton, invoke, MountainArt, PageTitle, Progress, SectionTitle, ServerIcon, SkeletonGrid, Status, titleCase, useAsync } from './ui';
import { ProjectCard } from './Catalog';
import { DriveBackupPanel,DriveSettings } from './Drive';
import { BackupSnapshot } from './BackupSnapshot';
import { DeleteServerButton } from './ServerDeletion';
import { PlayitCardBadge, PlayitSettings } from './Playit';

export function ServerCard({ server }: { server: ServerRecord }) {
  const app = useApp(); const recovering=!!server.recovery?.nextAttemptAt; const active = ['running','starting'].includes(server.status); const job = app.data.jobs.find(j => j.serverId === server.id);
  return <article className="server-card">
    <div className="server-card-top"><ServerIcon server={server}/><Status status={server.status}/></div>
    <button className="server-title" onClick={() => app.openServer(server)}><h3>{server.name}</h3></button>
    <p>{server.modpackName || `${titleCase(server.kind)} · ${server.kind === 'velocity' ? 'Proxy version' : 'Minecraft'} ${server.minecraftVersion}`}</p>
    <div className="server-card-tags"><Badge>{titleCase(server.kind)}</Badge><span>{server.maxMemory / 1024} GB RAM</span><span>Port {server.port}</span>{server.runtimeVerified && <ShieldCheck size={15} className="text-green" aria-label="Runtime verified"/>}<PlayitCardBadge server={server}/></div>
    {server.status === 'installing' && job && <div className="card-install"><Progress value={job.progress}/><span>{job.message}</span></div>}
    <div className="server-card-bottom">
      <DeleteServerButton server={server} compact/>
      {['failed','installing'].includes(server.status) ? <Button onClick={() => app.openServer(server)}>Manage<ArrowRight size={13}/></Button>
        : <Button variant={active||recovering ? 'secondary' : 'primary'} icon={active||recovering ? <Square size={13}/> : <Play size={13} fill="currentColor"/>} disabled={!recovering && server.status === 'stopping'} onClick={() => void app.serverAction(server, active||recovering ? 'stop' : 'start')}>{recovering ? (server.status==='crashed'?'Cancel restart':'Cancel start') : server.status === 'stopping' ? 'Stopping…' : active ? 'Stop' : 'Start'}</Button>}
    </div>
    <button className="server-open" onClick={() => app.openServer(server)} aria-label={`Manage ${server.name}`}><ArrowRight size={16}/></button>
  </article>;
}
export function HomePage() {
  const app = useApp(); const [source, setSource] = useState<'modrinth' | 'curseforge'>('modrinth');
  const popular = useAsync(() => invoke('catalog.search', { provider: source, query: '', type: 'modpack', sort: 'downloads', limit: 4 }), [source]);
  const recent = [...app.data.servers].sort((a, b) => (b.lastPlayed || b.createdAt).localeCompare(a.lastPlayed || a.createdAt)).slice(0, 3);
  const running = app.data.servers.filter(s => s.status === 'running');
  const usedRam = app.data.host.totalMemory - app.data.host.freeMemory;
  return <>
    <PageTitle eyebrow="YOUR NEXT ADVENTURE STARTS HERE" title="Welcome to your workshop." description="A little less setup. A lot more Minecraft."><Button variant="primary" icon={<Plus size={17}/>} onClick={() => app.create()}>Create server</Button></PageTitle>
    <section className="home-hero"><MountainArt/><div className="hero-shade"/><div className="hero-copy"><div className="hero-tag"><Flame size={14}/>BUILT FOR YOUR NEXT GREAT WORLD</div><h2>Great worlds.<br/>Right at home.</h2><p>From a quiet survival world to a modded universe.<br/>Find your next adventure and make it yours.</p><Button variant="primary" onClick={() => app.navigate('modpacks')}>Explore modpacks<ArrowRight size={17}/></Button><button className="hero-secondary" onClick={() => app.navigate('custom')}>Build your own pack<ChevronRight size={15}/></button></div><div className="hero-caption"><span className="online-dot"/>YOUR MACHINE. ENDLESS POSSIBILITIES.</div></section>
    <div className="host-stats"><div><span className="stat-icon"><Server size={18}/></span><div><strong>{running.length}<small> / {app.data.servers.length}</small></strong><span>Servers running</span></div><Badge tone={running.length ? 'green' : 'neutral'}>{running.length ? 'Live' : 'All quiet'}</Badge></div><div><span className="stat-icon"><Cpu size={18}/></span><div><strong>{Math.round(app.data.host.cpu)}<small>%</small></strong><span>Host CPU usage</span></div><div className="mini-meter"><i style={{ width: `${Math.min(app.data.host.cpu,100)}%` }}/></div></div><div><span className="stat-icon"><Layers3 size={18}/></span><div><strong>{bytes(usedRam)}<small> / {bytes(app.data.host.totalMemory)}</small></strong><span>System memory in use</span></div></div><div><span className="stat-icon"><FolderArchive size={18}/></span><div><strong>{app.data.backups.length}<small> saved</small></strong><span>Your recovery points</span></div></div></div>
    <SectionTitle title="Pick up where you left off" caption="Your worlds, ready when you are."><Button variant="ghost" onClick={() => app.navigate('servers')}>All servers<ArrowRight size={15}/></Button></SectionTitle>
    {recent.length ? <div className="server-grid">{recent.map(s => <ServerCard server={s} key={s.id}/>)}</div> : <div className="first-server panel"><div className="first-server-art"><Box size={38}/><span className="tiny-spark">✦</span></div><div><h3>Your first world is waiting.</h3><p>Choose a Minecraft version, pick your software, and let Ember handle the rest.</p><div className="inline-tags"><span><Check size={13}/>Managed Java</span><span><Check size={13}/>Independent worlds</span><span><Check size={13}/>Local by default</span></div></div><Button variant="secondary" icon={<Plus size={16}/>} onClick={() => app.create()}>Create a server</Button></div>}
    <SectionTitle title="Find your next rabbit hole" caption={`Popular modpacks, straight from ${titleCase(source)}.`}><div className="section-actions"><div className="segmented compact"><button className={source === 'modrinth' ? 'selected' : ''} onClick={() => setSource('modrinth')}>Modrinth</button><button className={source === 'curseforge' ? 'selected' : ''} onClick={() => setSource('curseforge')}>CurseForge</button></div><Button variant="ghost" onClick={() => app.navigate('modpacks')}>Discover more<ArrowRight size={15}/></Button></div></SectionTitle>
    {source === 'curseforge' && !app.data.settings.curseforgeConfigured ? <div className="panel compact-empty"><ShieldCheck size={22}/><span>Connect a CurseForge API key to discover its catalog.</span><Button onClick={() => app.navigate('settings')}>Set up CurseForge</Button></div> : popular.loading ? <SkeletonGrid count={4}/> : <><ErrorBox error={popular.error} retry={popular.reload}/><div className="project-grid home-projects">{popular.data?.projects.map(p => <ProjectCard project={p} key={p.id}/>)}</div></>}
    <div className="home-bottom"><section className="panel activity-panel"><SectionTitle title="Around the workshop" caption="Recent activity on this machine."/>{app.data.activity.length ? <div className="activity-list">{app.data.activity.slice(0,5).map(a => <div key={a.id}><span className="activity-dot"/><div><strong>{a.title}</strong><p>{a.detail}</p></div><time>{new Date(a.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></div>)}</div> : <div className="activity-empty"><Activity size={21}/><p>A fresh start. Your server activity will appear here.</p></div>}</section><section className="workshop-note"><div className="note-icon"><Layers3 size={24}/></div><div className="eyebrow">MAKE IT YOURS</div><h3>Your perfect pack<br/>doesn’t exist. Yet.</h3><p>Start with a loader, add the mods you love, and build something worth sharing.</p><Button variant="ghost" onClick={() => app.navigate('custom')}>Open the modpack builder<ArrowRight size={16}/></Button></section></div>
  </>;
}
export function ServersPage({ custom }: { custom?: boolean }) {
  const app = useApp(); const [search, setSearch] = useState(''); const [filter, setFilter] = useState('all');
  const servers = app.data.servers.filter(s => (!custom || ['fabric','forge','neoforge','quilt'].includes(s.kind)) && s.name.toLowerCase().includes(search.toLowerCase()) && (filter === 'all' || (filter === 'running' ? s.status === 'running' : s.status !== 'running')));
  return <><PageTitle eyebrow={custom ? 'YOUR IDEAS. YOUR RULES.' : 'YOUR LOCAL COLLECTION'} title={custom ? 'Build a world of your own.' : 'My servers'} description={custom ? 'Start with a loader. Add compatible mods, resolve dependencies, and export a pack for friends.' : 'Every world has a story. Keep yours close.'}><Button variant="primary" icon={<Plus size={17}/>} onClick={() => app.create()}>{custom ? 'Create custom modpack' : 'Create server'}</Button></PageTitle>{custom && <div className="builder-intro"><div><span>01</span><strong>Pick your foundation</strong><p>Choose Minecraft and a mod loader.</p></div><div><span>02</span><strong>Make it your own</strong><p>Add mods with dependency checks.</p></div><div><span>03</span><strong>Start and share</strong><p>Launch locally. Export an MRPACK.</p></div></div>}<div className="collection-toolbar"><div className="search-field"><Search size={18}/><input placeholder="Find a server…" aria-label="Find a server" value={search} onChange={e => setSearch(e.target.value)}/></div><div className="segmented"><button className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}>All servers</button><button className={filter === 'running' ? 'selected' : ''} onClick={() => setFilter('running')}>Running</button><button className={filter === 'stopped' ? 'selected' : ''} onClick={() => setFilter('stopped')}>Offline</button></div></div>{servers.length ? <div className="server-grid">{servers.map(s => <ServerCard key={s.id} server={s}/>)}</div> : <Empty icon={custom ? <Layers3 size={36}/> : <Server size={36}/>} title={search || filter !== 'all' ? 'No matching servers' : custom ? 'Your imagination is the starting point.' : 'Your worlds belong here.'} text={custom ? 'Create a Fabric, Forge, NeoForge, or Quilt server, then open its Mods tab to start building.' : 'Install your first server or import an existing one. Each instance has its own world and settings.'}><Button variant="primary" icon={<Plus size={17}/>} onClick={() => app.create()}>{custom ? 'Create a modpack' : 'Create a server'}</Button></Empty>}</>;
}
export function DownloadsPage() {
  const app = useApp(); const active = app.data.downloads.filter(d => ['queued','downloading','paused'].includes(d.status)); const finished = app.data.downloads.filter(d => !['queued','downloading','paused'].includes(d.status));
  return <><PageTitle eyebrow="EVERY FILE, ACCOUNTED FOR" title="Downloads" description="Follow installations, verified transfers, and everything on its way to your machine."/><SectionTitle title="Installations" caption="Every important step, visible."/>{app.data.jobs.length ? <div className="job-grid">{app.data.jobs.slice(0,12).map(job => <div className="panel job-card" key={job.id}><div><span className="job-icon"><PackageIcon/></span><div><strong>{job.name}</strong><span>{titleCase(job.phase)}</span></div><Badge tone={job.phase === 'failed' ? 'red' : job.phase === 'ready' ? 'green' : 'accent'}>{Math.round(job.progress)}%</Badge></div><Progress value={job.progress}/><p>{job.message}</p>{job.error && <ErrorBox error={job.error}/>} {job.warnings.length > 0 && <details><summary>{job.warnings.length} installation notes</summary>{job.warnings.map((w,i) => <p key={i}>{w}</p>)}</details>}{app.data.servers.some(s => s.id === job.serverId) && <Button variant="ghost" onClick={() => { const s = app.data.servers.find(s => s.id === job.serverId); if (s) app.openServer(s); }}>Open server<ArrowRight size={14}/></Button>}</div>)}</div> : <div className="panel compact-empty"><Download size={21}/><span>No installations yet. Your next world is one click away.</span><Button onClick={() => app.navigate('modpacks')}>Explore modpacks</Button></div>}
    <SectionTitle title={`Transfers${active.length ? ` · ${active.length} active` : ''}`} caption="Downloads use available provider checksums to verify integrity."/>{app.data.downloads.length ? <div className="panel transfer-list">{[...active,...finished].map(d => <div className="transfer-row" key={d.id}><span className={`transfer-icon ${d.status}`}><Download size={20}/></span><div className="transfer-main"><strong>{d.name}</strong><div><span>{bytes(d.bytes)}{d.total ? ` / ${bytes(d.total)}` : ''}</span><span>{d.status === 'downloading' ? `${bytes(d.speed)}/s${d.speed > 0 && d.total > d.bytes ? ` · ${Math.ceil((d.total - d.bytes) / d.speed)}s remaining` : ''}` : titleCase(d.status)}</span></div>{['downloading','paused','queued'].includes(d.status) && <Progress value={d.total ? d.bytes / d.total * 100 : 0}/>} {d.error && <p className="text-red small">{d.error}</p>}</div><div className="transfer-controls">{['downloading','paused'].includes(d.status) && <IconButton label={d.status === 'paused' ? 'Resume download' : 'Pause download'} onClick={() => void app.run(() => invoke('download.action', { id: d.id, action: d.status === 'paused' ? 'resume' : 'pause' }))}>{d.status === 'paused' ? <Play size={17}/> : <Pause size={17}/>}</IconButton>}{['downloading','paused','queued'].includes(d.status) && <IconButton label="Cancel download" onClick={() => void app.run(() => invoke('download.action', { id: d.id, action: 'cancel' }))}><X size={17}/></IconButton>}{d.status === 'complete' && <Check size={20} className="text-green"/>}</div></div>)}</div> : <Empty icon={<Download size={34}/>} title="Nothing in transit." text="Java, server files, loaders, and mods appear here as they download."/>}</>;
}
function PackageIcon() { return <Box size={21}/>; }
export function BackupList({ backups, serverId, localBusy=false }: { backups: BackupRecord[]; serverId?: string; localBusy?:boolean }) {
  const app = useApp();
  const [busy, setBusy] = useState<{id:string;action:'restore'|'delete'}>();
  const running=(s?:ServerRecord)=>s&&['running','starting','stopping','installing'].includes(s.status);
  const current=app.data.servers.find(s=>s.id===serverId);

  async function change(backup:BackupRecord,action:'restore'|'delete') {
    if (busy||localBusy) return;
    const server=app.data.servers.find(s=>s.id===backup.serverId);
    const serverName=server?.name||backup.serverName;
    if(action==='restore'&&!serverName) {
      app.notify('This backup has no saved server identity and cannot be restored automatically.',true);
      return;
    }
    const remove=action==='delete';
    const title=remove?'Delete this backup?':server?'Restore this backup?':'Restore deleted server?';
    const message=remove?'Permanently remove the local copy of “'+backup.name+'”? Your server files will stay in place.'
      :server?'Restore “'+backup.name+'” to '+serverName+'? Ember will back up the current files before replacing them.'
      :'Restore the deleted server “'+serverName+'” from “'+backup.name+'”? Ember will recreate it in My Servers and keep this backup.';
    if(!await app.confirm(title,message,remove||!!server))return;
    setBusy({id:backup.id,action});
    try {
      await app.run(async()=>{
        if(remove)await invoke('backup.delete',{id:backup.id});
        else await invoke('backup.restore',{id:backup.id,confirmation:serverName!});
        await app.refresh();
      },remove?'Backup deleted.':'Backup restored.');
    } finally {setBusy(undefined);}
  }

  if(!backups.length)return <Empty icon={<FolderArchive size={34}/>} title="Give your world a safety net." text="Your local backups will appear here."/>;
  return <>
    {running(current)&&<p className="muted small">You can back up while playing. Stop the server before restoring.</p>}
    <div className="panel backup-list">{backups.map(b=>{
      const server=app.data.servers.find(s=>s.id===b.serverId);
      const transferring=app.data.drive.backups.some(state=>state.status==='uploading'&&state.backupId===b.id);
      const label=b.reason==='cloud'?(b.drive?'Uploaded':b.driveSync?'Drive copy':'Local'):titleCase(b.reason);
      return <div className="backup-row" key={b.id}>
        <span className="backup-icon"><FolderArchive size={23}/></span>
        <div>
          <strong>{b.name}</strong>
          {!server&&<span className="archived-backup-label">Deleted server</span>}
          <p>{!serverId&&(server?.name||b.serverName||'Archived server')+' · '}{date(b.createdAt)} · {bytes(b.size)}</p>
          <BackupSnapshot snapshot={b.snapshot}/>
        </div>
        <Badge>{label}</Badge>
        <Button busy={busy?.id===b.id&&busy.action==='restore'} disabled={!!busy||localBusy||running(server)}
          title={running(server)?'Stop the server before restoring.':undefined}
          onClick={()=>void change(b,'restore')} icon={<RefreshCw size={14}/>}>Restore</Button>
        <IconButton label={'Delete '+b.name} disabled={!!busy||localBusy||transferring} onClick={()=>void change(b,'delete')}>
          <Trash2 size={16}/>
        </IconButton>
      </div>;
    })}</div>
  </>;
}
export function BackupsPage() {
  const app = useApp();
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const activeIds = new Set(app.data.servers.map(s => s.id));
  const archived = new Map<string, string>();
  for (const backup of app.data.backups) {
    if (!activeIds.has(backup.serverId)) archived.set(backup.serverId, backup.serverName || 'Archived server');
  }
  const serverId = activeIds.has(filter) || archived.has(filter) ? filter : '';
  const deleted = archived.has(serverId);
  const selected = app.data.servers.find(s=>s.id===serverId);
  const backups = app.data.backups.filter(b => !serverId || b.serverId === serverId);
  return <>
    <PageTitle eyebrow="SERVER RECOVERY" title="Backups" description="Create and restore local backups or check your Google Drive copies."/>
    <div className="backup-summary">
      <div><FolderArchive size={23}/><span><strong>{app.data.backups.length}</strong> Local recovery points</span></div>
      <div><HardDrive size={23}/><span><strong>{bytes(app.data.backups.reduce((sum,b) => sum + b.size,0))}</strong> Local storage</span></div>
      <div><Clock size={23}/><span><strong>{app.data.settings.backupIntervalHours ? `Every ${app.data.settings.backupIntervalHours}h` : 'Manual'}</strong> Local schedule</span></div>
    </div>
    <div className="collection-toolbar">
      <select aria-label="Filter backups by server" value={serverId} onChange={e => setFilter(e.target.value)}>
        <option value="">All servers</option>
        {app.data.servers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        {archived.size > 0 && <optgroup label="Deleted servers">{Array.from(archived, ([id, name]) => <option key={id} value={id}>{name} (deleted)</option>)}</optgroup>}
      </select>
      <Button variant="primary" busy={busy} disabled={!selected || ['installing','starting','stopping'].includes(selected.status)} icon={<Plus size={16}/>} onClick={async () => {
        setBusy(true);
        await app.run(async () => { await invoke('backup.create', { serverId }); await app.refresh(); }, 'Backup created.');
        setBusy(false);
      }}>Create backup</Button>
    </div>
    {!serverId && <p className="muted small">Choose a server to create a local backup.</p>}
    {deleted && <p className="muted small">Restore a backup to bring this deleted server back to My Servers.</p>}
    <BackupList localBusy={busy} backups={backups} serverId={serverId || undefined}/>
    {!deleted && <DriveBackupPanel localBusy={busy} serverId={serverId || undefined}/>}
  </>;
}
export function SettingsPage() {
  const app = useApp(); const [settings, setSettings] = useState<AppSettings>(app.data.settings); const [key, setKey] = useState(''); const [keyChanged, setKeyChanged] = useState(false); const [busy, setBusy] = useState(false); const [javaBusy, setJavaBusy] = useState(false); const [major, setMajor] = useState(21);
  const runtimes = useAsync(() => invoke('app.runtimes', undefined), []);
  const save = async () => { setBusy(true); await app.run(async () => { const { curseforgeConfigured, ...patch } = settings; await invoke('app.settings', { ...patch, ...(keyChanged ? { curseforgeApiKey: key } : {}) }); setKey(''); setKeyChanged(false); await app.refresh(); }, 'Settings saved.'); setBusy(false); };
  const saveDrive = async () => { setBusy(true); await app.run(async () => { await invoke('app.settings', { googleDriveBackupEnabled:settings.googleDriveBackupEnabled,googleDriveBackupIntervalMinutes:settings.googleDriveBackupIntervalMinutes }); await app.refresh(); }, 'Google Drive backup preferences saved.'); setBusy(false); };
  const update = <K extends keyof AppSettings>(name: K, value: AppSettings[K]) => setSettings(s => ({ ...s, [name]: value }));
  return <><PageTitle eyebrow="MAKE YOURSELF AT HOME" title="Settings" description="A workshop that works your way."><Button variant="primary" icon={<Check size={16}/>} busy={busy} onClick={() => void save()}>Save changes</Button></PageTitle><div className="settings-layout"><div className="settings-main"><section className="panel settings-section"><SectionTitle title="Appearance" caption="Choose the atmosphere for your workspace."/><div className="theme-picker">{(['dark','light','system'] as const).map(theme => <button key={theme} className={`theme-card theme-${theme} ${settings.theme === theme ? 'selected' : ''}`} onClick={() => update('theme', theme)}><div className="theme-preview"><i/><span/><span/></div><span>{titleCase(theme)}{settings.theme === theme && <Check size={15}/>}</span></button>)}</div></section>
      <PlayitSettings/>
      <section className="panel settings-section"><SectionTitle title="Storage & resources" caption="Everything stays on your machine."/><Field label="Server storage location" help="Changes apply to new servers. Existing server locations remain recorded."><div className="input-action"><input value={settings.storagePath} readOnly/><Button icon={<Folder size={15}/>} onClick={async () => { const path = await app.run(() => invoke('app.pickFile', { type: 'directory' })); if (path) update('storagePath',path); }}>Browse</Button></div></Field><div className="form-grid"><Field label="Default maximum memory"><select value={settings.defaultMemory} onChange={e => update('defaultMemory',Number(e.target.value))}>{[1024,2048,3072,4096,6144,8192,12288,16384].map(m => <option value={m} key={m}>{m/1024} GB</option>)}</select></Field><Field label="Concurrent downloads"><select value={settings.downloadConcurrency} onChange={e => update('downloadConcurrency',Number(e.target.value))}>{[1,2,3,4,6,8].map(n => <option key={n}>{n}</option>)}</select></Field></div></section>
      <section className="panel settings-section"><SectionTitle title="Connected catalogs" caption="Discover projects through their official APIs."/><div className="integration-title"><span className="provider-tile modrinth">M</span><div><strong>Modrinth</strong><p>Open catalog · No API key needed</p></div><Badge tone="green">Available</Badge></div><div className="integration-title"><span className="provider-tile curseforge">C</span><div><strong>CurseForge</strong><p>Authorized API access</p></div><Badge tone={app.data.settings.curseforgeConfigured ? 'green' : 'amber'}>{app.data.settings.curseforgeConfigured ? 'Key configured' : 'Setup needed'}</Badge></div><Field label="CurseForge API key" help="Stored encrypted by the operating system. Keys are never returned to the interface."><input type="password" autoComplete="off" value={key} onChange={e => { setKey(e.target.value); setKeyChanged(true); }} placeholder={app.data.settings.curseforgeConfigured ? 'Saved securely · enter a new key to replace' : 'Paste an authorized CurseForge API key'}/></Field><div className="row-between"><Button variant="ghost" icon={<ExternalLink size={14}/>} onClick={() => void app.run(() => invoke('app.openExternal', { url: 'https://console.curseforge.com/' }))}>CurseForge developer console</Button>{app.data.settings.curseforgeConfigured && <Button variant="ghost" onClick={async () => { if (await app.confirm('Remove the saved API key?', 'CurseForge discovery and downloads will require a new key.')) { setKey(''); setKeyChanged(true); app.notify('Key will be removed when you save changes.'); } }}>Remove key</Button>}</div>
        <label className="check-row"><input type="checkbox" checked={settings.backgroundPackIndex} onChange={event=>update('backgroundPackIndex',event.target.checked)}/>Refresh the modpack index in the background</label>
        <p className="muted small">Checks popular and updated packs at startup and every 15 minutes. This can download hundreds of MB of pack archives. Leave off to check packs manually in Discover Modpacks.</p>
      </section>
      <DriveSettings saving={busy} onSave={saveDrive} enabled={settings.googleDriveBackupEnabled} intervalMinutes={settings.googleDriveBackupIntervalMinutes} onEnabledChange={value=>update('googleDriveBackupEnabled',value)} onIntervalChange={value=>update('googleDriveBackupIntervalMinutes',value)}/>
      <section className="panel settings-section"><SectionTitle title="Local backups" caption="These settings control backups stored on this PC."/><div className="form-grid"><Field label="Scheduled backup interval"><select value={settings.backupIntervalHours} onChange={e => update('backupIntervalHours',Number(e.target.value))}><option value={0}>No local schedule</option><option value={1}>Every hour</option><option value={3}>Every 3 hours</option><option value={6}>Every 6 hours</option><option value={12}>Every 12 hours</option><option value={24}>Every day</option></select></Field><Field label="Scheduled backups to keep"><input type="number" min={1} max={100} value={settings.backupRetention} onChange={e => update('backupRetention',Number(e.target.value))}/></Field></div><p className="muted small">Schedules run while Ember is open. Manual backups stay until you delete them.</p></section>
      <section className="panel settings-section"><SectionTitle title="Java runtimes" caption="Managed independently. Your system Java and PATH stay untouched."/><ErrorBox error={runtimes.error} retry={runtimes.reload}/>{runtimes.loading ? <div className="inline-loading"><LoaderCircle className="spin"/>Finding runtimes…</div> : runtimes.data?.length ? <div className="runtime-list">{runtimes.data.map((r,i) => <div key={`${r.path}-${i}`}><span className="java-icon">J{r.major}</span><div><strong>Java {r.major} <Badge>{r.managed ? 'Managed' : 'System'}</Badge></strong><p>{r.version}</p><code>{r.path}</code></div>{r.size != null && <span>{bytes(r.size)}</span>}</div>)}</div> : <p className="muted">Java is downloaded automatically when a server needs it.</p>}<div className="runtime-install"><select aria-label="Java version to install" value={major} onChange={e => setMajor(Number(e.target.value))}>{[8,11,16,17,21,25].map(m => <option key={m} value={m}>Java {m}</option>)}</select><Button busy={javaBusy} icon={<Download size={15}/>} onClick={async () => { setJavaBusy(true); await app.run(() => invoke('app.installJava', { major }), `Java ${major} is ready.`); runtimes.reload(); setJavaBusy(false); }}>Install managed runtime</Button></div></section>
    </div><aside className="settings-about panel"><div className="brand-symbol"><Flame size={34}/></div><h2>Ember</h2><p>Your Minecraft server workshop.</p><Badge>Version {app.data.appVersion}</Badge><hr/><div><ShieldCheck size={18}/><span>Local by design</span></div><p>Ember hosts servers on this computer. You can share them through playit.gg without changing router or firewall settings.</p><div><Server size={18}/><span>Minecraft Java Edition</span></div><p>Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</p><Button variant="ghost" onClick={() => void app.run(() => invoke('app.openExternal', { url: 'https://www.minecraft.net/eula' }))}>Minecraft EULA<ExternalLink size={13}/></Button></aside></div></>;
}
