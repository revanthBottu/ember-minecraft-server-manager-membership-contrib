import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import { extractZip } from '../src/main/files/safety';
import type { DriveFolderReceipt } from '../src/main/cloud/drive-folder';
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

/** Recreate the upgrade from 0.1.1, which saved driveSync only on the local ZIP record. */
async function withPreviousCopies(retainLocally: number, year = 2000) {
  await connect();
  const folder = path.join(destination, 'Ember Backups', server.id);
  await fs.mkdir(folder, { recursive: true });
  const previous: string[] = [];
  for (let n = 0; n < 5; n++) {
    await fs.writeFile(path.join(server.directory, 'world', 'canary.txt'), 'snapshot ' + n);
    const record = await service.invoke('backup.create', { serverId: server.id });
    const file = path.join(folder, record.id + '.zip');
    const createdAt = new Date(Date.UTC(year, 0, n + 1)).toISOString();
    await fs.copyFile(record.path, file);
    store.put('backup', record.id, { ...record, createdAt, reason: 'cloud', driveSync: {
      path: file, copiedAt: createdAt, sha256: checksum(await fs.readFile(file)),
    } });
    previous.push(file);
  }
  store.put('settings', 'app', { ...store.settings(profile), backupRetention: retainLocally });
  expect(store.all('drive-receipt')).toHaveLength(0);
  await service.shutdown(); await open(); await settled();
  return { folder, previous };
}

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

  it('copies a combined local schedule and Drive backup from one snapshot and records a verified receipt', async()=>{
    await connect();
    store.put('settings','app',{...store.settings(profile),backupIntervalHours:1,googleDriveBackupEnabled:true});
    const create=vi.spyOn(service.backups,'create');
    const copied=await copy();
    expect(copied.status).toBe('sync-pending');
    expect(create).toHaveBeenCalledOnce();
    const [backup]=store.backups(server.id);
    expect(backup).toMatchObject({reason:'scheduled',id:copied.backupId});
    expect(store.get('drive-receipt',backup.id)).toMatchObject({serverId:server.id,backupId:backup.id,bytes:backup.size});
    expect(await fs.readFile(backup.path)).toEqual(await fs.readFile(copied.copyPath!));
    expect(store.backups(server.id)).toHaveLength(1);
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

  it('migrates verified historical ZIPs and keeps five per server even with only one local copy after reopening', async () => {
    const { folder, previous } = await withPreviousCopies(1);
    const first = await copy();
    expect(first).toMatchObject({ status: 'sync-pending', destination: 'desktop' });
    expect(store.backups(server.id)).toHaveLength(1);
    expect(await exists(previous[0])).toBe(false);
    expect(await fs.readdir(folder)).toHaveLength(5);
    await service.shutdown(); await open(); await settled();
    await service.invoke('drive.disconnect', undefined);
    expect(await fs.readdir(folder)).toHaveLength(5);
    await connect();
    const second = await copy();
    expect(second.status).toBe('sync-pending');
    expect(second.retentionWarning).toBeUndefined();
    const retained = [...previous.slice(2), first.copyPath!, second.copyPath!].sort();
    expect((await fs.readdir(folder)).map(name => path.join(folder, name)).sort()).toEqual(retained);
    expect(store.all<DriveFolderReceipt>('drive-receipt').map(receipt => receipt.path).sort()).toEqual(retained);
    expect(store.backups(server.id).map(b => b.id)).toEqual([second.backupId]);
    const restored = path.join(root, 'oldest-retained');
    await extractZip(previous[2], restored);
    expect(await fs.readFile(path.join(restored, 'world', 'canary.txt'), 'utf8')).toBe('snapshot 2');
  });

  it('retains the newest successful local and desktop backups after a system clock correction', async () => {
    const { folder, previous } = await withPreviousCopies(1, 2900);
    const copied = await copy();
    expect(copied.status).toBe('sync-pending');
    expect(copied.retentionWarning).toBeUndefined();
    expect(store.backups(server.id).map(b => b.id)).toEqual([copied.backupId]);
    expect(await exists(copied.copyPath!)).toBe(true);
    expect(await fs.readdir(folder)).toHaveLength(5);
    expect(await exists(previous[0])).toBe(false);
  });

  it('prunes after success only, distinguishes cleanup failure from copy failure, and retries cleanup on the next transfer', async () => {
    const { folder, previous } = await withPreviousCopies(10);
    vi.spyOn(service.driveFolder, 'copy').mockRejectedValueOnce(new Error('Disk full'));
    const prune = vi.spyOn(service.driveFolder, 'prune').mockRejectedValueOnce(new Error('Destination busy'));
    const failed = await copy();
    expect(failed.status).toBe('failed');
    expect(prune).not.toHaveBeenCalled();
    expect(await fs.readdir(folder)).toHaveLength(5);
    const retried = await copy();
    expect(retried).toMatchObject({ status: 'sync-pending', backupId: failed.backupId });
    expect(retried.retentionWarning).toBeTruthy();
    expect(retried.error).toBeUndefined();
    expect(await fs.readdir(folder)).toHaveLength(6);
    const next = await copy();
    expect(next.status).toBe('sync-pending');
    expect(next.retentionWarning).toBeUndefined();
    expect(next.backupId).not.toBe(retried.backupId);
    expect(await fs.readdir(folder)).toHaveLength(5);
    expect(await exists(previous[0])).toBe(false);
    expect(await exists(previous[1])).toBe(false);
    expect(store.backups(server.id)).toHaveLength(7);
    const expired = store.backups(server.id).filter(b => b.driveExpiredAt);
    expect(expired.map(b => b.id).sort()).toEqual(previous.slice(0, 2).map(file => path.basename(file, '.zip')).sort());
    expect(expired.every(b => !b.driveSync)).toBe(true);
    for (const backup of store.backups(server.id)) expect(await exists(backup.path)).toBe(true);
  });

  it('cancels retention on disconnect while preserving all destination copies and clearing stale status', async () => {
    const { folder } = await withPreviousCopies(5);
    const entered = deferred(), proceed = deferred();
    const original = service.driveFolder.prune.bind(service.driveFolder);
    vi.spyOn(service.driveFolder, 'prune').mockImplementationOnce(async (...args) => {
      entered.resolve(); await proceed.promise;
      return original(...args);
    });
    await service.invoke('drive.backupNow', { serverId: server.id });
    try {
      await entered.promise;
      await service.invoke('drive.disconnect', undefined);
    } finally { proceed.resolve(); }
    await settled();
    expect(state()).toBeUndefined();
    expect((await service.invoke('drive.status', undefined)).connected).toBe(false);
    expect(await fs.readdir(folder)).toHaveLength(6);
  });

  it('blocks deletion during handoff cleanup, then preserves Drive ZIPs and recovery data when the server is deleted', async () => {
    await connect();
    const entered = deferred(), proceed = deferred();
    const original = service.driveFolder.prune.bind(service.driveFolder);
    vi.spyOn(service.driveFolder, 'prune').mockImplementationOnce(async (...args) => {
      entered.resolve(); await proceed.promise;
      return original(...args);
    });
    const remove = () => service.invoke('server.delete', { id: server.id, confirmation: server.name });
    await service.invoke('drive.backupNow', { serverId: server.id });
    try {
      await entered.promise;
      await expect(remove()).rejects.toThrow(/Drive backup/);
      expect(await exists(server.directory)).toBe(true);
    } finally { proceed.resolve(); }
    await settled();
    const file = state()!.copyPath!, bytes = await fs.readFile(file);
    await remove();
    expect(await exists(server.directory)).toBe(false);
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(state()).toBeUndefined();
    expect(store.backups(server.id).some(b => b.reason === 'pre-modification')).toBe(true);
    expect(store.backups(server.id).some(b => b.driveSync?.path === file)).toBe(true);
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
