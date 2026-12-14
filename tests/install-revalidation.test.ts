import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { Store } from '../src/main/store';
import { AppService, type DesktopActions } from '../src/main/service';
import type { InstallJob, ServerRecord } from '../src/shared/types';

let root:string,store:Store,service:AppService;
const desktop:DesktopActions={pickFile:async()=>null,openExternal:async()=>{},openFolder:async()=>{},exportFile:async source=>source,getKey:()=>undefined,setKey:()=>{}};
beforeEach(async()=>{
  await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/revalidate-'));
  store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  store.put('settings','app',{googleDriveMode:'api',googleDriveBackupEnabled:false});
  service=new AppService(root,store,()=>{},desktop);await service.initialize();
});
afterEach(async()=>{await service.shutdown();vi.restoreAllMocks();await fs.rm(root,{recursive:true,force:true});});
async function jar(file:string,entries:Record<string,string>){const zip=new yazl.ZipFile();for(const [name,value]of Object.entries(entries))zip.addBuffer(Buffer.from(value),name);zip.end();await pipeline(zip.outputStream,createWriteStream(file));}
async function fixture(accepted=false){
  const directory=path.join(root,'servers','existing');await fs.mkdir(path.join(directory,'mods'),{recursive:true});await fs.mkdir(path.join(directory,'world'));
  await jar(path.join(directory,'server.jar'),{'manifest.txt':'fixture only; never executed'});
  await jar(path.join(directory,'mods','mod.jar'),{'fabric.mod.json':JSON.stringify({schemaVersion:1,id:'fixture',version:'1',depends:{minecraft:'1.21.1'}})});
  await fs.writeFile(path.join(directory,'server.properties'),'# customized\nserver-port=25581\nserver-ip=127.0.0.1\nmotd=keep me\n');
  await fs.writeFile(path.join(directory,'eula.txt'),`# preserve exactly\neula=${accepted}\n`);
  await fs.writeFile(path.join(directory,'world','level.dat'),'original world canary');
  await fs.writeFile(path.join(directory,'.ember-mods.json'),'[]');
  const server:ServerRecord={id:'existing',name:'Existing pack',kind:'fabric',minecraftVersion:'1.21.1',loaderVersion:'0.16.14',javaVersion:21,directory,status:'failed',error:'Old inspection error',port:25581,minMemory:256,maxMemory:1024,eulaAccepted:accepted,runtimeVerified:false,jvmArgs:[],createdAt:new Date().toISOString(),launch:{javaPath:process.execPath,args:['-jar','server.jar','nogui'],cwd:directory}};
  await fs.writeFile(path.join(directory,'.ember-install.json'),JSON.stringify({version:1,kind:server.kind,minecraftVersion:server.minecraftVersion,loaderVersion:server.loaderVersion}));
  store.put('server',server.id,server);
  store.put('job','job',{id:'job',serverId:server.id,name:server.name,phase:'failed',progress:92,message:'Installation needs attention',error:server.error,warnings:[],startedAt:server.createdAt,updatedAt:server.createdAt} satisfies InstallJob);
  return server;
}
async function contents(directory:string){const result:Record<string,string>={};async function walk(folder:string){for(const entry of await fs.readdir(folder,{withFileTypes:true})){const file=path.join(folder,entry.name);if(entry.isDirectory())await walk(file);else result[path.relative(directory,file)]=(await fs.readFile(file)).toString('base64');}}await walk(directory);return result;}
describe('retrying committed installation checks',()=>{
  it.each([false,true])('rechecks the same instance and preserves files and EULA=%s without executing or reinstalling',async accepted=>{
    const server=await fixture(accepted),before=await contents(server.directory);
    const install=vi.spyOn(service.installer,'install'),start=vi.spyOn(service.runtime,'start');
    const recovered=await service.invoke('server.action',{id:server.id,action:'retry'});
    expect(recovered).toMatchObject({id:server.id,name:server.name,directory:server.directory,port:server.port,status:accepted?'stopped':'awaiting-eula',eulaAccepted:accepted,runtimeVerified:false});
    expect(recovered.error).toBeUndefined();expect(store.servers()).toHaveLength(1);expect(store.mods(server.id)[0].id).toBe('fixture');
    expect(store.jobs()[0].error).toBeUndefined();expect(install).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();
    expect(await contents(server.directory)).toEqual(before);
  });
  it('keeps genuine missing requirements blocked with the current diagnostic and unchanged files',async()=>{
    const server=await fixture();await jar(path.join(server.directory,'mods','mod.jar'),{'fabric.mod.json':JSON.stringify({schemaVersion:1,id:'fixture',version:'1',depends:{missing_library:'>=1'}})});
    const before=await contents(server.directory);
    await expect(service.invoke('server.action',{id:server.id,action:'retry'})).rejects.toThrow(/missing_library/);
    expect(store.server(server.id)).toMatchObject({status:'failed',runtimeVerified:false,eulaAccepted:false});expect(store.server(server.id).error).toContain('missing_library');
    expect(store.servers()).toHaveLength(1);expect(await contents(server.directory)).toEqual(before);
  });
  it('refuses mismatched provenance instead of clearing the failed installation',async()=>{
    const server=await fixture();await fs.writeFile(path.join(server.directory,'.ember-install.json'),JSON.stringify({version:1,kind:'forge',minecraftVersion:'1.12.2'}));
    await expect(service.invoke('server.action',{id:server.id,action:'retry'})).rejects.toThrow(/provenance does not match/);
    expect(store.server(server.id).error).toBe('Old inspection error');expect(store.mods(server.id)).toEqual([]);
  });
  it('does not bless a missing or replaced launch JAR',async()=>{
    const server=await fixture();await fs.writeFile(path.join(server.directory,'server.jar'),'not a ZIP file but deliberately longer than the minimum');
    await expect(service.invoke('server.action',{id:server.id,action:'retry'})).rejects.toThrow(/not a ZIP archive/);
    expect(store.server(server.id).status).toBe('failed');
  });
  it('keeps the existing safe new-instance fallback for incomplete installations',async()=>{
    const server=await fixture();await fs.unlink(path.join(server.directory,'.ember-install.json'));
    store.put('request',server.id,{name:server.name,kind:server.kind,minecraftVersion:server.minecraftVersion});
    const install=vi.spyOn(service.installer,'install').mockRejectedValue(new Error('Fixture deliberately stops before download'));
    const replacement=await service.invoke('server.action',{id:server.id,action:'retry'});
    expect(replacement.id).not.toBe(server.id);expect(replacement.directory).not.toBe(server.directory);expect(replacement.port).not.toBe(server.port);
    expect(replacement.name).toBe(`${server.name} (retry)`);expect(install).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(server.directory,'world','level.dat'),'utf8')).toBe('original world canary');
  });
});
