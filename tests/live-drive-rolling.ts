/** Opt-in test with one real JVM and a local stand-in for the sync folder.
 * The sixth rotation is fired by the actual five-minute scheduler. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import { extractZip, safePath } from '../src/main/files/safety';
import { writeProperties } from '../src/main/properties';
import { portAvailable, queryStatus } from '../src/main/runtime/status';
import { cloneRuntimeInstallation, discoverInstalledServers, readRuntimeConsent } from './live-server-runtimes';
import type { DriveBackupState, ServerRecord } from '../src/shared/types';

async function main(){
  const local=path.resolve('.local');
  const consent=()=>readRuntimeConsent(path.join(local,'consent','minecraft-eula.json'));
  await consent();
  const source=(await discoverInstalledServers(['.local/install-live'])).find(({server})=>
    server.kind==='vanilla' && server.minecraftVersion==='1.21.1' && !server.modpackName)?.server;
  assert(source?.launch,'Install the vanilla 1.21.1 test fixture in .local/install-live first.');
  const id=randomUUID(),run=await safePath(local,'rolling-'+id),root=path.join(run,'profile');
  const directory=path.join(root,'servers',id),destination=path.join(run,'simulated-drive');
  await fs.mkdir(path.dirname(directory),{recursive:true});
  await fs.mkdir(destination);
  await cloneRuntimeInstallation(source,directory);
  const store=await Store.open(root);
  store.put('settings','app',{storagePath:root,backupIntervalHours:0,backupRetention:1,googleDriveMode:'desktop',
    googleDriveBackupEnabled:false,googleDriveBackupIntervalMinutes:5});
  let port=28260;
  while(!await portAvailable(port))port++;
  const server:ServerRecord={...source,id,directory,name:'Live rotation',port,javaVersion:21,
    minMemory:512,maxMemory:2048,jvmArgs:['-XX:ActiveProcessorCount=2'],launch:{...source.launch,cwd:directory},
    autoStart:false,autoRestart:false,runtimeVerified:false,eulaAccepted:false,status:'awaiting-eula'};
  await writeProperties(directory,{'server-ip':'127.0.0.1','server-port':String(port),'online-mode':'true',
    'enable-query':'false','enable-rcon':'false','enable-status':'true','level-name':'world','view-distance':'2',
    'simulation-distance':'2','pause-when-empty-seconds':'0'});
  const app=new AppService(root,store,()=>{},{getKey:()=>undefined,setKey:()=>{},pickFile:async()=>null,
    openFolder:async()=>{},openExternal:async()=>{},exportFile:async()=>null});
  let watching=false,probes=0;
  const pid=()=>(app.runtime as unknown as {running:Map<string,{process:{pid:number}}>}).running.get(id)?.process.pid;
  const copies:string[]=[];
  const state=()=>store.get<DriveBackupState>('drive-state',id);
  const until=async(check:()=>boolean,seconds:number)=>{
    const end=Date.now()+seconds*1000;
    while(!check()){
      assert(Date.now()<end,'Timed out waiting for '+(state()?.status??store.server(id).status));
      assert(!state()?.error,state()?.error);
      await sleep(500);
    }
  };
  let monitor:Promise<void>|undefined;
  try {
    await app.initialize();
    store.put('server',id,server);
    await app.invoke('drive.desktop.connect',{folder:destination});
    await consent();
    await app.invoke('server.action',{id,action:'accept-eula'});
    await app.invoke('server.action',{id,action:'start'});
    await until(()=>store.server(id).status==='running'&&store.server(id).runtimeVerified,300);
    const original=pid();
    assert(original);
    watching=true;
    const errors:string[]=[];
    monitor=(async()=>{
      while(watching){
        try{
          const result=await queryStatus(port,'127.0.0.1',10000);
          assert.equal(pid(),original);
          assert.equal(result.version?.name,'1.21.1');
          probes++;
        }catch(error){errors.push((error as Error).message);}
        await sleep(1500);
      }
    })();
    const folder=path.join(destination,'Ember Backups',id);
    for(let n=1;n<=6;n++){
      const now=Date.now();
      await fs.writeFile(path.join(directory,'revision.txt'),String(n));
      if(n<=5)await app.invoke('drive.backupNow',{serverId:id});
      else await app.invoke('app.settings',{googleDriveBackupEnabled:true});
      await until(()=>!!state()?.backupId&&!copies.includes(state()!.backupId!)&&state()?.status==='sync-pending',n===6?540:240);
      const current=state()!;
      if(n===6)assert(Date.now()-now>=295000,'Scheduled backup ran too soon');
      assert.equal(current.retentionWarning,undefined);
      assert.equal(current.snapshot?.mode,'live-save');
      assert.equal(pid(),original);
      copies.push(current.backupId!);
      assert.deepEqual((await fs.readdir(folder)).sort(),copies.slice(-5).map(x=>x+'.zip').sort());
      assert.equal(store.backups(id).length,1);
      console.log('Live rotation',n,'duration seconds',Math.round((Date.now()-now)/1000),'status responses',probes);
    }
    await app.invoke('app.settings',{googleDriveBackupEnabled:false});
    const extracted=path.join(run,'check-latest');
    await extractZip(path.join(folder,copies.at(-1)+'.zip'),extracted);
    assert.equal(await fs.readFile(path.join(extracted,'revision.txt'),'utf8'),'6');
    assert((await fs.stat(path.join(extracted,'world/level.dat'))).size>0);
    assert.equal(store.all('drive-receipt').length,5);
    assert.equal(pid(),original);
    watching=false;
    await monitor;
    assert.deepEqual(errors,[]);
    assert(probes>50);
    await app.invoke('server.action',{id,action:'stop'});
    assert(await portAvailable(port));
    assert(app.runtime.logs(id).some(l=>/Server process exited with code 0\./.test(l.text)));
    const report={version:source.minecraftVersion,liveCopies:copies.length,kept:5,local:1,unchangedProcess:true,
      scheduledLast:true,savedWorld:true,successfulProbes:probes,failedProbes:errors.length,cleanExit:true};
    await fs.writeFile(path.join(run,'results.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report));
  } finally {watching=false;await monitor;await app.shutdown();}
}
void main().catch(error=>{console.error(error);process.exitCode=1});
