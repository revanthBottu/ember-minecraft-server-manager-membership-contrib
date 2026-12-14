import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import TOML from '@iarna/toml';
import { safePath } from './files/safety';
import type { ServerRecord } from '../shared/types';

export async function readProxyProperties(server:ServerRecord):Promise<Record<string,string>> {
  const file=await safePath(server.directory,'velocity.toml');
  const config=TOML.parse(await fs.readFile(file,'utf8')) as Record<string,any>;
  const bind=String(config.bind||'');const split=bind.lastIndexOf(':');
  return {'server-ip':bind.slice(0,split)==='0.0.0.0'?'':bind.slice(0,split),'server-port':bind.slice(split+1),motd:String(config.motd||''),'max-players':String(config['show-max-players']??20),'online-mode':String(config['online-mode']!==false)};
}
export async function writeProxyProperties(server:ServerRecord,changes:Record<string,string>) {
  const file=await safePath(server.directory,'velocity.toml');let config:Record<string,any>={};
  try{config=TOML.parse(await fs.readFile(file,'utf8')) as Record<string,any>;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(changes['server-port']!==undefined||changes['server-ip']!==undefined){const old=String(config.bind||`127.0.0.1:${server.port}`);const split=old.lastIndexOf(':');config.bind=`${changes['server-ip']===undefined?old.slice(0,split):changes['server-ip']||'0.0.0.0'}:${changes['server-port']||old.slice(split+1)}`;}
  if(changes.motd!==undefined)config.motd=changes.motd;
  if(changes['max-players']!==undefined)config['show-max-players']=+changes['max-players'];
  if(changes['online-mode']!==undefined)config['online-mode']=changes['online-mode']==='true';
  if(changes['enable-query']==='false')config.query={...(config.query||{}),enabled:false};
  const temporary=await safePath(server.directory,`velocity-${randomUUID()}.tmp`);
  try{await fs.writeFile(temporary,TOML.stringify(config as any),{flag:'wx'});await fs.rename(temporary,file);}finally{await fs.rm(temporary,{force:true});}
}
