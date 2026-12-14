/** Explicit real pack installation matrix. Never accepts an EULA or starts game servers. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Catalog } from '../src/main/catalog';
import { AppService, type DesktopActions } from '../src/main/service';
import { Store } from '../src/main/store';
import type { AppEvent, Provider, ServerKind } from '../src/shared/types';

const cases: {provider:Provider; query:string; minecraftVersion:string; loader:ServerKind; category:string}[] = [
  {provider:'modrinth',query:'Cobblemon Delta',minecraftVersion:'1.21.1',loader:'fabric',category:'creature collection and adventure'},
  {provider:'modrinth',query:'Adrenaline',minecraftVersion:'1.21.1',loader:'fabric',category:'server optimization'},
  {provider:'curseforge',query:'Create Astral',minecraftVersion:'1.18.2',loader:'fabric',category:'technology and progression'},
  {provider:'curseforge',query:'Prominence II',minecraftVersion:'1.20.1',loader:'fabric',category:'adventure and RPG'},
  {provider:'curseforge',query:'FTB StoneBlock 3',minecraftVersion:'1.18.2',loader:'forge',category:'technology and questing'},
  {provider:'modrinth',query:'Better MC',minecraftVersion:'1.20.1',loader:'forge',category:'exploration'},
];
async function main() {
  const root=path.resolve('.local/live-pack-matrix'); await fs.mkdir(root,{recursive:true});
  const onlyIndex=process.argv.indexOf('--only'); const only=onlyIndex>=0?process.argv[onlyIndex+1]?.toLowerCase():undefined;
  const suffix=only?`-${only.replace(/[^a-z0-9]+/g,'-')}`:'';
  const requested=only?cases.filter(test=>test.query.toLowerCase().includes(only)):cases;
  if(!requested.length)throw new Error('No pack matrix case matches --only.');
  const command='$encrypted=(Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $secure=ConvertTo-SecureString $encrypted; $pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }';
  const credential=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:15000,env:{...process.env,EMBER_KEY_FILE:path.resolve('.local/credentials/curseforge.dpapi')}});
  let key=credential.stdout.trim(); credential.stdout='';
  const catalog=new Catalog({getCurseforgeKey:()=>key});
  const selected: {test:typeof cases[number]; projectId:string; title:string; versionId:string; release:string; serverPack:boolean}[]=[];
  const results:Record<string,unknown>[]=[];
  for (const test of requested) {
    try {
      const search=await catalog.search({provider:test.provider,type:'modpack',query:test.query,minecraftVersion:test.minecraftVersion,loader:test.loader,sort:'relevance',limit:6});
      console.log(JSON.stringify({query:test.query,candidates:search.projects.map(p=>({id:p.id,title:p.title,serverSide:p.serverSide}))}));
      let found=false;
      for (const project of search.projects.filter(p=>p.serverSide!=='unsupported')) {
        const versions=await catalog.versions(test.provider,project.id,test.minecraftVersion,test.loader);
        const version=versions.find(v=>v.releaseType==='release'&&v.serverPackFileId&&v.files.some(f=>f.url))??versions.find(v=>v.releaseType==='release'&&v.files.some(f=>f.url));
        if (!version) continue;
        selected.push({test,projectId:project.id,title:project.title,versionId:version.id,release:version.name,serverPack:!!version.serverPackFileId}); found=true;break;
      }
      if(!found)results.push({query:test.query,provider:test.provider,result:'unavailable',reason:'No compatible officially downloadable release was returned.'});
    } catch(error) {results.push({query:test.query,result:'discovery-blocked',error:(error as Error).message});}
  }
  await fs.writeFile(path.join(root,`selected${suffix}.json`),JSON.stringify({selected,results},null,2));
  console.log(JSON.stringify({selected},null,2));
  if(process.argv.includes('--discover'))return;
  const store=await Store.open(root); store.put('settings','app',{storagePath:root});
  const finished=new Set<string>(); let lastProgress=0;
  const emit=(event:AppEvent)=>{
    if(event.type==='activity'&&event.data.title==='Server installed'&&event.data.serverId)finished.add(event.data.serverId);
    if(event.type==='job'&&Date.now()-lastProgress>3000){console.log(`${event.data.name}: ${event.data.phase} ${event.data.message}`);lastProgress=Date.now();}
  };
  const desktop:DesktopActions={pickFile:async()=>null,openExternal:async()=>{},openFolder:async()=>{},exportFile:async s=>s,getKey:()=>key,setKey:k=>{key=k;}};
  // Reuse the already verified download/Java cache; database and instance storage are separate.
  const app=new AppService(path.resolve('.local/install-live'),store,emit,desktop); await app.initialize();
  try {
    for(const choice of selected) {
      const start=Date.now();let id:string|undefined;
      try {
        const server=await app.invoke('server.create',{name:`Matrix ${choice.title}`,kind:choice.test.loader,minecraftVersion:choice.test.minecraftVersion,provider:choice.test.provider,projectId:choice.projectId,versionId:choice.versionId,minMemory:512,maxMemory:4096});id=server.id;
        while(!finished.has(id)) {
          const current=store.server(id);
          if(current.status==='failed')throw new Error(current.error??'Installation failed.');
          if(Date.now()-start>15*60_000)throw new Error('Installation exceeded fifteen minutes.');
          await new Promise(r=>setTimeout(r,250));
        }
        const detail=await app.invoke('server.get',{id});
        if(detail.server.eulaAccepted||detail.server.runtimeVerified)throw new Error('Unexpected EULA acceptance or runtime verification.');
        const errors=detail.issues.filter(i=>i.severity==='error');
        await fs.writeFile(path.join(detail.server.directory,'.ember-live-server.json'),JSON.stringify(detail.server,null,2));
        results.push({title:choice.title,release:choice.release,provider:choice.test.provider,category:choice.test.category,serverId:id,kind:detail.server.kind,minecraftVersion:detail.server.minecraftVersion,java:detail.server.javaVersion,officialServerPack:choice.serverPack,result:errors.length?'metadata-blocked':'installed-awaiting-eula',mods:detail.mods.length,disabled:detail.mods.filter(m=>!m.enabled).map(m=>m.id),errors,warnings:detail.issues.filter(i=>i.severity!=='error'),runtimeVerified:false,durationMs:Date.now()-start});
      } catch(error) {
        results.push({title:choice.title,release:choice.release,provider:choice.test.provider,category:choice.test.category,serverId:id,result:'blocked',error:(error as Error).message,runtimeVerified:false,durationMs:Date.now()-start});
      }
      await fs.writeFile(path.join(root,`results${suffix}.json`),JSON.stringify(results,null,2));
      console.log(JSON.stringify(results.at(-1)));
    }
  } finally {await app.shutdown();key='';}
  await fs.writeFile(path.join(root,`history-${Date.now()}.json`),JSON.stringify(results,null,2));
}
void main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
