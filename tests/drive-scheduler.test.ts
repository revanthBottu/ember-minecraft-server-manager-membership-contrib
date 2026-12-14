import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {AppService,type DesktopActions} from '../src/main/service';
import {Store} from '../src/main/store';
import {extractZip} from '../src/main/files/safety';
import type {BackupRecord,DriveBackupState,ServerRecord} from '../src/shared/types';

let root:string,store:Store,service:AppService;
let connected:boolean;
const desktop:DesktopActions={pickFile:async()=>null,openExternal:async()=>{},openFolder:async()=>{},exportFile:async()=>null,getKey:()=>undefined,setKey:()=>{}};
const tick=()=> (service as unknown as {scheduledDriveBackups():Promise<void>}).scheduledDriveBackups();
const localTick=()=> (service as unknown as {scheduledBackups():Promise<void>}).scheduledBackups();
const state=(id:string)=>store.get<DriveBackupState>('drive-state',id)!;
beforeEach(async()=>{
  await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/drive-schedule-'));
  store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  store.put('settings','app',{...store.settings(root),googleDriveMode:'api'});
  service=new AppService(root,store,()=>{},desktop);await service.initialize();connected=true;
  vi.spyOn(service.drive,'status').mockImplementation(()=>({configured:true,connected,connecting:false}));
  vi.spyOn(service.drive,'upload').mockImplementation(async(file,onProgress)=>{
    const size=(await fs.stat(file.path)).size;onProgress?.(size,size);return{id:'remote-'+file.id,webViewLink:'https://drive.google.com/file/d/remote-'+file.id+'/view'};
  });
});
afterEach(async()=>{await service.shutdown();vi.restoreAllMocks();await fs.rm(root,{recursive:true,force:true});});
async function server(id:string,status:ServerRecord['status']='stopped'){
  const directory=path.join(root,'servers',id);await fs.mkdir(path.join(directory,'world'),{recursive:true});
  await fs.writeFile(path.join(directory,'world','level.dat'),'world-'+id);await fs.writeFile(path.join(directory,'server.properties'),'server-port=25565\n');
  const value:ServerRecord={id,name:'Server '+id,directory,status,kind:'vanilla',minecraftVersion:'1.21.1',port:25565,minMemory:256,maxMemory:1024,eulaAccepted:true,createdAt:new Date().toISOString(),runtimeVerified:false,jvmArgs:[]};store.put('server',id,value);return value;
}
function settings(changes:Record<string,unknown>){store.put('settings','app',{...store.settings(root),...changes});}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return{promise,resolve};}

