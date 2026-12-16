import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronLeft, ChevronRight, CircleHelp, Download, Flame, FolderArchive, Home, Layers3, LayoutGrid, LoaderCircle, Menu, Package, Plus, Search, Server, Settings, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { AppEvent, Bootstrap, CatalogProject, CatalogVersion, ServerRecord } from '../shared/types';
import { AppContext, type AppContextValue, type Page } from './context';
import { Badge, Button, ErrorBox, IconButton, invoke, Modal, MountainArt } from './ui';
import { Catalog, ProjectDetail } from './Catalog';
import { HomePage, ServersPage, DownloadsPage, BackupsPage, SettingsPage } from './Pages';
import { ServerPage } from './Server';
import { CreateDialog } from './Create';
import { DeleteServerDialog } from './ServerDeletion';
import { StartServerDialog } from './Playit';

const navigation: { id: Page; name: string; icon: React.ElementType; group?: string }[] = [
  { id: 'home', name: 'Home', icon: Home }, { id: 'servers', name: 'My Servers', icon: Server },
  { id: 'modpacks', name: 'Discover Modpacks', icon: LayoutGrid, group: 'EXPLORE' }, { id: 'mods', name: 'Discover Mods', icon: Package },
  { id: 'custom', name: 'Custom Modpacks', icon: Layers3 },
  { id: 'downloads', name: 'Downloads', icon: Download, group: 'MANAGE' }, { id: 'backups', name: 'Backups', icon: FolderArchive }, { id: 'settings', name: 'Settings', icon: Settings },
];

