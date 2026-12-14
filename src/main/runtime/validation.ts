import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import TOML from '@iarna/toml';
import type { ServerRecord } from '../../shared/types';
import type { Emit } from '../contracts';
import { safePath } from '../files/safety';
import { readProperties, writeProperties } from '../properties';
import { ProcessManager } from './process';
import { trackJavaHelper } from './java';

export interface ValidationOptions { root: string; emit?: Emit; signal?: AbortSignal; }
export interface ValidationClone { directory: string; server: ServerRecord; }
const contentFolder=(server:ServerRecord)=>['paper','purpur','folia','velocity'].includes(server.kind)?'plugins':'mods';
const excludedNames=new Set(['playerdata','players','advancements','stats','region','entities','poi','dim-1','dim1','logs','crash-reports','backups','world','world_nether','world_the_end']);
const excludedFiles=new Set(['level.dat','level.dat_old','session.lock','uid.dat','usercache.json','usernamecache.json','ops.json','whitelist.json','banned-players.json','banned-ips.json']);
function checkAbort(signal?:AbortSignal){if(signal?.aborted)throw new Error('Compatibility validation cancelled.');}
const hasEntry=(file:string)=>fs.lstat(file).then(()=>true,()=>false);
async function availableEphemeralPort():Promise<number>{const socket=net.createServer();await new Promise<void>((resolve,reject)=>{socket.once('error',reject);socket.listen(0,'127.0.0.1',resolve);});const port=(socket.address() as net.AddressInfo).port;await new Promise<void>((resolve,reject)=>socket.close(error=>error?reject(error):resolve()));return port;}

