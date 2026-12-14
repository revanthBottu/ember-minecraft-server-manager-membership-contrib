import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import type {ModRecord,ServerRecord} from '../src/shared/types';
import {checkInstalledCompatibility,fabricLoaderLibraries} from '../src/main/compatibility/loader-libraries';
import {inspectJar,scanMods} from '../src/main/compatibility/metadata';
import {checkCompatibility} from '../src/main/compatibility/check';
import {selectJavaForMods} from '../src/main/compatibility/java';

let root:string,server:ServerRecord;
const loaderPath='libraries/net/fabricmc/fabric-loader/0.19.3/fabric-loader-0.19.3.jar';
const childPath='META-INF/jars/mixinextras-fabric-0.5.4.jar';
beforeEach(async()=>{
  await fs.mkdir('.local/tests',{recursive:true});
  root=await fs.mkdtemp(path.resolve('.local/tests/loader-libraries-'));
  server={kind:'fabric',name:'test',id:'isolated',minecraftVersion:'1.21.1',loaderVersion:'0.19.3',directory:root,
    javaVersion:21,status:'stopped',port:25565,eulaAccepted:false,runtimeVerified:false,createdAt:'',jvmArgs:[],minMemory:512,maxMemory:2048,
    launch:{args:['-jar','fabric-server-launch.jar','nogui'],cwd:root,javaPath:'unused'}};
});
afterEach(async()=>{await fs.rm(root,{recursive:true,force:true});});
async function zip(parts:Record<string,string|Buffer>){
  const z=new yazl.ZipFile();
  for(const [name,bytes] of Object.entries(parts))z.addBuffer(Buffer.from(bytes),name);
  z.end();
  const chunks:Buffer[]=[];
  for await(const chunk of z.outputStream)chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
async function put(relative:string,data:Buffer){
  const file=path.join(root,relative);
  await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,data);
  return file;
}
async function makeFabric(options:{id?:string;version?:string;dependency?:string;classpath?:string;undeclared?:boolean;java?:string;childVersion?:string}={}){
  const child=await zip({'fabric.mod.json':JSON.stringify({id:'mixinextras',schemaVersion:1,version:options.childVersion??'0.5.4',depends:{java:options.java??'>=17'}})});
  await put(loaderPath,await zip({'fabric.mod.json':JSON.stringify({id:options.id??'fabricloader',version:options.version??'0.19.3',jars:options.undeclared?[]:[{file:childPath}]}),[childPath]:child}));
  const classpath=options.classpath??loaderPath.replace('loader/0.19','loa\r\n der/0.19');
  await put('fabric-server-launch.jar',await zip({'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\r\nClass-Path: libraries/other.jar '+classpath+'\r\n\r\n'}));
  await put('mods/consumer.jar',await zip({'fabric.mod.json':JSON.stringify({id:'consumer',version:'1',schemaVersion:1,depends:{mixinextras:options.dependency??'>=0.3.0'}})}));
  return scanMods(root,[],'fabric',server.minecraftVersion);
}
const errors=async(mods:ModRecord[])=>(await checkInstalledCompatibility(mods,server)).filter(i=>i.severity==='error');
describe('Fabric loader libraries',()=>{
  it('resolves a nested library through the real launcher class path without an editable loader record',async()=>{
    const mods=await makeFabric();
    expect(mods.map(m=>m.id)).toEqual(['consumer']);
    expect(await fabricLoaderLibraries(server)).toMatchObject([{id:'mixinextras',version:'0.5.4'}]);
    expect(await errors(mods)).toEqual([]);
    expect(mods.map(m=>m.id)).toEqual(['consumer']);
    expect(checkCompatibility(mods,server)).toContainEqual(expect.objectContaining({code:'missing-dependency',dependencyId:'mixinextras'}));
  });
  it('requires a real compatible version, and checks replacement bytes at the same path',async()=>{
    const mods=await makeFabric();
    expect(await errors(mods)).toEqual([]);
    await makeFabric({childVersion:'0.2.0'});
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'dependency-version',dependencyId:'mixinextras'}));
  });
  it('does not treat loader-provided libraries as mandatory roots competing with a compatible mod',async()=>{
    const mods=await makeFabric({dependency:'>=0.6.0'});
    await put('mods/new.jar',await zip({'fabric.mod.json':JSON.stringify({id:'mixinextras',version:'0.6.0',schemaVersion:1})}));
    expect((await errors(mods)).length).toBeGreaterThan(0);
    expect(await errors(await scanMods(root,[],'fabric',server.minecraftVersion))).toEqual([]);
  });
  it('uses loader children in Java selection when the consumer needs them',async()=>{
    const mods=await makeFabric({java:'>=25'});
    expect(selectJavaForMods(mods,server,await fabricLoaderLibraries(server))).toBe(25);
  });
  it.each([{undeclared:true},{classpath:'libraries/wrong.jar'},{classpath:'other.jar\r\n\r\nName: other\r\nClass-Path: '+loaderPath}])('rejects inactive or undeclared loader children (%j)',async options=>{
    const mods=await makeFabric(options);
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'missing-dependency',dependencyId:'mixinextras'}));
  });
  it.each([loaderPath,'fabric-server-launch.jar'])('does not invent libraries when %s is absent',async relative=>{
    const mods=await makeFabric();await fs.unlink(path.join(root,relative));
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'missing-dependency',dependencyId:'mixinextras'}));
  });
  it.each([{id:'unrelated'},{version:'0.18.0'}])('does not accept unrelated loader identity (%j)',async options=>{
    const mods=await makeFabric(options);
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'loader-metadata'}));
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'missing-dependency'}));
  });
  it('rejects traversal in a loader version and refuses a redirected library directory',async()=>{
    const mods=await makeFabric();
    await expect(fabricLoaderLibraries({...server,loaderVersion:'../../0.19.3'})).rejects.toThrow('Invalid installed Fabric loader version');
    await fs.rename(path.join(root,'libraries'),path.join(root,'actual'));
    await fs.symlink(path.join(root,'actual'),path.join(root,'libraries'),'junction');
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'loader-metadata'}));
    expect(await errors(mods)).toContainEqual(expect.objectContaining({code:'missing-dependency'}));
  });
});