describe('automatic per-server Google Drive backups',()=>{
  it('creates restorable local archives for every server and uploads only when an account is connected',async()=>{
    await server('one');await server('two');connected=false;await tick();expect(store.backups()).toHaveLength(0);
    connected=true;await tick();expect(service.drive.upload).toHaveBeenCalledTimes(2);expect(store.backups()).toHaveLength(2);
    for(const backup of store.backups()){
      expect(state(backup.serverId)).toMatchObject({status:'complete',backupId:backup.id,bytes:backup.size,total:backup.size});
      expect(backup.drive?.fileId).toBe('remote-'+backup.id);
      const restored=path.join(root,'verify',backup.serverId);await extractZip(backup.path,restored);
      expect(await fs.readFile(path.join(restored,'world','level.dat'),'utf8')).toBe('world-'+backup.serverId);
    }
  });
  it('uses each server completion time and applies interval changes without duplicating snapshots',async()=>{
    await server('one');await server('two');await tick();await tick();expect(service.drive.upload).toHaveBeenCalledTimes(2);
    store.put('drive-state','one',{...state('one'),lastUploadedAt:new Date(Date.now()-10*60_000).toISOString()});
    settings({googleDriveBackupIntervalMinutes:5});await tick();expect(service.drive.upload).toHaveBeenCalledTimes(3);
    expect(store.backups('one')).toHaveLength(2);expect(store.backups('two')).toHaveLength(1);
    expect(Date.parse(state('two').nextDueAt!)-Date.parse(state('two').lastUploadedAt!)).toBe(5*60_000);
  });
  it('does not upload using an old account while a new sign-in is pending',async()=>{
    await server('one');vi.mocked(service.drive.status).mockReturnValue({configured:true,connected:true,connecting:true});
    await tick();expect(service.drive.upload).not.toHaveBeenCalled();expect(store.backups()).toHaveLength(0);
    await expect(service.invoke('drive.backupNow',{})).rejects.toThrow('Finish Google sign-in');
  });
  it('automatically passes running servers to the live snapshot implementation without stop or restart',async()=>{
    const active=await server('online','running');
    vi.spyOn(service.runtime,'isRunning').mockReturnValue(true);
    const stop=vi.spyOn(service.runtime,'stop'),start=vi.spyOn(service.runtime,'start');
    const realCreate=service.backups.create.bind(service.backups);
    // Process/save acknowledgement behavior is exercised by the runtime snapshot tests.
    vi.spyOn(service.backups,'create').mockImplementation(async(value,name,reason)=>{
      expect(value.status).toBe('running');
      vi.mocked(service.runtime.isRunning).mockReturnValue(false);
      try{return{...await realCreate({...value,status:'stopped'},name,reason),snapshot:{mode:'live-save',warnings:['Mod-owned files may be saved independently.']}};}finally{vi.mocked(service.runtime.isRunning).mockReturnValue(true);}
    });
    await tick();expect(service.backups.create).toHaveBeenCalledOnce();expect(state(active.id)).toMatchObject({status:'complete',snapshot:{mode:'live-save'}});
    expect(stop).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();expect(store.server(active.id).status).toBe('running');
  });
  it('waits only for installation or lifecycle work and proceeds when it finishes',async()=>{
    const pending=await server('pending','starting');await tick();expect(state(pending.id).status).toBe('waiting');expect(service.drive.upload).not.toHaveBeenCalled();
    store.put('server',pending.id,{...pending,status:'stopped'});await tick();expect(state(pending.id).status).toBe('complete');
  });
  it('retains a failed upload snapshot and retries the identical archive instead of taking a second snapshot',async()=>{
    await server('one');vi.mocked(service.drive.upload).mockRejectedValueOnce(new Error('Google Drive storage is full.'));
    await tick();const failed=state('one'),backup=store.backups()[0];expect(failed.status).toBe('failed');expect(failed.error).toContain('storage is full');expect(backup.drive).toBeUndefined();await fs.access(backup.path);
    await tick();expect(service.drive.upload).toHaveBeenCalledOnce();
    store.put('drive-state','one',{...failed,retryAt:new Date(0).toISOString()});await tick();
    expect(store.backups()).toHaveLength(1);expect(state('one')).toMatchObject({status:'complete',backupId:backup.id});
    expect(vi.mocked(service.drive.upload).mock.calls.map(([file])=>file.id)).toEqual([backup.id,backup.id]);
  });
  it('runs an explicit backup while automatic backups are paused',async()=>{
    await server('one');settings({googleDriveBackupEnabled:false});await tick();expect(service.drive.upload).not.toHaveBeenCalled();
    await service.invoke('drive.backupNow',{serverId:'one'});await vi.waitFor(()=>expect(state('one')?.status).toBe('complete'));
    expect(service.drive.upload).toHaveBeenCalledOnce();
  });
  it('coalesces repeated requests while an upload is active and protects its local archive from deletion',async()=>{
    await server('one');const gate=deferred<void>();vi.mocked(service.drive.upload).mockImplementationOnce(async file=>{await gate.promise;return{id:'remote',webViewLink:'https://drive.google.com/file/d/remote/view'};});
    await service.invoke('drive.backupNow',{});await vi.waitFor(()=>expect(state('one')?.status).toBe('uploading'));
    const id=state('one').backupId!;
    try{
      await expect(service.invoke('backup.delete',{id})).rejects.toThrow('being transferred');
      await service.invoke('drive.backupNow',{});expect(state('one').status).toBe('uploading');
    }finally{gate.resolve();}
    await vi.waitFor(()=>expect(state('one')?.status).toBe('complete'));await tick();expect(service.drive.upload).toHaveBeenCalledOnce();
  });
  it('does not attach an old account upload to a newly connected account after an asynchronous disconnect',async()=>{
    await server('one');const gate=deferred<void>();
    vi.mocked(service.drive.upload).mockImplementationOnce(async()=>{await gate.promise;return{id:'old-account-file',webViewLink:'https://drive.google.com/file/d/old-account-file/view'};});
    vi.spyOn(service.drive,'disconnect').mockImplementation(async()=>{connected=false;});
    const work=tick();await vi.waitFor(()=>expect(state('one')?.status).toBe('uploading'));
    await service.invoke('drive.disconnect',undefined);connected=true;store.remove('drive-state','one');gate.resolve();await work;
    expect(store.backups()[0].drive).toBeUndefined();expect(store.get('drive-state','one')).toBeUndefined();await fs.access(store.backups()[0].path);
  });
  it('does not upload a snapshot to another account if the account changes while creating it',async()=>{
    await server('one');const gate=deferred<void>(),realCreate=service.backups.create.bind(service.backups);
    vi.spyOn(service.backups,'create').mockImplementation(async(...args)=>{const result=await realCreate(...args);await gate.promise;return result;});
    vi.spyOn(service.drive,'disconnect').mockImplementation(async()=>{connected=false;});
    const work=tick();await vi.waitFor(()=>expect(state('one')?.status).toBe('creating'));
    await service.invoke('drive.disconnect',undefined);gate.resolve();await work;expect(service.drive.upload).not.toHaveBeenCalled();expect(store.backups()).toHaveLength(1);
  });
  it('retention removes only old verified cloud copies and preserves pending snapshots and manual backups',async()=>{
    await server('one');await tick();const first=store.backups()[0];
    const manual=await service.invoke('backup.create',{serverId:'one',name:'Keep me'});
    const pending=await service.backups.create(store.server('one'),'Pending upload','cloud');store.put('backup',pending.id,pending);
    settings({backupRetention:1});store.put('drive-state','one',{...state('one'),lastUploadedAt:new Date(0).toISOString()});await tick();
    await expect(fs.access(first.path)).rejects.toThrow();expect(store.get('backup',first.id)).toBeUndefined();
    await fs.access(manual.path);await fs.access(pending.path);expect(store.backups().filter(b=>b.reason==='cloud'&&b.drive)).toHaveLength(1);
  });
  it('continues with other servers after one snapshot fails',async()=>{
    await server('bad');await server('good');const realCreate=service.backups.create.bind(service.backups);
    vi.spyOn(service.backups,'create').mockImplementation(async(s,...args)=>{if(s.id==='bad')throw new Error('World file remained busy.');return realCreate(s,...args);});
    await tick();expect(state('bad')).toMatchObject({status:'failed',error:'World file remained busy.'});expect(state('good').status).toBe('complete');
  });
  it('recovers an interrupted upload state across a real SQLite reopen',async()=>{
    await server('one');vi.mocked(service.drive.upload).mockRejectedValueOnce(new Error('offline'));await tick();const original=state('one');
    store.put('drive-state','one',{...original,status:'uploading'});await service.shutdown();
    store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));service=new AppService(root,store,()=>{},desktop);await service.initialize();
    expect(state('one')).toMatchObject({status:'failed',backupId:original.backupId});expect(state('one').retryAt).toBeUndefined();await fs.access(store.backups()[0].path);
  });
  it('migrates old stopped-only preferences without ever restarting a server',async()=>{
    await server('one');store.put('drive-state','one',{serverId:'one',status:'waiting-for-stop',restartPending:true});settings({googleDriveRunningPolicy:'stop-and-restart'});
    await service.shutdown();store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));service=new AppService(root,store,()=>{},desktop);await service.initialize();
    expect(state('one')).toEqual({serverId:'one',status:'waiting'});expect(store.settings(root)).not.toHaveProperty('googleDriveRunningPolicy');expect(service.runtime.isRunning('one')).toBe(false);
  });
  it('uses the same snapshot path for local automatic backups',async()=>{
    await server('one');settings({backupIntervalHours:1});await localTick();expect(store.backups()[0].reason).toBe('scheduled');await localTick();expect(store.backups()).toHaveLength(1);
  });
  it('shares one scheduled ZIP when both timers are due and keeps it through a failed upload',async()=>{
    await server('one');settings({backupIntervalHours:1,backupRetention:1});
    const create=vi.spyOn(service.backups,'create');
    vi.mocked(service.drive.upload).mockRejectedValueOnce(new Error('offline'));
    await service.invoke('drive.backupNow',{});
    await vi.waitFor(()=>expect(state('one')?.status).toBe('failed'));
    expect(create).toHaveBeenCalledTimes(1);
    const first=store.backups('one')[0];
    expect(first.reason).toBe('scheduled');
    expect(state('one').backupId).toBe(first.id);
    store.put('backup',first.id,{...first,createdAt:new Date(0).toISOString()});
    await localTick();
    expect(store.backups('one')).toHaveLength(2);
    await fs.access(first.path);
    await service.invoke('drive.backupNow',{});
    await vi.waitFor(()=>expect(state('one')?.status).toBe('complete'));
    expect(state('one').backupId).toBe(first.id);
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('does not attempt two captures after a disk failure or hammer the server on the next timer tick',async()=>{
    await server('one');settings({backupIntervalHours:1});
    const create=vi.spyOn(service.backups,'create').mockRejectedValue(new Error('Not enough disk space.'));
    await service.invoke('drive.backupNow',{});
    await vi.waitFor(()=>expect(state('one')?.status).toBe('failed'));
    await localTick();await tick();
    expect(create).toHaveBeenCalledOnce();
    expect(service.drive.upload).not.toHaveBeenCalled();
  });
  it('does not upload a damaged pending ZIP or remove it when making a replacement',async()=>{
    await server('one');
    vi.mocked(service.drive.upload).mockRejectedValueOnce(new Error('offline'));
    await tick();
    const damaged=store.backups()[0];
    const invalid=Buffer.alloc(damaged.size,1);
    await fs.writeFile(damaged.path,invalid);
    store.put('drive-state','one',{...state('one'),retryAt:new Date(0).toISOString()});
    await tick();
    expect(state('one').status).toBe('complete');
    expect(state('one').backupId).not.toBe(damaged.id);
    expect(vi.mocked(service.drive.upload).mock.calls[1][0].path).not.toBe(damaged.path);
    expect(await fs.readFile(damaged.path)).toEqual(invalid);
  });
  it('respects the retry time after a manual failure even if the regular interval is much longer',async()=>{
    await server('one');await tick();
    vi.mocked(service.drive.upload).mockRejectedValueOnce(new Error('offline'));
    await service.invoke('drive.backupNow',{serverId:'one'});
    await vi.waitFor(()=>expect(state('one').status).toBe('failed'));
    const failed=state('one');
    await tick();expect(service.drive.upload).toHaveBeenCalledTimes(2);
    store.put('drive-state','one',{...failed,retryAt:new Date(0).toISOString()});
    await tick();
    expect(state('one')).toMatchObject({status:'complete',backupId:failed.backupId});
    expect(service.drive.upload).toHaveBeenCalledTimes(3);
  });
  it('picks up a new manual request for a server already passed in the current cycle',async()=>{
    await server('one');await server('two');settings({googleDriveBackupEnabled:false});
    const [past,active]=store.servers(),gate=deferred<void>();
    vi.mocked(service.drive.upload).mockImplementationOnce(async()=>{
      await gate.promise;
      return{id:'remote',webViewLink:'https://drive.google.com/file/d/remote/view'};
    });
    try {
      await service.invoke('drive.backupNow',{serverId:active.id});
      await vi.waitFor(()=>expect(state(active.id)?.status).toBe('uploading'));
      await service.invoke('drive.backupNow',{serverId:past.id});
      await service.invoke('drive.backupNow',{serverId:past.id});
      expect(state(past.id).status).toBe('waiting');
    }finally{gate.resolve();}
    await vi.waitFor(()=>expect(state(past.id).status).toBe('complete'),{timeout:5000});
    expect(service.drive.upload).toHaveBeenCalledTimes(2);
  });
  it('clears the creating state when Drive disappears mid-snapshot and reuses the verified file after reconnection',async()=>{
    await server('one');
    const create=service.backups.create.bind(service.backups);
    const snapshots=vi.spyOn(service.backups,'create').mockImplementationOnce(async(...args)=>{
      const backup=await create(...args);
      connected=false;
      return backup;
    });
    await tick();
    expect(state('one')).toMatchObject({status:'failed',backupId:store.backups()[0].id});
    expect(service.drive.upload).not.toHaveBeenCalled();
    connected=true;
    await service.invoke('drive.backupNow',{serverId:'one'});
    await vi.waitFor(()=>expect(state('one').status).toBe('complete'));
    expect(snapshots).toHaveBeenCalledOnce();
    expect(service.drive.upload).toHaveBeenCalledOnce();
  });
  it('exposes live transfer progress without exporting SQLite on each progress callback',async()=>{
    await server('one');
    const write=vi.spyOn(store,'put');
    let extraWrites=-1,shown=-1;
    vi.mocked(service.drive.upload).mockImplementationOnce(async(file,progress)=>{
      const before=write.mock.calls.length;
      progress?.(37,100);
      shown=(await service.invoke('drive.status',undefined)).backups[0].bytes!;
      progress?.(100,100);
      extraWrites=write.mock.calls.length-before;
      return{id:'remote',webViewLink:'https://drive.google.com/file/d/remote/view'};
    });
    await tick();
    expect(shown).toBe(37);
    expect(extraWrites).toBe(0);
    expect(state('one').bytes).toBe(store.backups()[0].size);
  });
});