/** Creates a disposable installation without copying world regions or player records. No process starts here. */
export async function prepareValidationClone(server:ServerRecord,stageRoot:string,options:ValidationOptions):Promise<ValidationClone>{
  checkAbort(options.signal);
  if((server.kind!=='velocity'&&!server.eulaAccepted)||!server.runtimeVerified)throw new Error('Isolated runtime validation requires a previously verified server and Minecraft EULA acceptance for game servers.');
  if(!server.launch)throw new Error('Cannot validate a server without an installed launch command.');
  if(['running','starting','stopping','installing'].includes(server.status))throw new Error('Stop the server before validating proposed changes.');
  await safePath(server.directory,'');await safePath(stageRoot,'');
  const folder=contentFolder(server);const properties=await readProperties(server.directory);const configuredWorld=properties['level-name']||'world';
  let copiedBytes=0,entries=0;
  const sourceDirectory=path.resolve(server.directory).toLowerCase();
  const safeLaunchArgs=server.launch.args.map(arg=>{
    if(arg.toLowerCase().includes(sourceDirectory)||arg.replaceAll('\\','/').toLowerCase().includes(sourceDirectory.replaceAll('\\','/')))throw new Error('This launch command contains absolute instance paths. Use a relative launch command before isolated validation.');
    return arg;
  });
  const validationRoot=await safePath(options.root,'validation');await fs.mkdir(validationRoot,{recursive:true});
  const id=`validation-${randomUUID()}`;const directory=await safePath(validationRoot,id);await fs.mkdir(directory);
  const copy=async(sourceRoot:string,destinationRoot:string,relative='',proposed=false):Promise<void>=>{
    checkAbort(options.signal);
    for(const entry of await fs.readdir(await safePath(sourceRoot,relative),{withFileTypes:true})){
      checkAbort(options.signal);if(++entries>100_000)throw new Error('Validation clone exceeds 100,000 filesystem entries.');
      const child=relative?`${relative}/${entry.name}`:entry.name;
      if(entry.isSymbolicLink()){if(proposed)throw new Error('Proposed mods or plugins contain a symbolic link.');continue;}
      const lower=entry.name.toLowerCase();
      if(!proposed&&(lower.startsWith('.ember')||excludedNames.has(lower)||excludedFiles.has(lower)||(server.kind==='velocity'&&lower==='eula.txt')||(!relative&&(lower===folder||lower===configuredWorld.toLowerCase()))))continue;
      const source=await safePath(sourceRoot,child);
      const target=await safePath(destinationRoot,child);
      if(entry.isDirectory()){
        if(!proposed&&(await hasEntry(path.join(source,'level.dat'))||await hasEntry(path.join(source,'level.dat_old'))))continue;
        await fs.mkdir(target,{recursive:true});await copy(sourceRoot,destinationRoot,child,proposed);
      }else if(entry.isFile()){
        const size=(await fs.stat(source)).size;copiedBytes+=size;if(copiedBytes>16*1024**3)throw new Error('Validation clone exceeds the 16 GiB safety limit.');
        await fs.copyFile(source,target,constants.COPYFILE_EXCL);
      }
    }
  };
  try{
    await copy(server.directory,directory);
    const staged=await safePath(stageRoot,folder);await fs.mkdir(path.join(directory,folder));await copy(staged,path.join(directory,folder),'',true);
    checkAbort(options.signal);
    // Prevent trusted-but-instance-specific JVM flags such as -Duser.dir from targeting the original world.
    const port=await availableEphemeralPort();
    await writeProperties(directory,{'server-ip':'127.0.0.1','server-port':String(port),'level-name':'ember-validation-world','online-mode':'true','enable-rcon':'false','enable-query':'false','enable-status':'true','view-distance':'2','simulation-distance':'2','spawn-chunk-radius':'0','motd':'Ember isolated compatibility validation'});
    if(server.kind!=='velocity')await fs.writeFile(await safePath(directory,'eula.txt'),'# Validation copy of a server whose user already accepted the Minecraft EULA.\neula=true\n');
    if(server.kind==='velocity'){
      const config=await safePath(directory,'velocity.toml');let parsed:Record<string,any>={};try{parsed=TOML.parse(await fs.readFile(config,'utf8')) as any;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      parsed.bind=`127.0.0.1:${port}`;parsed.query={...(parsed.query||{}),enabled:false};await fs.writeFile(config,TOML.stringify(parsed as any),'utf8');
    }
    for(const arg of safeLaunchArgs.filter(arg=>arg.startsWith('@'))){const argsFile=await safePath(directory,arg.slice(1));const text=await fs.readFile(argsFile,'utf8');if(text.toLowerCase().includes(sourceDirectory)||text.replaceAll('\\','/').toLowerCase().includes(sourceDirectory.replaceAll('\\','/')))throw new Error('A launch argument file references the original server. Isolated validation cannot safely use it.');}
    checkAbort(options.signal);
    return{directory,server:{...server,id,name:`${server.name} validation`,directory,port,status:'stopped',eulaAccepted:server.eulaAccepted,runtimeVerified:false,jvmArgs:[],launch:{...server.launch,cwd:directory,args:safeLaunchArgs}}};
  }catch(error){await fs.rm(directory,{recursive:true,force:true}).catch(()=>{});throw error;}
}

/** Runtime-check a proposed change after a verified baseline; game servers also require prior EULA acceptance. */
export async function validateStagedContent(server:ServerRecord,stageRoot:string,options:ValidationOptions):Promise<void>{
  checkAbort(options.signal);
  if((server.kind!=='velocity'&&!server.eulaAccepted)||!server.runtimeVerified)return;
  const clone=await prepareValidationClone(server,stageRoot,options);
  let succeeded=false;let expectedStop=false;let processFailure:Error|undefined;let timer:ReturnType<typeof setTimeout>|undefined;let abortHandler:(()=>void)|undefined;
  let resolveReady!:()=>void;let rejectReady!:(error:Error)=>void;
  const ready=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});ready.catch(()=>{});
  const runtime=new ProcessManager({
    emit:event=>{if(event.type==='log')options.emit?.({type:'log',data:{...event.data,serverId:server.id,text:`[Validation] ${event.data.text}`}});},
    onVerified:()=>{succeeded=true;resolveReady();},
    onStatus:(_id,status,error)=>{if(status==='crashed'||(!expectedStop&&status==='stopped')){processFailure=new Error(error||'The validation server exited before a verified, controlled shutdown.');rejectReady(processFailure);}},
    spawnProcess:((command:string,args:string[],spawnOptions:object)=>{checkAbort(options.signal);const child=spawn(command,args,spawnOptions) as ChildProcessWithoutNullStreams;trackJavaHelper(child);return child;}) as typeof spawn,
  });
  let failure:unknown;
  try{
    abortHandler=()=>{rejectReady(new Error('Compatibility validation cancelled.'));void runtime.shutdown().catch(()=>{});};options.signal?.addEventListener('abort',abortHandler,{once:true});checkAbort(options.signal);
    timer=setTimeout(()=>rejectReady(new Error('Isolated compatibility validation did not reach Minecraft readiness within 180 seconds. The proposed changes were not committed.')),180_000);
    await runtime.start(clone.server);await ready;checkAbort(options.signal);if(processFailure)throw processFailure;expectedStop=true;await runtime.stop(clone.server.id);if(processFailure)throw processFailure;
  }catch(error){failure=error;}
  finally{
    if(timer)clearTimeout(timer);if(abortHandler)options.signal?.removeEventListener('abort',abortHandler);
    if(runtime.isRunning(clone.server.id)){try{await runtime.stop(clone.server.id);}catch{try{await runtime.stop(clone.server.id,true);}catch(error){failure=failure||error;}}}
    if(failure){
      try{const logDirectory=await safePath(server.directory,'.ember/logs');await fs.mkdir(logDirectory,{recursive:true});const log=await safePath(server.directory,`.ember/logs/${clone.server.id}.log`);const content=[`Isolated compatibility validation: ${(failure as Error)?.message||String(failure)}`,...runtime.logs(clone.server.id).map(line=>`${line.time} ${line.text}`)].join('\n');await fs.writeFile(log,content,{encoding:'utf8',flag:'wx'});}catch{/* The original failure remains actionable even if log persistence fails. */}
    }
    if(!runtime.isRunning(clone.server.id))await fs.rm(clone.directory,{recursive:true,force:true}).catch(error=>{failure=failure||error;});
    else failure=failure||new Error('Validation process could not be stopped. Its disposable directory was retained.');
  }
  if(failure)throw new Error(`Proposed changes failed isolated validation: ${(failure as Error)?.message||String(failure)}`);
}
