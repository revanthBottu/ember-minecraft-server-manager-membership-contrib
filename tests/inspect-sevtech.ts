/** Read-only inspection of explicitly selected SevTech installations. Never opens the profile with Store.open(). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import initSqlJs from 'sql.js';
import { inspectJar } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import { safePath } from '../src/main/files/safety';
import type { InstallRequest, ModRecord, ServerRecord } from '../src/shared/types';

const args=process.argv.slice(2);
if(args.length!==2||args[0]!=='--profile'||!args[1]||args[1].startsWith('--')){
  console.error('Usage: node --import tsx tests/inspect-sevtech.ts --profile <Ember-profile-directory>');process.exit(2);
}
const profile=path.resolve(args[1]);
const output=path.resolve('.local/sevtech-investigation');
const SQL=await initSqlJs({locateFile:()=>path.resolve('node_modules/sql.js/dist/sql-wasm.wasm')});
const database=new SQL.Database(await fs.readFile(path.join(profile,'state.sqlite')));
const rows=database.exec("SELECT kind,id,value FROM records WHERE kind IN ('server','request','job')")[0]?.values??[];
const servers=rows.filter(row=>row[0]==='server').map(row=>JSON.parse(String(row[2])) as ServerRecord).filter(server=>/sevtech/i.test(server.name));
const requests=Object.fromEntries(rows.filter(row=>row[0]==='request'&&servers.some(server=>server.id===row[1])).map(row=>[String(row[1]),JSON.parse(String(row[2])) as InstallRequest]));
database.close();
if(!servers.length)throw new Error('The explicitly selected profile contains no SevTech installations.');
await fs.mkdir(output,{recursive:true});
await fs.writeFile(path.join(output,'source-records.json'),JSON.stringify({profile,servers,requests},null,2));
async function fingerprint(directory:string){
  const files:Record<string,{bytes:number;sha256:string}>={};
  async function walk(relative=''){for(const entry of await fs.readdir(path.join(directory,relative),{withFileTypes:true})){if(entry.isSymbolicLink())throw new Error('Unexpected symbolic link in read-only source inventory');const child=path.join(relative,entry.name);if(entry.isDirectory())await walk(child);else if(entry.isFile()){const data=await fs.readFile(path.join(directory,child));files[child.split(path.sep).join('/')]= {bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')};}}}
  await walk();return files;
}
const evidence=[];
for(const server of servers){
  const before=await fingerprint(server.directory),mods:ModRecord[]=[],metadataErrors:{file:string;error:string}[]=[];
  const jars=(await fs.readdir(path.join(server.directory,'mods'))).filter(file=>/\.jar(?:\.disabled)?$/i.test(file)).sort();
  for(const file of jars){try{for(const metadata of await inspectJar(path.join(server.directory,'mods',file),server.kind,server.minecraftVersion))mods.push({id:metadata.id,name:metadata.name,version:metadata.version,file,enabled:!file.endsWith('.disabled'),metadata,environment:metadata.environment});}catch(error){metadataErrors.push({file,error:(error as Error).message});}}
  const issues=checkCompatibility(mods,server);
  const worldFiles=Object.keys(before).filter(name=>/(^|\/)(?:level\.dat(?:_old)?|session\.lock|region\/|playerdata\/)/.test(name));
  const result={server,request:requests[server.id],jarCount:jars.length,modCount:mods.length,metadataErrors,partialMetadata:!!metadataErrors.length,issues,worldFiles,configFiles:Object.keys(before).filter(name=>name.startsWith('config/')).length,files:before};
  await fs.writeFile(await safePath(output,`${server.id}.json`),JSON.stringify(result,null,2));
  const after=await fingerprint(server.directory);if(JSON.stringify(after)!==JSON.stringify(before))throw new Error('A source installation changed while inspection was running; no mutation was performed by this script.');
  evidence.push({id:server.id,jarCount:jars.length,modCount:mods.length,metadataErrors,issueCounts:{error:issues.filter(issue=>issue.severity==='error').length,warning:issues.filter(issue=>issue.severity==='warning').length},worldFiles:worldFiles.length,configFiles:result.configFiles,sourceUnchanged:true});
}
await fs.writeFile(path.join(output,'summary.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));
