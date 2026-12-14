import { useCallback,useEffect,useRef,useState } from 'react';
import { Check,Clock,Cloud,CloudUpload,ExternalLink,FolderOpen,Link2,LoaderCircle,Monitor,RefreshCw,Unplug } from 'lucide-react';
import type { DriveBackupState,DriveStatus } from '../shared/types';
import { useApp } from './context';
import { BackupSnapshot } from './BackupSnapshot';
import { Badge,Button,bytes,ErrorBox,Field,Progress,SectionTitle } from './ui';

function useDrive() {
  const app=useApp();const [status,setStatus]=useState<DriveStatus|undefined>(app.data.drive);
  const [error,setError]=useState('');const [readError,setReadError]=useState('');const [busy,setBusy]=useState('');const actionSequence=useRef(0);
  useEffect(()=>{if(app.data.drive)setStatus(app.data.drive);},[app.data.drive]);
  useEffect(()=>{
    let mounted=true;
    const read=async()=>{try{const value=await window.ember.invoke('drive.status',undefined);if(mounted){setStatus(value);setReadError('');}}catch(error){if(mounted)setReadError(error instanceof Error?error.message:String(error));}};
    void read();const timer=setInterval(()=>void read(),5000);
    return()=>{mounted=false;clearInterval(timer);};
  },[]);
  const act=useCallback(async(name:string,action:()=>Promise<DriveStatus>,success?:string)=>{
    const sequence=++actionSequence.current;setBusy(name);setError('');
    try{const value=await action();if(sequence===actionSequence.current)setStatus(value);await app.refresh();if(success&&sequence===actionSequence.current)app.notify(success);return value;}
    catch(error){if(sequence===actionSequence.current)setError(error instanceof Error?error.message:String(error));return undefined;}
    finally{if(sequence===actionSequence.current)setBusy('');}
  },[app]);
  return{status,error:error||readError,busy,act};
}
const open=(url:string)=>window.ember.invoke('app.openExternal',{url});
const timestamp=(value:string)=>new Date(value).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});

const desktopGuide='https://support.google.com/drive/answer/10838124?hl=en';

