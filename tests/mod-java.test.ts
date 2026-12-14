import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {promises as fs, createWriteStream} from 'node:fs';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import yazl from 'yazl';
import type {ModRecord, ModMetadata, ServerRecord} from '../src/shared/types';
import type {CatalogService, DownloadService} from '../src/main/contracts';
import {selectJavaForMods} from '../src/main/compatibility/java';
import {ModTransactions, recoverTransactions} from '../src/main/compatibility/transactions';
import {scanMods} from '../src/main/compatibility/metadata';
import {BackupManager} from '../src/main/runtime/backups';

let root:string;
beforeEach(async()=>{await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/mod-java-'));});
afterEach(async()=>{await fs.rm(root,{recursive:true,force:true});});
const base:ServerRecord={id:'java-test',name:'Java test',directory:'',kind:'fabric',minecraftVersion:'1.21.1',loaderVersion:'0.19.3',javaVersion:21,port:25565,minMemory:256,maxMemory:1024,status:'stopped',eulaAccepted:false,runtimeVerified:false,createdAt:'',jvmArgs:[],launch:{javaPath:'original-java',args:['-jar','server.jar'],cwd:''}};
const metadata=(id:string,depends:ModMetadata['depends']={},extra:Partial<ModMetadata>={}):ModMetadata=>({id,name:id,version:'1.0.0',loader:'fabric',environment:'both',depends,breaks:{},provides:[],file:`${id}.jar`,...extra});
const record=(meta:ModMetadata,enabled=true):ModRecord=>({id:meta.id,name:meta.name,version:meta.version,file:meta.file,enabled,metadata:meta});
async function jar(file:string,id:string,java='*') {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const archive=new yazl.ZipFile();archive.addBuffer(Buffer.from(JSON.stringify({schemaVersion:1,id,version:'1.0.0',environment:'*',depends:{java}})),'fabric.mod.json');
  const done=pipeline(archive.outputStream,createWriteStream(file));archive.end();await done;
}
describe('mod-aware Java selection',()=>{
  it.each(['0.16.9','0.16.10','0.16.13'])('prevents an optional Java 25 library from breaking Fabric Loader %s',loaderVersion=>{
    const mods=[record(metadata('c2me',{}, {nested:[metadata('native_math',{java:'>=25'})]}))];
    expect(selectJavaForMods(mods,{...base,loaderVersion})).toBe(21);
    expect(selectJavaForMods(mods,{...base,loaderVersion,javaVersion:25})).toBe(21);
    expect(()=>selectJavaForMods([record(metadata('required',{java:'>=25'}))],{...base,loaderVersion})).toThrow('Fabric Loader 0.16.14');
  });
  it('allows Java 25 from the first Fabric Loader release using ASM 9.8',()=>{
    expect(selectJavaForMods([record(metadata('modern',{java:'>=25'}))],{...base,loaderVersion:'0.16.14'})).toBe(25);
  });
  it('selects Java25 for a real-style nested C2ME requirement on Minecraft1.21.1',()=>{
    const mods=[record(metadata('c2me',{}, {nested:[metadata('native_math',{java:'>=25'})]}))];
    expect(selectJavaForMods(mods,base)).toBe(25);
  });
  it('retains a compatible selected runtime instead of downgrading it',()=>expect(selectJavaForMods([record(metadata('modern',{java:'>=21'}))],{...base,javaVersion:25})).toBe(25));
  it('uses only selected active nested libraries and skips client-only code',()=>{
    const old=metadata('library',{java:'>=25'},{version:'1.0.0'});
    const newer=metadata('library',{java:'>=21'},{version:'2.0.0'});
    const client=metadata('client',{java:'>=25'},{environment:'client'});
    expect(selectJavaForMods([record(metadata('parent',{}, {nested:[old,newer,client]})),record(metadata('disabled',{java:'>=25'}),false)],base)).toBe(21);
  });
  it('does not select a runtime below the Minecraft requirement',()=>expect(()=>selectJavaForMods([record(metadata('old',{java:'<21'}))],base)).toThrow('No supported managed Java'));
  it('rejects mutually incompatible Java constraints',()=>expect(()=>selectJavaForMods([record(metadata('new',{java:'>=25'})),record(metadata('old',{java:'<25'}))],base)).toThrow('No supported managed Java'));
  it('keeps legacy Forge on Java8 instead of introducing an unsupported modern runtime',()=>expect(()=>selectJavaForMods([record(metadata('new',{java:'>=17'}))],{...base,kind:'forge',minecraftVersion:'1.12.2',javaVersion:8})).toThrow('No supported managed Java'));
  it('leaves uncertain Java constraints for an explicit metadata warning',()=>expect(selectJavaForMods([record(metadata('unknown',{java:'vendor-special-version'}))],base)).toBe(21));
});
describe('transactional Java changes',()=>{
  it('validates with the proposed Java and persists it only with a committed mod directory',async()=>{
    const server={...base,directory:path.join(root,'server')};await jar(path.join(server.directory,'mods','old.jar'),'old');
    const prior=await scanMods(server.directory,[],server.kind);let saved:ServerRecord|undefined;let validated:number|undefined;
    const tx=new ModTransactions({catalog:{} as CatalogService,downloads:{} as DownloadService,backups:new BackupManager({root}),saveBackup:()=>{},prepareServer:async(s,mods)=>({...s,javaVersion:selectJavaForMods(mods,s),launch:{...s.launch!,javaPath:'new-java'}}),validateStage:async s=>{validated=s.javaVersion;expect(saved).toBeUndefined();},saveMods:(_id,_mods,s)=>{saved=s;}});
    await tx.mutate(server,prior,stage=>jar(path.join(stage,'mods','new.jar'),'new','>=25'));
    expect(validated).toBe(25);expect(saved?.javaVersion).toBe(25);expect(saved?.launch?.javaPath).toBe('new-java');expect(server.javaVersion).toBe(21);
    expect((await scanMods(server.directory,[],server.kind)).map(m=>m.id)).toContain('new');
  });
  it('restores original Java and mod files after a late commit failure',async()=>{
    const server={...base,directory:path.join(root,'server')};await jar(path.join(server.directory,'mods','old.jar'),'old');
    const prior=await scanMods(server.directory,[],server.kind);let saved:ServerRecord|undefined;let calls=0;
    const tx=new ModTransactions({catalog:{} as CatalogService,downloads:{} as DownloadService,backups:new BackupManager({root}),saveBackup:()=>{},prepareServer:async(s,mods)=>({...s,javaVersion:selectJavaForMods(mods,s),launch:{...s.launch!,javaPath:'new-java'}}),saveMods:(_id,_mods,s)=>{saved=s;if(++calls===1)throw new Error('Injected persistence failure');}});
    await expect(tx.mutate(server,prior,stage=>jar(path.join(stage,'mods','new.jar'),'new','>=25'))).rejects.toThrow('Injected persistence failure');
    expect(saved?.javaVersion).toBe(21);expect(saved?.launch?.javaPath).toBe('original-java');
    expect((await scanMods(server.directory,[],server.kind)).map(m=>m.id)).toEqual(['old']);
  });
  it('recovers the previous Java choice together with an interrupted swap',async()=>{
    const server={...base,directory:path.join(root,'server'),javaVersion:25};
    const tx=path.join(server.directory,'.ember-transactions','interrupted');await fs.mkdir(tx,{recursive:true});
    await jar(path.join(server.directory,'mods','new.jar'),'new','>=25');
    await fs.writeFile(path.join(tx,'journal.json'),JSON.stringify({state:'swapping',hadLive:false,prior:[],priorRuntime:{javaVersion:21,launch:base.launch}}));
    let recovered:Partial<ServerRecord>|undefined;
    await recoverTransactions(server,(_mods,runtime)=>{recovered=runtime;});
    expect(recovered?.javaVersion).toBe(21);expect(recovered?.launch?.javaPath).toBe('original-java');
    await expect(fs.stat(path.join(server.directory,'mods'))).rejects.toThrow();
  });
});
