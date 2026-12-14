import { useEffect, useState } from 'react';
import { ArrowRight, Download, FolderInput, Layers3, Package, Server, ShieldCheck } from 'lucide-react';
import type { CatalogProject, CatalogVersion, InstallRequest, ServerKind, SoftwareVersion } from '../shared/types';
import { useApp } from './context';
import { Badge, Button, ErrorBox, Field, invoke, Modal, titleCase, useAsync } from './ui';
import { PlayitSharing } from './Playit';
const software: { id: ServerKind; label: string; hint: string; group: string }[] = [
  { id: 'vanilla', label: 'Vanilla', hint: 'The original Minecraft experience', group: 'Classic' },
  { id: 'paper', label: 'Paper', hint: 'Performance & Bukkit plugins', group: 'Plugins' },
  { id: 'purpur', label: 'Purpur', hint: 'Paper with more customization', group: 'Plugins' },
  { id: 'folia', label: 'Folia', hint: 'Region-threaded, compatible plugins only', group: 'Plugins' },
  { id: 'fabric', label: 'Fabric', hint: 'Lightweight modding', group: 'Mods' },
  { id: 'forge', label: 'Forge', hint: 'An extensive mod ecosystem', group: 'Mods' },
  { id: 'neoforge', label: 'NeoForge', hint: 'Modern Forge-derived modding', group: 'Mods' },
  { id: 'quilt', label: 'Quilt', hint: 'Community-driven mod loader', group: 'Mods' },
  { id: 'velocity', label: 'Velocity', hint: 'Connect your Minecraft servers', group: 'Proxy' },
  { id: 'custom', label: 'Custom JAR', hint: 'Bring your own server software', group: 'Advanced' },
];
export function CreateDialog({ project, version: initialVersion, onClose }: { project?: CatalogProject; version?: CatalogVersion; onClose(): void }) {
  const app = useApp(); const [name, setName] = useState(project?.title || 'My Minecraft Server');
  const [mode, setMode] = useState<'new' | 'archive' | 'directory'>(project ? 'new' : 'new');
  const [kind, setKind] = useState<ServerKind>((app.page === 'custom' ? 'fabric' : 'vanilla'));
  const [mc, setMc] = useState(''); const [loader, setLoader] = useState(''); const [port, setPort] = useState(() => { let p = 25565; while (app.data.servers.some(s => s.port === p)) p++; return p; });
  const [memory, setMemory] = useState(app.data.settings.defaultMemory); const [archive, setArchive] = useState(''); const [jar, setJar] = useState('');
  const [selectedVersion, setSelectedVersion] = useState(initialVersion?.id || ''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [sharing, setSharing] = useState<Partial<Record<'new' | 'archive' | 'custom', boolean>>>({});
  // Keep local files opt-in even if the user switches source after choosing a public server.
  const source = mode === 'archive' ? 'archive' : kind === 'custom' ? 'custom' : 'new';
  const playit = sharing[source] ?? (source === 'new' && app.data.playit.linked && app.data.playit.autoShareNew);
  const versionFamily = kind === 'velocity' ? 'velocity' : 'vanilla';
  const gameVersions = useAsync(async () => ({ family: versionFamily, versions: await invoke('software.versions', { kind: versionFamily }) }), [versionFamily]);
  const gameList = gameVersions.data?.family === versionFamily ? gameVersions.data.versions : [];
  const validVersion = gameList.some(v => v.id === mc);
  const releases = useAsync(() => project ? invoke('catalog.versions', { provider: project.provider, id: project.id }) : Promise.resolve([]), [project?.id]);
  const loaderVersions = useAsync(() => mc && validVersion && !['vanilla','custom'].includes(kind) ? invoke('software.versions', { kind, minecraftVersion: mc }) : Promise.resolve([] as SoftwareVersion[]), [kind, mc, validVersion]);
  useEffect(() => { if (gameList.length && !validVersion) setMc(gameList.find(v => v.stable)?.id || gameList[0].id); }, [gameVersions.data, validVersion]);
  useEffect(() => { setLoader(loaderVersions.data?.[0]?.id || ''); }, [loaderVersions.data]);
  useEffect(() => { if (!selectedVersion && releases.data?.length) setSelectedVersion(releases.data[0].id); }, [releases.data]);
  const chosen = releases.data?.find(v => v.id === selectedVersion) || initialVersion;
  const submit = async () => {
    setBusy(true); setError('');
    try {
      let target;
      if (mode === 'directory') target = await invoke('server.import', { name: name.trim(), path: archive, kind, minecraftVersion: mc, jar: jar || undefined });
      else {
        const req: InstallRequest = { name: name.trim(), kind, minecraftVersion: mc, loaderVersion: loader || undefined, port, minMemory: Math.min(1024, memory), maxMemory: memory, playit };
        if (project && chosen) { req.provider = project.provider; req.projectId = project.id; req.versionId = chosen.id; req.minecraftVersion = chosen.gameVersions[0] || mc; req.kind = (chosen.loaders.find(l => ['fabric','forge','neoforge','quilt'].includes(l)) as ServerKind) || 'vanilla'; req.loaderVersion = undefined; }
        if (mode === 'archive') req.localArchive = archive;
        if (kind === 'custom') req.customJar = jar;
        target = await invoke('server.create', req);
      }
      await app.refresh(); app.openServer(target); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  return <Modal open onClose={() => !busy && onClose()} title={project ? `Install ${project.title}` : app.page === 'custom' ? 'Start your own modpack.' : 'A new world starts here.'} subtitle={project ? 'Ember will resolve the loader, Java runtime, files, and server overrides.' : 'Choose your server software. We’ll take care of the setup.'} wide>
    <form onSubmit={e => { e.preventDefault(); void submit(); }}><div className="modal-body create-body">
      {!project && <div className="segmented full"><button type="button" className={mode === 'new' ? 'selected' : ''} onClick={() => setMode('new')}><Server size={15}/>New server</button><button type="button" className={mode === 'archive' ? 'selected' : ''} onClick={() => setMode('archive')}><Package size={15}/>Import pack</button><button type="button" className={mode === 'directory' ? 'selected' : ''} onClick={() => setMode('directory')}><FolderInput size={15}/>Import server</button></div>}
      <Field label="Server name"><input value={name} onChange={e => setName(e.target.value)} required maxLength={80} autoFocus placeholder="Give your world a name"/></Field>
      {mode !== 'directory' && <PlayitSharing checked={playit} disabled={busy}
        onChange={value => setSharing(current => ({ ...current, [source]: value }))}/>}
      {project ? <><Field label="Modpack release"><select value={selectedVersion} onChange={e => setSelectedVersion(e.target.value)} required disabled={releases.loading}>{releases.loading ? <option>Loading releases…</option> : releases.data?.map(v => <option key={v.id} value={v.id}>{v.name} · {v.gameVersions.join(', ')} · {v.releaseType}</option>)}</select></Field><ErrorBox error={releases.error} retry={releases.reload}/>{chosen && <div className="release-summary"><Badge tone="accent">Minecraft {chosen.gameVersions.join(', ')}</Badge>{chosen.loaders.map(l => <Badge key={l}>{titleCase(l)}</Badge>)}<Badge tone={chosen.serverPackFileId ? 'green' : 'neutral'}>{chosen.serverPackFileId ? 'Official server pack available' : 'Server files resolved from manifest'}</Badge></div>}</> : <>
        {mode !== 'archive' && <Field label="Server software"><div className="software-grid">{software.map(s => <button type="button" key={s.id} className={`software-card ${kind === s.id ? 'selected' : ''}`} onClick={() => setKind(s.id)}><span><strong>{s.label}</strong><Badge>{s.group}</Badge></span><small>{s.hint}</small></button>)}</div></Field>}
        {(mode === 'archive' || mode === 'directory') && <Field label={mode === 'archive' ? 'MRPACK or CurseForge ZIP' : 'Existing server directory'} help="Imported files are copied into managed storage. The original stays in place."><div className="input-action"><input value={archive} readOnly required placeholder="Choose a local file or folder"/><Button type="button" onClick={async () => { const path = await app.run(() => invoke('app.pickFile', { type: mode === 'directory' ? 'directory' : 'archive' })); if (path) setArchive(path); }}>Browse</Button></div></Field>}
        {mode !== 'archive' && <div className="form-grid"><Field label={kind === 'velocity' ? 'Proxy software version' : 'Minecraft version'}><select value={validVersion ? mc : ''} onChange={e => setMc(e.target.value)} required disabled={gameVersions.loading || !gameList.length}>{gameVersions.loading || !gameList.length ? <option value="">Fetching versions…</option> : gameList.map(v => <option key={v.id} value={v.id}>{v.id}{v.stable ? '' : kind === 'velocity' ? ' (preview)' : ' (snapshot)'}</option>)}</select></Field>{!['vanilla','custom'].includes(kind) && <Field label={kind === 'velocity' ? 'Proxy build' : 'Loader / build version'}><select value={loader} onChange={e => setLoader(e.target.value)} disabled={loaderVersions.loading}>{loaderVersions.loading ? <option>Fetching versions…</option> : loaderVersions.data?.map(v => <option key={v.id} value={v.id}>{v.id}{v.stable ? '' : ' (preview)'}</option>)}</select></Field>}</div>}
        {(kind === 'custom' || mode === 'directory') && <Field label={mode === 'directory' ? 'Startup JAR name (optional)' : 'Server JAR'} help="JARs execute code on your machine. Only import software you trust."><div className="input-action"><input value={jar} onChange={e => setJar(e.target.value)} placeholder={mode === 'directory' ? 'server.jar' : 'Select a trusted JAR'} required={kind === 'custom'}/>{mode !== 'directory' && <Button type="button" onClick={async () => { const path = await app.run(() => invoke('app.pickFile', { type: 'jar' })); if (path) setJar(path); }}>Browse</Button>}</div></Field>}
        <ErrorBox error={gameVersions.error || loaderVersions.error}/>
      </>}
      <div className="form-grid"><Field label="Server port" help="Each running server needs a different port."><input type="number" value={port} onChange={e => setPort(Number(e.target.value))} min={1024} max={65535} required/></Field><Field label="Maximum memory" help={`Your machine has ${Math.floor(app.data.host.totalMemory / 1073741824)} GB of RAM.`}><select value={memory} onChange={e => setMemory(Number(e.target.value))}>{[1024,2048,3072,4096,6144,8192,12288,16384].filter(n => n * 1048576 < app.data.host.totalMemory * .8 || n === memory).map(n => <option key={n} value={n}>{n / 1024} GB</option>)}</select></Field></div>
      <div className="info-strip"><ShieldCheck size={18}/><span>{kind === 'velocity' ? 'The proxy listens on localhost by default. Configure backend server connections in velocity.toml after installation.' : 'Localhost by default. Minecraft EULA acceptance comes before your first start.'}</span></div><ErrorBox error={error}/>
    </div><div className="modal-footer"><Button type="button" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} icon={<Download size={16}/>} type="submit" disabled={!name.trim() || (project ? !chosen : mode === 'new' ? !validVersion || (kind === 'custom' && !jar) || (kind === 'velocity' && (loaderVersions.loading || !loader)) : !archive)}>{mode === 'directory' ? 'Import server' : 'Install server'}</Button></div></form>
  </Modal>;
}
