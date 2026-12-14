/** Opt-in, real provider-to-Minecraft checks. Run only on an isolated local test machine.
 * Uses the explicit test consent file checked by live-server-runtimes.ts.
 * Use --verified for the published matrix, or supply batch choices under .local/hundred.
 * No provider credentials or user servers are copied into these profiles. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { AppService } from '../src/main/service';
import { Store } from '../src/main/store';
import { readRuntimeConsent } from './live-server-runtimes';
import { queryStatus, portAvailable } from '../src/main/runtime/status';
import { startupIndicator } from '../src/main/runtime/process';
import { safePath } from '../src/main/files/safety';
import { readProperties } from '../src/main/properties';
import type { Provider, ServerKind } from '../src/shared/types';

type Choice = {provider:Provider; projectId:string; versionId:string; title:string; release:string; loader:ServerKind; minecraftVersion:string};
type Row = Choice & {id?:string; stage:string; error?:string; passed:boolean; startedAt:string; finishedAt?:string; port:number; mods?:number; loaderVersion?:string; java?:number; protocol?:number; advertised?:string; elapsedMs?:number; startupMs?:number; installedMs?:number; marker?:boolean; list?:boolean; cleanStop?:boolean; savedWorld?:boolean; released?:boolean; verified?:boolean;};
const base=path.resolve('.local/hundred');
const replay=process.argv.includes('--verified');
const batch=replay?'verified':process.env.EMBER_TEST_PACK_BATCH??'';
if(batch)assert(/^[a-z][a-z0-9-]{0,30}$/.test(batch));
const prefix=batch?batch+'-':'';
const portBase=Number(process.env.EMBER_TEST_PACK_PORT??28600);
assert(Number.isInteger(portBase)&&portBase>=1024&&portBase<=64000);
const providerId=(p:Choice)=>p.provider+'-'+p.projectId;
const normalize=(s:string)=>s.toLowerCase().replace(/[^a-z0-9\p{L}]/gu,'');
const local=path.resolve('.local');
const consent=async()=>readRuntimeConsent(await safePath(local,'consent/minecraft-eula.json'));
const safeError=(e:unknown)=>String(e instanceof Error?e.message:e).replace(/\$2[aby]\$\d{2}\$[./a-z0-9]{53}/gi,'[redacted]').replace(/https?:\/\/\S+/gi,'[link]').slice(0,1000);
async function readList(name:string):Promise<Choice[]> {
  try {const list=JSON.parse(await fs.readFile(await safePath(base,name+'.json'),'utf8')); assert(Array.isArray(list)); return list;}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
}
async function getKey(){
  if(process.env.CURSEFORGE_API_KEY)return process.env.CURSEFORGE_API_KEY;
  const file=await safePath(local,'credentials/curseforge.dpapi');
  if(process.platform!=='win32'||!await fs.stat(file).catch(()=>null)) return;
  const cmd='$secure=ConvertTo-SecureString ((Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim()); $pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); try {[Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)}';
  const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',cmd],{windowsHide:true,timeout:15000,env:{...process.env,EMBER_KEY_FILE:file}});
  return stdout.trim();
}
async function main(){
  await consent();
  await fs.mkdir(base,{recursive:true});
  const published:Choice[]=replay?JSON.parse(await fs.readFile('docs/verified-modpacks.json','utf8')):[];
  if(replay)assert(Array.isArray(published)&&published.length>0);
  const key=await getKey();
  const root=await safePath(local,'hundred/run-'+randomUUID().slice(0,8)); await fs.mkdir(root,{recursive:true});
  const cacheRoot=await safePath(local,batch&&process.env.EMBER_TEST_PACK_ISOLATE_CACHE==='1'?'hundred/'+batch+'-cache':'install-live');
  await fs.mkdir(cacheRoot,{recursive:true});
  const store=await Store.open(root);
  store.put('settings','app',{storagePath:root,backupIntervalHours:0,googleDriveBackupEnabled:false,downloadConcurrency:7});
  const app=new AppService(cacheRoot,store,()=>{},{pickFile:async()=>null,openFolder:async()=>{},openExternal:async()=>{},exportFile:async f=>f,getKey:()=>key,setKey:()=>{}});
  await app.initialize();
  const report=await safePath(base,prefix+'runs.json');
  const rows:Row[]=await fs.readFile(report,'utf8').then(s=>JSON.parse(s)).catch(e=>{if(e.code!=='ENOENT')throw e;return []});
  const seen=new Set(rows.map(providerId));const titles=new Set(rows.filter(r=>r.passed).map(x=>normalize(x.title)));
  let interrupted=false, installCount=0, turn=0;
  const active=new Set<Row>();const tasks=new Set<Promise<void>>();
  let writing=Promise.resolve();
  const save=()=>writing=writing.then(async()=>{await fs.writeFile(report+'.tmp',JSON.stringify(rows,null,2));await fs.rename(report+'.tmp',report)});
  const target = Number(process.env.EMBER_TEST_PACK_TARGET??(replay?published.length:100));
  const maxConcurrent=Number(process.env.EMBER_TEST_PACK_JOBS??2);
  assert(Number.isInteger(target)&&target>0&&target<=400&&Number.isInteger(maxConcurrent)&&maxConcurrent>=1&&maxConcurrent<=10);
  const passed=()=>rows.filter(r=>r.passed);
  const count=(provider:Provider)=>[...passed(),...active].filter(r=>r.provider===provider).length;
  const stop=()=>{interrupted=true;};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  const phase=async(row:Row,stage:string)=>{row.stage=stage;await save();};
  async function run(row:Row) {
    const started=Date.now();let id='';let installing=true;
    try {
      console.log('install',row.provider,row.title,row.port);
      assert(await portAvailable(row.port),'Port in use');
      const server=await app.invoke('server.create',{name:('Pack test '+row.title).slice(0,79).trim(),kind:row.loader,minecraftVersion:row.minecraftVersion,provider:row.provider,projectId:row.projectId,versionId:row.versionId,port:row.port,minMemory:512,maxMemory:row.loader==='fabric'?4096:5632});
      id=row.id=server.id;
      assert.equal(server.directory,path.join(root,'servers',id));
      for(;;){
        await sleep(250);
        const s=store.server(id);if(s.status==='failed')throw Error(s.error||'Installation failed');
        if(s.status==='awaiting-eula')break;
        if(Date.now()-started>1200000||interrupted)throw Error('Installation timed out or interrupted');
      }
      installCount--;installing=false;
      const s=store.server(id);
      assert(!s.eulaAccepted&&!s.runtimeVerified&&s.launch&&s.kind!=='velocity');
      assert.equal(s.provider,row.provider);assert.equal(s.projectId,row.projectId);assert.equal(s.versionId,row.versionId);
      const properties=await readProperties(s.directory);
      assert.equal(properties['server-ip'],'127.0.0.1');assert.equal(properties['online-mode'],'true');assert.equal(+properties['server-port'],row.port);
      row.installedMs=Date.now()-started;row.mods=store.mods(id).filter(m=>m.enabled&&m.metadata?.environment!=='client').length;
      row.java=s.javaVersion;row.minecraftVersion=s.minecraftVersion;row.loader=s.kind;row.loaderVersion=s.loaderVersion;
      assert(row.mods>0,'No enabled server mods in the selected release');
      await phase(row,'starting');
      await app.invoke('server.update',{id,jvmArgs:['-XX:ActiveProcessorCount=3'],properties:{'simulation-distance':'4','view-distance':'4','level-name':'world','enable-status':'true','enable-query':'false','enable-rcon':'false','server-ip':'127.0.0.1'}});
      await consent();await app.invoke('server.action',{id,action:'accept-eula'});
      const launch=Date.now();await app.invoke('server.action',{id,action:'start'});
      while(!interrupted&&Date.now()-launch<480000){
        const current=store.server(id);
        if(['crashed','stopped','failed'].includes(current.status))throw Error(current.error??'Stopped before becoming ready.');
        if(current.status==='running'&&current.runtimeVerified)break;
        await sleep(400);
      }
      assert(!interrupted&&store.server(id).status==='running'&&store.server(id).runtimeVerified,'Server did not become ready');
      row.marker=app.runtime.logs(id).some(l=>startupIndicator(l.text,s.kind));assert(row.marker);
      await phase(row,'status');
      let status;
      for(let i=0;i<8;i++){
        status=await queryStatus(row.port,'127.0.0.1',10000);
        if(Number.isInteger(status.version?.protocol)&&Number.isInteger(status.players?.online))break;
        await sleep(1200);
      }
      assert(status?.version&&status.players&&Number.isInteger(status.version.protocol)&&Number.isInteger(status.players.online),
        'Incomplete status fields. Protocol '+String(status?.version?.protocol)+', player count '+String(status?.players?.online));
      row.protocol=status.version.protocol;row.advertised=status.version.name;row.startupMs=Date.now()-launch;row.verified=true;
      await phase(row,'commands');
      const previousLogs=new Set(app.runtime.logs(id));
      await app.invoke('server.command',{id,command:'list'});
      for(let i=0;i<100;i++){
        if(app.runtime.logs(id).some(l=>!previousLogs.has(l)&&/There are \d+ (?:of a max of |out of |\/)|There are \d+.*players online|players online:/i.test(l.text))){row.list=true;break}
        await sleep(100);
      }
      assert(row.list,'No list command response');
      await phase(row,'stopping');
      try {await app.invoke('server.action',{id,action:'stop'});}
      catch(error) {
        if(!/did not stop within/i.test(safeError(error))) throw error;
        for(let i=0;i<60&&app.runtime.isRunning(id);i++)await sleep(1500);
        if(app.runtime.isRunning(id))throw error;
      }
      row.cleanStop=!app.runtime.isRunning(id)&&app.runtime.logs(id).some(l=>/Server process exited with code 0\./.test(l.text))&&store.server(id).status==='stopped';
      row.released=await portAvailable(row.port);row.savedWorld=(await fs.stat(await safePath(s.directory,'world/level.dat'))).size>0;
      assert(row.cleanStop&&row.released&&row.savedWorld);
      row.stage='passed';row.passed=true;
    }catch(error){row.error=safeError(error)}
    finally{
      if(installing)installCount--;
      if(id&&app.runtime.isRunning(id)&&row.stage!=='stopping')await app.invoke('server.action',{id,action:'stop'}).catch(()=>{});
      row.finishedAt=new Date().toISOString();row.elapsedMs=Date.now()-started;
      active.delete(row);
      if(!row.passed)titles.delete(normalize(row.title));
      if(id&&!app.runtime.isRunning(id)&&store.server(id).status!=='installing')store.remove('mods',id);
      await save(); console.log('result',passed().length,row.title,row.stage,row.error?.slice(0,140)??'',row.elapsedMs);
    }
  }
  let noNew=0;
  try{
    while(!interrupted&&passed().length<target){
      if(await fs.stat(path.join(base,prefix+'pause')).catch(()=>null))break;
      if(installCount>=3||active.size>=maxConcurrent||passed().length+active.size>=target||os.freemem()<9*1024**3){await sleep(650);continue}
      const lists=replay?[published]:await Promise.all((batch?[prefix+'choices']:['cf-ranked','cf','mr','extra']).map(readList));
      const choices=lists.flat().filter(c=>['modrinth','curseforge'].includes(c.provider)&&/^[\w-]+$/.test(c.projectId)&&/^[\w-]+$/.test(c.versionId)&&!seen.has(providerId(c))&&!titles.has(normalize(c.title))&&(c.provider==='modrinth'||key)&&['fabric','forge','neoforge','quilt'].includes(c.loader));
      const config=await fs.readFile(path.join(base,prefix+'tuning.json'),'utf8').then(s=>JSON.parse(s)).catch(()=>({}));
      const cfMax=config.cfMax??target;
      const mrMax=config.mrMax??target;
      const priority=turn++%2===0?'modrinth':'curseforge';
      const available=choices.filter(c=>count(c.provider)<(c.provider==='curseforge'?cfMax:mrMax));
      const next=available.find(c=>c.provider===priority)??available[0];
      if(!next){if(!active.size&&++noNew>=6)break;await sleep(1500);continue;}
      noNew=0;
      const {provider,projectId,versionId,title,release,loader,minecraftVersion}=next;
      const row:Row={provider,projectId,versionId,title,release,loader,minecraftVersion,
        port:portBase+rows.length,passed:false,stage:'installing',startedAt:new Date().toISOString()};
      if((await fs.statfs(base)).bavail*(await fs.statfs(base)).bsize<35*1024**3)throw Error('Keeping 35 GiB free for the host');
      seen.add(providerId(row));titles.add(normalize(row.title));rows.push(row);active.add(row);installCount++;
      await save();
      const task=run(row).finally(()=>{tasks.delete(task)});tasks.add(task);
      await sleep(200);
    }
  }finally{await Promise.allSettled(tasks);await app.shutdown();await save();}
  console.log(JSON.stringify({attempts:rows.length,passed:passed().length,modrinth:count('modrinth'),curseforge:count('curseforge')}));
  if(passed().length<target)process.exitCode=1;
}
void main().catch(e=>{console.error(safeError(e));process.exitCode=1});