export function driveStateLabel(state:DriveBackupState,mode?:DriveStatus['mode']) {
  const desktop=state.destination==='desktop'||(state.destination!=='api'&&mode!=='api');
  if(state.status==='sync-pending'||desktop&&state.status==='complete')return 'Copied / sync pending';
  if(state.status==='uploading')return desktop?'Copying to Drive folder':'Uploading to Drive';
  return {idle:'Waiting for next backup',waiting:'Backup pending',creating:'Creating snapshot',complete:'Uploaded to Drive',failed:'Needs attention'}[state.status];
}
export function DriveBackupPanel({serverId}:{serverId?:string}) {
  const app=useApp();const {status,error,busy,act}=useDrive();const direct=status?.mode==='api';
  const servers=app.data.servers.filter(server=>!serverId||server.id===serverId);
  return <section className="panel drive-backups" aria-label="Google Drive backups"><SectionTitle title="Google Drive backups" caption={status?.connected?(direct?'Existing direct API connection':'Backups copied to your selected sync folder'):'Keep a copy of your servers with Google Drive for desktop.'}><span className="drive-emblem small"><Cloud size={22}/></span></SectionTitle><ErrorBox error={error||status?.error}/>
    {!status&&!error?<div className="inline-loading"><LoaderCircle className="spin" size={17}/>Checking backup destination...</div>:!status?.connected?<div className="drive-backup-empty"><p>Set up Google Drive in Settings, sign in through the official desktop app, and connect its synced folder.</p><Button icon={<Link2 size={15}/>} onClick={()=>app.navigate('settings')}>Set up Google Drive</Button></div>:<>
      <div className="drive-backup-toolbar"><span>{app.data.settings.googleDriveBackupEnabled?`Automatic - Every ${app.data.settings.googleDriveBackupIntervalMinutes} minutes`:'Automatic backups paused'}</span><div className="drive-actions">{direct?status.folderUrl&&<Button variant="ghost" icon={<ExternalLink size={13}/>} onClick={()=>void app.run(()=>open(status.folderUrl!))}>Open Drive folder</Button>:<Button variant="ghost" icon={<FolderOpen size={14}/>} onClick={()=>void app.run(()=>window.ember.invoke('drive.desktop.openFolder',{}))}>Open backup folder</Button>}<Button disabled={!!busy||!servers.length} busy={busy==='all'} icon={<CloudUpload size={15}/>} onClick={()=>void act('all',()=>window.ember.invoke('drive.backupNow',serverId?{serverId}:{}),'Drive backup requests submitted.')}>{serverId?'Back up to Drive':'Back up all servers'}</Button></div></div>
      <p className="drive-sync-explanation">{retentionExplanation(direct)} {!direct && syncExplanation}</p>
      {status.desktop?.warning&&<div className="warning-box drive-folder-warning" role="status">{status.desktop.warning}</div>}
      {servers.length?<div className="drive-backup-list">{servers.map(server=>{
        const state=status.backups.find(backup=>backup.serverId===server.id);const working=state&&['creating','uploading'].includes(state.status);const api=state?.destination==='api'||(state?.destination!=='desktop'&&direct);const pending=state?.status==='sync-pending'||(state?.status==='complete'&&!api);
        return <div className="drive-backup-row" key={server.id}><span className={`drive-state-icon ${pending?'sync-pending':state?.status||'idle'}`}>{working?<LoaderCircle size={21} className="spin"/>:pending?<Clock size={21}/>:state?.status==='complete'?<Check size={21}/>:<Cloud size={21}/>}</span><div className="drive-backup-info"><strong>{server.name}</strong><span>{state?driveStateLabel(state,status.mode):'No Drive backup yet'}</span>{state?.status==='uploading'&&state.total!=null&&state.total>0&&<div className="drive-upload-progress"><Progress value={(state.bytes||0)/state.total*100}/><small>{bytes(state.bytes||0)} / {bytes(state.total)}</small></div>}<p>{state?.lastCopiedAt?`Last copied ${timestamp(state.lastCopiedAt)}`:api&&state?.lastUploadedAt?`Last uploaded ${timestamp(state.lastUploadedAt)}`:'Your first completed copy will appear here.'}{app.data.settings.googleDriveBackupEnabled&&state?.nextDueAt&&!state?.retryAt&&<span>Next: {timestamp(state.nextDueAt)}</span>}{app.data.settings.googleDriveBackupEnabled&&state?.retryAt&&<span>Retry: {timestamp(state.retryAt)}</span>}</p>{pending&&<p className="drive-sync-pending">Cloud completion is not confirmed by Ember. Check Google Drive for desktop.</p>}{state?.error&&<p className="text-red">{state.error}</p>}{state?.retentionWarning&&<p className="drive-retention-warning" role="status">{state.retentionWarning}</p>}<BackupSnapshot snapshot={state?.snapshot}/></div><div className="drive-row-actions">{state?.copyPath&&<Button variant="ghost" icon={<FolderOpen size={13}/>} onClick={()=>void app.run(()=>window.ember.invoke('drive.desktop.openFolder',{serverId:server.id}))}>Open backup folder</Button>}{state?.webViewLink&&api&&<Button variant="ghost" icon={<ExternalLink size={13}/>} onClick={()=>void app.run(()=>open(state.webViewLink!))}>View backup</Button>}<Button disabled={!!busy||!!working} busy={busy===server.id} icon={state?.status==='failed'?<RefreshCw size={14}/>:<CloudUpload size={14}/>} onClick={()=>void act(server.id,()=>window.ember.invoke('drive.backupNow',{serverId:server.id}),'Drive backup requested.')}>{state?.status==='failed'?'Retry':'Back up'}</Button></div></div>;
      })}</div>:<p className="muted small">Create a server to start backing up your worlds.</p>}
      <p className="drive-backup-note">Live backups keep players connected. Automatic world saving is briefly paused and restored where supported. Backup warnings explain server-specific limits for files that may keep changing.</p>
    </>}
  </section>;
}
const syncExplanation="Google Drive for desktop handles cloud syncing. Check its sync status to confirm the upload.";
const retentionExplanation = (direct: boolean) => `Ember keeps the latest 5 backups per server in ${direct ? 'Google Drive' : 'the selected folder'}. After verifying a new ZIP, Ember removes older backup copies it created there.`;