export default function App() {
  const [data, setData] = useState<Bootstrap>(); const [loadError, setLoadError] = useState('');
  const [page, setPage] = useState<Page>('home'); const [collapsed, setCollapsed] = useState(false);
  const [server, setServer] = useState<ServerRecord>(); const [project, setProject] = useState<CatalogProject>();
  const [create, setCreate] = useState<{ project?: CatalogProject; version?: CatalogVersion }>();
  const [modTarget, setModTarget] = useState<ServerRecord>();
  const [packMod, setPackMod] = useState<CatalogProject>();
  const [deleteId, setDeleteId] = useState<string>();
  const [launchId, setLaunchId] = useState<string>();
  const refreshSequence = useRef(0);
  const [toast, setToast] = useState<{ text: string; error: boolean; id: number }>();
  const [question, setQuestion] = useState<{ title: string; message: string; destructive: boolean; resolve: (answer: boolean) => void }>();
  const [prompt, setPrompt] = useState<{ title: string; label: string; value: string; resolve: (value: string | null) => void }>();
  const [eula, setEula] = useState<ServerRecord>(); const [eulaChecked, setEulaChecked] = useState(false); const [eulaBusy, setEulaBusy] = useState(false);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    const state = await invoke('app.bootstrap', undefined);
    if (sequence === refreshSequence.current) { setData(state); setLoadError(''); }
  }, []);
  useEffect(() => { if (!window.ember) return; void refresh().catch(e => setLoadError(e.message)); return window.ember.onEvent((event: AppEvent) => {
    if (event.type === 'server') setServer(s => s?.id === event.data.id ? event.data : s);
    setData(current => { if (!current) return current; const replace = <T extends { id: string }>(list: T[], item: T) => [item, ...list.filter(e => e.id !== item.id)];
      switch (event.type) { case 'playit': return { ...current, playit: event.data }; case 'server': return { ...current, servers: replace(current.servers, event.data) }; case 'job': return { ...current, jobs: replace(current.jobs, event.data) }; case 'download': return { ...current, downloads: replace(current.downloads, event.data) }; case 'activity': return { ...current, activity: replace(current.activity, event.data).slice(0, 50) }; default: return current; }
    });
  }); }, [refresh]);
  useEffect(() => { if (!data) return; const dark = data.settings.theme === 'dark' || (data.settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches); document.documentElement.dataset.theme = dark ? 'dark' : 'light'; }, [data?.settings.theme]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(undefined), toast.error ? 10000 : 4500); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => { if (!window.ember) return; const timer = setInterval(() => { void refresh().catch(() => {}); }, 15000); return () => clearInterval(timer); }, [refresh]);
  const notify = (text: string, error = false) => setToast({ text, error, id: Date.now() });
  const run: AppContextValue['run'] = async (fn, success) => { try { const result = await fn(); if (success) notify(success); return result; } catch (e) { notify(e instanceof Error ? e.message : String(e), true); return undefined; } };
  const navigate = (next: Page) => { setPage(next); setPackMod(undefined); if (next !== 'mods') setModTarget(undefined); };
  const serverAction: AppContextValue['serverAction'] = async (target, action) => {
    if ((action === 'start' || action === 'restart') && !target.eulaAccepted && target.kind !== 'velocity') { setEulaChecked(false); setEula(target); return; }
    if (action === 'start' && data?.playit.linked) { setLaunchId(target.id); return; }
    if (action === 'kill' && !await new Promise<boolean>(resolve => setQuestion({ title: 'Force stop this server?', message: 'The server will stop immediately. Unsaved world changes may be lost. Try a normal stop first.', destructive: true, resolve }))) return;
    await run(async () => { const changed = await invoke('server.action', { id: target.id, action }); if (action === 'duplicate' || (action === 'retry' && changed.id !== target.id)) { setServer(changed); setPage('server'); } await refresh(); });
  };
  if (!window.ember) return <div className="boot-screen"><Flame size={44} /><h1>Ember lives on your desktop.</h1><p>Open the Ember application to manage local Minecraft servers.</p><code>npm run dev</code></div>;
  if (!data) return <div className="boot-screen"><Flame size={44} /><h1>Lighting the forge.</h1>{loadError ? <ErrorBox error={loadError} retry={() => void refresh().catch(e => setLoadError(e.message))} /> : <><p>Preparing your local server workshop</p><LoaderCircle className="spin" /></>}</div>;
  const context: AppContextValue = { data, page, refresh, navigate, requestDelete: s => setDeleteId(s.id), openServer: s => { setServer(s); setPage('server'); }, openProject: p => { setProject(p); setPage('project'); }, create: (p, v) => setCreate({ project: p, version: v }), discoverMods: s => { setModTarget(s); setPage('mods'); }, discoverModpacks: mod => { setModTarget(undefined); setPackMod(mod); setPage('modpacks'); }, modTarget, notify, run, serverAction, confirm: (title, message, destructive = false) => new Promise(resolve => setQuestion({ title, message, destructive, resolve })), prompt: (title, label, initial = '') => new Promise(resolve => setPrompt({ title, label, value: initial, resolve })) };
  const launchTarget = launchId && data.servers.find(s => s.id === launchId);
  const deleteTarget = deleteId && data.servers.find(s => s.id === deleteId);
  const finishDeletion = (deleted: ServerRecord) => {
    setDeleteId(undefined);
    setData(current => current && { ...current, servers: current.servers.filter(s => s.id !== deleted.id) });
    if (server?.id === deleted.id) setServer(undefined);
    if (page === 'server') navigate('servers');
    notify(`Deleted “${deleted.name}”. Existing backups were kept.`);
    void refresh().catch(() => notify('The server was deleted. Could not refresh the backup list. Reopen Ember to reload it.', true));
  };
  const activeCount = data.servers.filter(s => s.status === 'running').length;
  const downloadCount = data.downloads.filter(d => ['queued','downloading'].includes(d.status)).length;
  const activeNav = page === 'server' ? 'servers' : page === 'project' ? project?.projectType === 'modpack' ? 'modpacks' : 'mods' : page;
  return <AppContext.Provider value={context}><div className={`app-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
    <aside className="sidebar"><div className="brand"><div className="brand-symbol"><Flame size={27} strokeWidth={2.4}/></div><div className="brand-name">ember<span>SERVER WORKSHOP</span></div><IconButton label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => setCollapsed(!collapsed)}><ChevronLeft size={17}/></IconButton></div>
      <div className="workspace-label"><span className="online-dot"/>LOCAL WORKSPACE</div>
      <nav aria-label="Main navigation">{navigation.map(item => <React.Fragment key={item.id}>{item.group && <div className="nav-group">{item.group}</div>}<button className={`nav-item ${activeNav === item.id ? 'active' : ''}`} onClick={() => navigate(item.id)} aria-label={item.name} title={collapsed ? item.name : undefined}><item.icon size={19}/><span>{item.name}</span>{item.id === 'servers' && data.servers.length > 0 && <b>{data.servers.length}</b>}{item.id === 'downloads' && downloadCount > 0 && <b>{downloadCount}</b>}</button></React.Fragment>)}</nav>
      <div className="sidebar-bottom"><div className="local-card"><ShieldCheck size={21}/><div><strong>Your world. Your machine.</strong><p>Locally hosted, always yours.</p></div></div><button className="sidebar-version" onClick={() => navigate('settings')}><span className="avatar">E</span><span>Ember Desktop<small>Version {data.appVersion}</small></span><Settings size={15}/></button></div>
    </aside>
    <main className="main-shell"><div className="topbar"><div className="breadcrumb"><span>Your workspace</span><ChevronRight size={13}/><strong>{page === 'server' ? server?.name : page === 'project' ? project?.title : navigation.find(n => n.id === page)?.name}</strong></div><div className="topbar-right"><span className={`running-pill ${activeCount ? 'is-running' : ''}`}><i/>{activeCount} {activeCount === 1 ? 'server' : 'servers'} running</span><div className="topbar-separator"/><IconButton label="Minecraft documentation" onClick={() => void run(() => invoke('app.openExternal', { url: 'https://www.minecraft.net/en-us/download/server' }))}><CircleHelp size={18}/></IconButton></div></div>
      <div className="page-content" key={page}>{page === 'home' && <HomePage/>}{(page === 'servers' || page === 'custom') && <ServersPage custom={page === 'custom'}/>}{(page === 'modpacks' || page === 'mods') && <Catalog key={packMod ? `${packMod.provider}:${packMod.id}` : page} type={page === 'modpacks' ? 'modpack' : 'mod'} initialMod={page === 'modpacks' ? packMod : undefined}/>} {page === 'project' && project && <ProjectDetail key={`${project.provider}:${project.id}`} project={project}/>} {page === 'server' && server && <ServerPage server={data.servers.find(s => s.id === server.id) || server}/>} {page === 'downloads' && <DownloadsPage/>}{page === 'backups' && <BackupsPage/>}{page === 'settings' && <SettingsPage/>}</div>
    </main>
  </div>
  {create && <CreateDialog project={create.project} version={create.version} onClose={() => setCreate(undefined)}/>}
  {launchTarget && <StartServerDialog key={launchTarget.id} server={launchTarget} onClose={() => setLaunchId(undefined)} />}
  {deleteTarget && <DeleteServerDialog key={deleteTarget.id} server={deleteTarget} onClose={() => setDeleteId(undefined)} onDeleted={() => finishDeletion(deleteTarget)}/>}
  <Modal open={!!question} onClose={() => { question?.resolve(false); setQuestion(undefined); }} title={question?.title || ''} subtitle="Review this action before continuing."><div className="modal-body"><p>{question?.message}</p></div><div className="modal-footer"><Button onClick={() => { question?.resolve(false); setQuestion(undefined); }}>Cancel</Button><Button variant={question?.destructive ? 'danger' : 'primary'} onClick={() => { question?.resolve(true); setQuestion(undefined); }}>Confirm</Button></div></Modal>
  <Modal open={!!prompt} onClose={() => { prompt?.resolve(null); setPrompt(undefined); }} title={prompt?.title || ''}><form onSubmit={e => { e.preventDefault(); prompt?.resolve(prompt.value.trim()); setPrompt(undefined); }}><div className="modal-body"><label className="field"><span>{prompt?.label}</span><input autoFocus value={prompt?.value || ''} onChange={e => setPrompt(p => p && { ...p, value: e.target.value })} required maxLength={180}/></label></div><div className="modal-footer"><Button onClick={() => { prompt?.resolve(null); setPrompt(undefined); }} type="button">Cancel</Button><Button variant="primary" type="submit">Continue</Button></div></form></Modal>
  <Modal open={!!eula} onClose={() => !eulaBusy && setEula(undefined)} title="One last thing before you play." subtitle="Minecraft End User License Agreement"><div className="modal-body"><div className="eula-icon"><BookOpen size={30}/></div><p>To run <strong>{eula?.name}</strong>, you need to read and accept the Minecraft EULA. Your choice is stored for this server.</p><Button icon={<ArrowRight size={15}/>} onClick={() => void run(() => invoke('app.openExternal', { url: 'https://www.minecraft.net/eula' }))}>Read the Minecraft EULA</Button><label className="check-row"><input type="checkbox" checked={eulaChecked} onChange={e => setEulaChecked(e.target.checked)}/><span>I have read and agree to the Minecraft EULA.</span></label><p className="muted small">The first launch generates your world and may take a few minutes. Ember checks the server’s startup logs before marking it running.</p></div><div className="modal-footer"><Button onClick={() => setEula(undefined)} disabled={eulaBusy}>Not now</Button><Button variant="primary" disabled={!eulaChecked} busy={eulaBusy} onClick={async () => { if (!eula) return; setEulaBusy(true); const accepted = await run(() => invoke('server.action', { id: eula.id, action: 'accept-eula' })); setEulaBusy(false); if (accepted) { setEula(undefined); await serverAction(accepted, 'start'); } }}>{data.playit.linked ? 'Accept & continue' : 'Accept & start server'}</Button></div></Modal>
  <Modal open={!data.settings.onboardingComplete} onClose={() => { void run(async () => { await invoke('app.settings', { onboardingComplete: true }); await refresh(); }); }} title="Make room for your next world." subtitle="Welcome to Ember — your local Minecraft server workshop." wide><div className="welcome-art"><MountainArt/><div className="welcome-emblem"><Flame size={44}/></div></div><div className="modal-body"><div className="onboarding-grid"><div><Server size={21}/><h3>Host it here</h3><p>Create independent servers with managed Java and server software.</p></div><div><Package size={21}/><h3>Make it yours</h3><p>Discover packs and mods from Modrinth and CurseForge.</p></div><div><ShieldCheck size={21}/><h3>Keep control</h3><p>Local files, explicit EULA acceptance, and recoverable backups.</p></div></div><p className="muted small">Servers start on localhost. Mods execute third-party code; choose projects you trust.</p></div><div className="modal-footer"><Button onClick={() => void run(async () => { await invoke('app.settings', { onboardingComplete: true }); await refresh(); navigate('modpacks'); })}>Explore modpacks</Button><Button variant="primary" icon={<Plus size={16}/>} onClick={() => void run(async () => { await invoke('app.settings', { onboardingComplete: true }); await refresh(); setCreate({}); })}>Create my first server</Button></div></Modal>
  {toast && <div className={`toast ${toast.error ? 'toast-error' : ''}`} role={toast.error ? 'alert' : 'status'}>{toast.error ? <CircleHelp size={19}/> : <Check size={19}/>}<span>{toast.text}</span><IconButton label="Dismiss notification" onClick={() => setToast(undefined)}><X size={16}/></IconButton></div>}
  </AppContext.Provider>;
}
