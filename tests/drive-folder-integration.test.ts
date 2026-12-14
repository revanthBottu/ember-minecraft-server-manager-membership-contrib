import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { extractZip } from '../src/main/files/safety';
import type { DriveBackupState, ServerRecord } from '../src/shared/types';

let root:string,profile:string,destination:string,store:Store,service:AppService,server:ServerRecord;
const desktop:DesktopActions={pickFile:async()=>null,openExternal:async()=>{},openFolder:async()=>{},exportFile:async()=>null,getKey:()=>undefined,setKey:()=>{}};
const checksum=(value:Uint8Array)=>createHash('sha256').update(value).digest('hex');
const state=()=>store.get<DriveBackupState>('drive-state',server.id);
const exists=(file:string)=>fs.access(file).then(()=>true,()=>false);
function deferred<T=void>(){let resolve!:(value:T)=>void;let reject!:(error:Error)=>void;const promise=new Promise<T>((done,fail)=>{resolve=done;reject=fail;});return{promise,resolve,reject};}
async function settled(){await vi.waitFor(()=>expect((service as unknown as {scheduling:boolean}).scheduling).toBe(false),{timeout:10000,interval:25});}
async function open(){
  store=await Store.open(profile,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  service=new AppService(profile,store,()=>{},desktop);
  vi.spyOn(service.driveFolder,'status').mockResolvedValue({installed:false,running:false,candidates:[]});
  vi.spyOn(service.drive,'upload');vi.spyOn(service.drive,'connect');
  await service.initialize();
}
async function connect(){const status=await service.invoke('drive.desktop.connect',{folder:destination});await settled();return status;}
async function copy(){await service.invoke('drive.backupNow',{serverId:server.id});await settled();return state()!;}

beforeEach(async()=>{
  await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/drive-folder-service-'));profile=path.join(root,'profile');destination=path.join(root,'selected-local-folder');await fs.mkdir(destination);
  await open();
  store.put('settings','app',{...store.settings(profile),backupIntervalHours:0,googleDriveBackupEnabled:false,googleDriveBackupIntervalMinutes:17});
  const directory=path.join(profile,'servers','fixture');await fs.mkdir(path.join(directory,'world'),{recursive:true});
  await fs.writeFile(path.join(directory,'world','level.dat'),'Original isolated test world');await fs.writeFile(path.join(directory,'world','canary.txt'),'World unchanged by folder handoff');await fs.writeFile(path.join(directory,'eula.txt'),'eula=false\n');await fs.writeFile(path.join(directory,'server.properties'),'server-ip=127.0.0.1\nlevel-name=world\n');
  server={id:'fixture',name:'Folder handoff fixture',directory,kind:'custom',minecraftVersion:'1.21.1',port:28891,minMemory:256,maxMemory:1024,eulaAccepted:false,runtimeVerified:false,status:'awaiting-eula',createdAt:new Date().toISOString(),jvmArgs:[]};store.put('server',server.id,server);
});
afterEach(async()=>{await service.shutdown();vi.restoreAllMocks();await fs.rm(root,{recursive:true,force:true});});

describe('credential-free Drive desktop handoff integration',()=>{
  it('defaults to folder setup and does not authenticate or upload through the OAuth client',async()=>{
    expect((await service.invoke('app.bootstrap',undefined)).drive).toMatchObject({mode:'desktop',configured:false,connected:false});
    await expect(service.invoke('drive.connect',undefined)).rejects.toThrow('Google Drive for desktop');
    await expect(service.invoke('drive.desktop.connect',{})).rejects.toThrow('choose your synced Drive folder');
    await expect(service.invoke('drive.backupNow',{})).rejects.toThrow('Connect Google Drive');
    expect(service.drive.connect).not.toHaveBeenCalled();expect(service.drive.upload).not.toHaveBeenCalled();expect(store.backups()).toHaveLength(0);
  });

  it('copies a real restorable ZIP and reports only locally verified Pending sync',async()=>{
    const configured=await connect();
    expect(configured).toMatchObject({mode:'desktop',configured:true,connected:true,desktop:{installed:false,running:false,folder:destination,recognized:false}});
    expect(configured.desktop?.warning).toMatch(/only verifies the local copy/);
    const copied=await copy();
    expect(copied).toMatchObject({status:'sync-pending',destination:'desktop'});
    expect(copied.lastCopiedAt).toBeTruthy();expect(copied.lastUploadedAt).toBeUndefined();expect(copied.fileId).toBeUndefined();expect(copied.webViewLink).toBeUndefined();
    const backup=store.backups(server.id)[0];expect(backup.drive).toBeUndefined();expect(backup.driveSync?.path).toBe(copied.copyPath);
    const original=await fs.readFile(backup.path),handoff=await fs.readFile(copied.copyPath!);expect(handoff).toEqual(original);expect(backup.driveSync?.sha256).toBe(checksum(original));
    const restored=path.join(root,'restored');await extractZip(copied.copyPath!,restored);expect(await fs.readFile(path.join(restored,'world','canary.txt'),'utf8')).toBe('World unchanged by folder handoff');
    expect(await fs.readFile(path.join(server.directory,'world','level.dat'),'utf8')).toBe('Original isolated test world');expect(store.server(server.id)).toEqual(server);
    expect(Date.parse(copied.nextDueAt!)-Date.parse(copied.lastCopiedAt!)).toBeGreaterThanOrEqual(17*60_000);expect(service.drive.upload).not.toHaveBeenCalled();
    expect(store.activity().some(item=>/upload.*verified|synced to Google/i.test(item.title))).toBe(false);
  });

  it('persists a pending local copy across reopening and disconnect preserves both ZIPs',async()=>{
    await connect();const copied=await copy(),backup=store.backups(server.id)[0];const bytes=await fs.readFile(backup.path);
    await service.shutdown();await open();
    const status=await service.invoke('drive.status',undefined);expect(status).toMatchObject({mode:'desktop',connected:true,desktop:{folder:destination}});expect(status.backups[0]).toEqual(copied);
    expect(store.backups(server.id)[0].driveSync).toEqual(backup.driveSync);
    await service.invoke('drive.disconnect',undefined);expect((await service.invoke('drive.status',undefined)).connected).toBe(false);
    expect(await fs.readFile(backup.path)).toEqual(bytes);expect(await fs.readFile(copied.copyPath!)).toEqual(bytes);expect(store.server(server.id).eulaAccepted).toBe(false);
  });

  it('rejects managed storage overlap and a destination that disappeared without creating another snapshot',async()=>{
    await expect(service.invoke('drive.desktop.connect',{folder:profile})).rejects.toThrow('managed server directory');
    await connect();await copy();const before=store.backups(server.id);
    await fs.rename(destination,path.join(root,'disconnected-folder'));
    await expect(service.invoke('drive.backupNow',{serverId:server.id})).rejects.toThrow(/unavailable|unsafe/i);
    expect((await service.invoke('drive.status',undefined))).toMatchObject({configured:true,connected:false});expect(store.backups(server.id)).toEqual(before);
  });

  it('retains a failed copy snapshot and retries exactly those archived bytes',async()=>{
    await connect();vi.spyOn(service.driveFolder,'copy').mockRejectedValueOnce(Object.assign(new Error('Destination disk full'),{code:'ENOSPC'}));
    const failed=await copy();expect(failed).toMatchObject({status:'failed',error:'Destination disk full'});const backup=store.backups(server.id)[0],before=await fs.readFile(backup.path);
    expect(backup.driveSync).toBeUndefined();expect(await exists(backup.path)).toBe(true);
    await fs.writeFile(path.join(server.directory,'world','canary.txt'),'Later world state must not replace the pending archive');
    const retried=await copy();expect(retried.status).toBe('sync-pending');expect(retried.backupId).toBe(backup.id);expect(store.backups(server.id)).toHaveLength(1);expect(await fs.readFile(retried.copyPath!)).toEqual(before);
  });

  it('retains completed handoff copies when local snapshot retention runs',async()=>{
    store.put('settings','app',{...store.settings(profile),backupRetention:1});await connect();const first=await copy(),firstBackup=store.backups(server.id)[0];
    await fs.writeFile(path.join(server.directory,'world','canary.txt'),'Next test snapshot');const second=await copy();expect(second.backupId).not.toBe(first.backupId);
    expect(store.backups(server.id)).toHaveLength(1);expect(await exists(firstBackup.path)).toBe(false);expect(await exists(first.copyPath!)).toBe(true);expect(await exists(second.copyPath!)).toBe(true);
    expect(second.status).toBe('sync-pending');expect(service.drive.upload).not.toHaveBeenCalled();
  });

  it.each(['disconnect','new selection'] as const)('does not persist a stale folder configuration after %s',async(action)=>{
    const entered=deferred(),finish=deferred(),original=service.driveFolder.configure.bind(service.driveFolder);
    vi.spyOn(service.driveFolder,'configure').mockImplementationOnce(async folder=>{const identity=await original(folder);entered.resolve();await finish.promise;return identity;});
    const stale=service.invoke('drive.desktop.connect',{folder:destination}).then(()=>undefined,error=>error as Error);
    let next:string|undefined;
    try {
      await entered.promise;
      if(action==='disconnect')await service.invoke('drive.disconnect',undefined);
      else {next=path.join(root,'new-selection');await fs.mkdir(next);await service.invoke('drive.desktop.connect',{folder:next});}
    } finally {finish.resolve();}
    expect(await stale).toMatchObject({message:'Drive folder selection was cancelled.'});await settled();
    const status=await service.invoke('drive.status',undefined);expect(status.desktop?.folder).toBe(next);expect(status.configured).toBe(!!next);expect(store.backups()).toHaveLength(0);
  });

  it.each(['disconnect','new selection'] as const)('does not apply a late legacy credentials-file read after %s',async(action)=>{
    const file=path.join(root,'diagnostic-client.json');await fs.writeFile(file,JSON.stringify({installed:{client_id:'isolated-diagnostic.apps.googleusercontent.com'}}));
    const entered=deferred(),finish=deferred(),read=fs.readFile.bind(fs);
    vi.spyOn(fs,'readFile').mockImplementation((async(filePath:any,options:any)=>{if(filePath===file){entered.resolve();await finish.promise;}return read(filePath,options);}) as typeof fs.readFile);
    const configure=vi.spyOn(service.drive,'configure');
    const stale=service.invoke('drive.configure',{credentialsFile:file}).then(()=>undefined,error=>error as Error);
    try {await entered.promise;if(action==='disconnect')await service.invoke('drive.disconnect',undefined);else await connect();}
    finally {finish.resolve();}
    expect(await stale).toMatchObject({message:'Drive configuration was cancelled.'});expect(configure).not.toHaveBeenCalled();expect(store.settings(profile).googleDriveMode).toBe('desktop');
    const status=await service.invoke('drive.status',undefined);expect(status.configured).toBe(action==='new selection');expect(status.desktop?.folder).toBe(action==='new selection'?destination:undefined);
  });

  it('ignores a stale status failure after a new folder selection commits',async()=>{
    await connect();const next=path.join(root,'next-folder');await fs.mkdir(next);
    const configured=deferred(),finish=deferred(),original=service.driveFolder.configure.bind(service.driveFolder);
    vi.spyOn(service.driveFolder,'configure').mockImplementationOnce(async folder=>{const identity=await original(folder);configured.resolve();await finish.promise;return identity;});
    const selection=service.invoke('drive.desktop.connect',{folder:next});
    await configured.promise;
    const reading=deferred(),statusResult=deferred<never>();
    vi.mocked(service.driveFolder.status).mockImplementationOnce(async()=>{reading.resolve();return statusResult.promise;});
    const staleRefresh=(service as unknown as {refreshDriveDesktop(force:boolean):Promise<void>}).refreshDriveDesktop(true);
    try {
      await reading.promise;finish.resolve();await selection;
      statusResult.reject(new Error('Old Drive mount disappeared'));
      await staleRefresh;await settled();
    } finally {finish.resolve();statusResult.reject(new Error('Diagnostic cleanup'));}
    const current=await service.invoke('drive.status',undefined);expect(current).toMatchObject({mode:'desktop',configured:true,connected:true,desktop:{folder:next}});expect(current.error).toBeUndefined();
  });
});