export function DriveSettings({enabled,intervalMinutes,saving,onSave,onEnabledChange,onIntervalChange}:{saving:boolean;onSave:()=>Promise<void>;enabled:boolean;intervalMinutes:number;onEnabledChange:(value:boolean)=>void;onIntervalChange:(value:number)=>void}) {
  const app=useApp();const {status,error,busy,act}=useDrive();const desktop=status?.desktop;const direct=status?.mode==='api';
  const candidates=desktop?.candidates||[];
  const chooseFolder=async()=>{
    const folder=await app.run(()=>window.ember.invoke('app.pickFile',{type:'directory'}));
    if(folder)await act('connect',()=>window.ember.invoke('drive.desktop.connect',{folder}),'Backup destination linked.');
  };
  return <section className="panel settings-section drive-settings" aria-labelledby="drive-settings-heading">
    <div className="drive-heading"><span className="drive-emblem"><Cloud size={24}/></span><div><h2 id="drive-settings-heading">Google Drive</h2><p>A second home for every server's backups.</p></div>{status&&<Badge tone={status.connected?'green':'neutral'}>{status.connected?(direct?'API connected':'Folder ready'):'Setup needed'}</Badge>}</div>
    <ErrorBox error={error||status?.error}/>
    {!status&&!error&&<div className="inline-loading"><LoaderCircle className="spin" size={17}/>Checking Google Drive...</div>}
    {status&&<>
      <div className="drive-desktop-intro"><span className="drive-desktop-icon"><Monitor size={22}/></span><div><strong>Google Drive for desktop</strong><p>Sign in through Google's official app, then connect its synced folder here.</p></div></div>
      <div className="drive-actions">{desktop?.installed?<Button disabled={!!busy} busy={busy==='open'} icon={<ExternalLink size={14}/>} onClick={()=>void act('open',()=>window.ember.invoke('drive.desktop.open',undefined))}>Open Google Drive</Button>:<Button icon={<ExternalLink size={14}/>} onClick={()=>void app.run(()=>open(desktopGuide))}>Get Google Drive</Button>}<span className="drive-app-state">{desktop?.installed?(desktop.running?'Desktop app running':'Desktop app installed'):'Desktop app not detected'}</span></div>
      {desktop?.folder?<div className="drive-linked-folder"><div><FolderOpen size={20}/><div><strong>Backup destination</strong><code>{desktop.folder}</code></div><Button variant="ghost" disabled={!!busy} busy={busy==='disconnect'} icon={<Unplug size={14}/>} onClick={()=>void act('disconnect',()=>window.ember.invoke('drive.disconnect',undefined),'Ember backup destination unlinked.')}>Disconnect</Button></div><p>Disconnect only unlinks Ember. Your Google sign-in and existing backup files stay in place.</p></div>:direct&&status.connected?<div className="drive-linked-folder"><div><Cloud size={20}/><div><strong>Existing direct API connection</strong><p>You can switch to a desktop sync folder below.</p></div><Button variant="ghost" disabled={!!busy} busy={busy==='disconnect'} icon={<Unplug size={14}/>} onClick={()=>void act('disconnect',()=>window.ember.invoke('drive.disconnect',undefined),'Direct API connection disconnected.')}>Disconnect</Button></div></div>:null}
      <div className="drive-setup"><div className="drive-setup-title"><FolderOpen size={18}/><h3>{desktop?.folder?'Choose a different folder':'Connect your Drive folder'}</h3></div><p>{candidates.length===1?'One Google Drive location was detected. Connect it, or choose a mirrored folder yourself.':candidates.length>1?'Several Google Drive locations were detected. Choose the folder you want Ember to use.':'After signing in to Google Drive for desktop, choose a folder it already syncs. Mirrored folders may need to be selected manually.'}</p>{candidates.length===1&&<code className="drive-detected-folder">{candidates[0].path}</code>}<div className="drive-actions">{candidates.length===1&&<Button variant="primary" disabled={!!busy} busy={busy==='connect'} icon={<Link2 size={15}/>} onClick={()=>void act('connect',()=>window.ember.invoke('drive.desktop.connect',{}),'Backup destination linked.')}>Connect Drive folder</Button>}<Button disabled={!!busy} busy={busy==='connect'} icon={<FolderOpen size={15}/>} onClick={()=>void chooseFolder()}>Choose folder</Button></div><p className="drive-folder-help">Choose a location already synchronized by Google Drive. Selecting an ordinary local folder does not enable cloud syncing.</p></div>
      {desktop?.warning&&<div className="warning-box drive-folder-warning" role="status">{desktop.warning}</div>}
      {desktop?.folder&&desktop.recognized===false&&!desktop.warning&&<div className="warning-box drive-folder-warning" role="status">This folder was not recognized as a Google Drive location. Confirm in Google Drive for desktop that it is synchronized.</div>}
      <p className="drive-sync-explanation">{retentionExplanation(direct)} {!direct && syncExplanation}</p>
      <div className="drive-preferences"><label className="drive-switch-row"><div><strong>Automatic Google Drive backups</strong><span>Include every server in this workspace.</span></div><input type="checkbox" role="switch" checked={enabled} onChange={event=>onEnabledChange(event.target.checked)} aria-label="Automatic Google Drive backups"/></label><Field label="Google Drive backup interval (minutes)" help="Choose 5-43,200 minutes. The schedule runs while Ember is open."><input type="number" min={5} max={43200} step={1} disabled={!enabled} value={intervalMinutes} onChange={event=>onIntervalChange(Number(event.target.value))}/></Field><p className="drive-live-note">Live backups keep players connected. Ember briefly pauses automatic world saving where supported, then restores it. Files managed by mods may keep changing; review any backup warnings.</p><Button variant="secondary" busy={saving} icon={<Check size={15}/>} onClick={()=>void onSave()}>Save backup preferences</Button></div>
      <div className="drive-actions"><Button disabled={!status.connected||!!busy||!app.data.servers.length} busy={busy==='backup'} icon={<CloudUpload size={15}/>} onClick={()=>void act('backup',()=>window.ember.invoke('drive.backupNow',{}),'Drive backup requests submitted.')}>Back up all servers now</Button>{status.connected&&!direct&&<Button variant="ghost" icon={<FolderOpen size={14}/>} onClick={()=>void app.run(()=>window.ember.invoke('drive.desktop.openFolder',{}))}>Open backup folder</Button>}{direct&&status.folderUrl&&<Button variant="ghost" icon={<ExternalLink size={13}/>} onClick={()=>void app.run(()=>open(status.folderUrl!))}>Open Drive folder</Button>}</div>
    </>}
  </section>;
}