describe('NeoForge manifest-declared nested libraries',()=>{
  const descriptor='modLoader="javafml"\nloaderVersion="*"\n[[mods]]\nmodId="mixinsquared"\nversion="0.3.7"\n';
  const library='Manifest-Version: 1.0\r\nFMLModType: GAMELIBRARY\r\n\r\n';
  async function makeNested(manifest:string,neo=false){
    const inner=await zip({'META-INF/MANIFEST.MF':manifest,'META-INF/mods.toml':descriptor,...(neo?{'META-INF/neoforge.mods.toml':descriptor}:{})});
    const outer=await zip({'META-INF/neoforge.mods.toml':descriptor.replace('mixinsquared','outer'),'META-INF/jarjar/metadata.json':JSON.stringify({jars:[{path:'META-INF/jarjar/lib.jar'}]}),'META-INF/jarjar/lib.jar':inner});
    return {outer:await put('outer.jar',outer),inner:await put('lib.jar',inner)};
  }
  it('ignores a dormant nested Forge descriptor only for a manifest-declared NeoForge game library',async()=>{
    const {outer,inner}=await makeNested(library);
    expect((await inspectJar(outer,'neoforge','1.21.1'))[0].nested).toEqual([]);
    expect((await inspectJar(outer,'neoforge','1.20.4'))[0].nested?.[0].loader).toBe('forge');
    expect((await inspectJar(inner,'neoforge','1.21.1'))[0].loader).toBe('forge');
  });
  it('continues reading a native nested NeoForge descriptor',async()=>{
    const {outer}=await makeNested(library,true);
    expect((await inspectJar(outer,'neoforge','1.21.1'))[0].nested?.[0]).toMatchObject({id:'mixinsquared',loader:'neoforge'});
  });
  it.each(['Manifest-Version: 1.0\r\n','Manifest-Version: 1.0\r\n\r\nName: ignored\r\nFMLModType: GAMELIBRARY\r\n','FMLModType: MOD\r\n'])('retains unmatched Forge metadata with manifest %j',async manifest=>{
    const {outer}=await makeNested(manifest);
    expect((await inspectJar(outer,'neoforge','1.21.1'))[0].nested?.[0].loader).toBe('forge');
  });
});
