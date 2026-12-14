import { promises as fs } from 'node:fs';
import type { LogLine, ServerRecord } from '../../shared/types';
import { safePath } from '../files/safety';

const MAX_TAIL_BYTES=2*1024*1024;
const missing=(error:unknown)=>['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code||'');
interface SavedLog { file:string; modified:number; }

async function latestSavedLog(server:ServerRecord):Promise<SavedLog|undefined>{
  try{
    const directory=await safePath(server.directory,'.ember/logs');
    const candidates:SavedLog[]=[];
    for(const entry of await fs.readdir(directory,{withFileTypes:true})){
      if(!entry.isFile()||entry.isSymbolicLink()||!entry.name.toLowerCase().endsWith('.log'))continue;
      const file=await safePath(server.directory,`.ember/logs/${entry.name}`);const info=await fs.stat(file);
      if(info.size>0)candidates.push({file,modified:info.mtimeMs});
    }
    candidates.sort((a,b)=>b.modified-a.modified||b.file.localeCompare(a.file));
    if(candidates[0])return candidates[0];
  }catch(error){if(!missing(error))throw error;}
  // Existing servers may have never been launched by Ember, but still have a native Minecraft log.
  try{const file=await safePath(server.directory,'logs/latest.log');const info=await fs.stat(file);if(info.isFile()&&info.size>0)return{file,modified:info.mtimeMs};}
  catch(error){if(!missing(error))throw error;}
  return undefined;
}

/** Read at most two MiB from the newest saved log. Never follows server-directory symlinks. */
export async function readLogHistory(server:ServerRecord,limit=2000):Promise<LogLine[]>{
  const count=Number.isFinite(limit)?Math.max(0,Math.min(10_000,Math.floor(limit))):2000;if(!count)return[];
  const latest=await latestSavedLog(server);if(!latest)return[];
  const handle=await fs.open(latest.file,'r');let buffer:Buffer;let offset=0;
  try{
    const info=await handle.stat();if(!info.isFile())return[];
    offset=Math.max(0,info.size-MAX_TAIL_BYTES);buffer=Buffer.alloc(Math.min(info.size,MAX_TAIL_BYTES));let received=0;
    while(received<buffer.length){const {bytesRead}=await handle.read(buffer,received,buffer.length-received,offset+received);if(!bytesRead)break;received+=bytesRead;}
    buffer=buffer.subarray(0,received);
  }finally{await handle.close();}
  if(offset>0){
    // The first byte acts as context; only complete lines following a newline are returned.
    const lf=buffer.indexOf(10),cr=buffer.indexOf(13);const end=lf<0?cr:cr<0?lf:Math.min(lf,cr);
    if(end<0)return[];const skip=buffer[end]===13&&buffer[end+1]===10?2:1;buffer=buffer.subarray(end+skip);
  }
  const fallbackTime=new Date(latest.modified).toISOString();
  return buffer.toString('utf8').split(/\r\n|\n|\r/).filter(line=>line.trim().length>0).slice(-count).map(line=>{
    const match=line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$/);
    const dated=match&&Number.isFinite(Date.parse(match[1]));const text=dated?match![2]:line;
    const declared=text.match(/\[(?:[^\]\r\n]*\/)?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\]/i)?.[1]?.toUpperCase();
    const level:LogLine['level']=declared?(['ERROR','FATAL'].includes(declared)?'error':declared.startsWith('WARN')?'warn':'info'):/\b(ERROR|FATAL|Exception)\b|\b[A-Za-z_$][\w.$]*(?:Exception|Error)\b/i.test(text)?'error':/\bWARN(?:ING)?\b/i.test(text)?'warn':'info';
    return{serverId:server.id,time:dated?match![1]:fallbackTime,level,text};
  });
}
