// Downloads and inspects real plugins without executing third-party plugin code.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Catalog } from '../src/main/catalog';
import { DownloadManager } from '../src/main/runtime/downloads';
import { inspectJar } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
const root=path.resolve('.local/install-live');
async function main(){
  await fs.mkdir(path.join(root,'plugin-probes'),{recursive:true});
  const catalog=new Catalog({getCurseforgeKey:()=>undefined});const downloads=new DownloadManager({root,emit:()=>{}});const results=[];
  for(const projectId of ['luckperms','chunky','viaversion']){
    try{const versions=await catalog.versions('modrinth',projectId,'1.21.1','paper');const version=versions.find(v=>v.releaseType==='release')||versions[0];if(!version)throw new Error('No compatible release returned.');const file=version.files.find(f=>f.primary)||version.files[0];if(!file.url)throw new Error('No authorized URL.');const destination=path.join(root,'plugin-probes',file.name);await downloads.download({url:file.url,destination,hashes:file.hashes,size:file.size});const metadata=await inspectJar(destination,'paper');const issues=checkCompatibility(metadata.map(m=>({id:m.id,name:m.name,version:m.version,file:file.name,enabled:true,metadata:m})),{kind:'paper',minecraftVersion:'1.21.1',javaVersion:21});const result={projectId,versionId:version.id,file:file.name,metadata,issues,outcome:issues.some(i=>i.severity==='error')?'blocked':'passed',runtimeExecuted:false};results.push(result);console.log(JSON.stringify({projectId,outcome:result.outcome,ids:metadata.map(m=>m.id),issues}));}
    catch(error){const result={projectId,outcome:'failed',error:(error as Error).message,runtimeExecuted:false};results.push(result);console.log(JSON.stringify(result));}
    await fs.writeFile(path.join(root,'results-plugin-metadata.json'),JSON.stringify({recordedAt:new Date().toISOString(),results},null,2));
  }
}
void main().catch(error=>{console.error(error.message);process.exitCode=1;});
