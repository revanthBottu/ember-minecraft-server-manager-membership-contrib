import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { inspectJar } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import { legacyForgeClass } from './helpers/legacy-forge-class';
import { coreContainerClass, corePluginClass, mixinBridgeClasses } from './helpers/legacy-core-class';
import { ModTransactions } from '../src/main/compatibility/transactions';
import type { BackupService, CatalogService, DownloadService } from '../src/main/contracts';
import type { ModMetadata,ModRecord,ServerRecord } from '../src/shared/types';

let root:string;
beforeEach(async()=>{await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/legacy-jar-'));});
afterEach(async()=>{await fs.rm(root,{recursive:true,force:true});});
async function jar(entries:Record<string,string|Buffer>){const file=path.join(root,'mod.jar'),zip=new yazl.ZipFile();for(const [name,value]of Object.entries(entries))zip.addBuffer(Buffer.from(value),name);zip.end();await pipeline(zip.outputStream,createWriteStream(file));return file;}
const record=(metadata:ModMetadata):ModRecord=>({id:metadata.id,name:metadata.name,version:metadata.version,file:metadata.file,enabled:true,metadata});
const server={kind:'forge' as const,minecraftVersion:'1.12.2',loaderVersion:'14.23.5.2860',javaVersion:8};
describe('legacy Forge archive inspection',()=>{
  it('reads bare IDs in an Extra Alchemy dependency list while keeping the real annotation range',async()=>{
    const source='[{"modid":"extraalchemy","name":"Extra Alchemy","description":"Text with \\"dependencies\\": [fake]","dependencies":[minerva]}]';
    const file=await jar({'example/Mod.class':legacyForgeClass({modid:'extraalchemy',dependencies:'required-after:minerva@[1.0.13,)'}),'mcmod.info':source});
    const bytes=await fs.readFile(file);
    const [mod]=await inspectJar(file,'forge','1.12.2');
    expect(mod.depends).toEqual({minerva:'[1.0.13,)'});
    expect(checkCompatibility([record(mod)],server)).toContainEqual(expect.objectContaining({code:'missing-dependency',dependencyId:'minerva',severity:'error'}));
    expect(await fs.readFile(file)).toEqual(bytes);
  });
  it('preserves metadata-required and optional IDs in mixed bare and quoted lists',async()=>{
    const info='{"modList":[{"modid":"fixture","name":"A [bare] label","useDependencyInformation":true,"requiredMods": [lib_one,"other@[1,)",more-libs],"dependencies":[maybe],"dependants":[api.external]}]}';
    const [mod]=await inspectJar(await jar({'example/Mod.class':legacyForgeClass({modid:'fixture'}),'mcmod.info':info}),'forge','1.12.2');
    expect(mod).toMatchObject({name:'A [bare] label',depends:{lib_one:'*',other:'[1,)','more-libs':'*'},optionalDependencies:{maybe:'*','api.external':'*'}});
  });
  it('reads JEI Area Fixer’s bare author without changing the JAR or its required dependencies',async()=>{
    const info='[{"modid":"jei_area_fixer","name":"JEI Area Fixer","authorList": [ZZZank],"credits":"ZZZank"}]';
    const file=await jar({'example/Mod.class':legacyForgeClass({modid:'jei_area_fixer',dependencies:'required-after:jei@[4,)'}),'mcmod.info':info});
    const before=await fs.readFile(file);
    const [mod]=await inspectJar(file,'forge','1.12.2');
    expect(mod).toMatchObject({id:'jei_area_fixer',name:'JEI Area Fixer',depends:{jei:'[4,)'}});
    expect(checkCompatibility([record(mod)],server)).toContainEqual(expect.objectContaining({code:'missing-dependency',dependencyId:'jei'}));
    expect(await fs.readFile(file)).toEqual(before);
  });
  it.each(['"name":unquoted','"authors":[unknown]','"authorList":[first last]','"authorList":[name,]','"authorList":[bad:syntax]','"dependencies":[foo bar]','"dependencies":[foo,]','"dependencies":[bad:syntax]'])('rejects unrelated malformed legacy fields %s',async field=>{
    const file=await jar({'example/Mod.class':legacyForgeClass({modid:'fixture'}),'mcmod.info':'[{"modid":"fixture","requiredMods":[minerva],'+field+'}]'});
    await expect(inspectJar(file,'forge','1.12.2')).rejects.toThrow('Invalid JSON in mod.jar!/mcmod.info');
  });
  it.each(['"dependencies":[minerva]','"authorList":[ZZZank]'])('rejects unquoted lists in Fabric metadata %s',async field=>{
    const file=await jar({'fabric.mod.json':'{"id":"fixture","version":"1",'+field+'}'});
    await expect(inspectJar(file,'fabric')).rejects.toThrow('Invalid JSON in mod.jar!/fabric.mod.json');
  });
  it('uses annotated legacy mods before dormant newer TOML and ignores display-only placeholder IDs/MC versions',async()=>{
    const file=await jar({'example/Mod.class':legacyForgeClass({modid:'actual',version:'2',acceptedMinecraftVersions:'[1.12]'}),'mcmod.info':'[{"modid":"examplemod","version":"0","mcversion":"1.9.4"}]','META-INF/mods.toml':'modLoader="javafml"\nloaderVersion="[25,)"\n[[mods]]\nmodId="modern"\nversion="1"'});
    const mods=await inspectJar(file,'forge','1.12.2');
    expect(mods).toHaveLength(1);expect(mods[0]).toMatchObject({id:'actual',version:'2',legacyForge:true,depends:{minecraft:'[1.12,1.12.2]'}});expect(mods[0].languageLoader).toBeUndefined();
    expect(checkCompatibility(mods.map(record),server).filter(issue=>issue.severity==='error')).toEqual([]);
    expect((await inspectJar(file,'forge','1.13.2'))[0]).toMatchObject({id:'modern',languageLoader:{id:'javafml',range:'[25,)'}});
  });
  it('does not invent a mod from an unused mcmod.info entry',async()=>{
    const [mod]=await inspectJar(await jar({'mcmod.info':'[{"modid":"examplemod","name":"Placeholder","version":"1","requiredMods":["Forge"]}]'}),'forge','1.12.2');
    expect(mod.loader).toBe('unknown');expect(mod.id).not.toBe('examplemod');expect(mod.depends).toEqual({});
  });
  it('matches Forge class discovery without hiding real duplicate declarations',async()=>{
    const entry=legacyForgeClass({modid:'scala_mod'});
    const [mod]=await inspectJar(await jar({'example/Mod.class':entry,'example/Mod$.class':entry,'__MACOSX/example/Mod.class':entry}),'forge','1.12.2');
    expect(mod.id).toBe('scala_mod');
    const duplicate=await inspectJar(await jar({'example/Mod.class':entry,'example/Other.class':entry}),'forge','1.12.2');
    expect(checkCompatibility(duplicate.map(record),server).some(issue=>issue.code==='duplicate'&&issue.severity==='error')).toBe(true);
  });
  it('honors manifest discovery exclusions and the presence of the coremod FML marker',async()=>{
    const entry=legacyForgeClass({modid:'actual'});
    for(const manifest of ['ModSide: CLIENT','TweakClass: example.Tweaker','ModType: OTHER','FMLCorePlugin: example.Plugin']){
      const mods=await inspectJar(await jar({'example/Mod.class':entry,'META-INF/MANIFEST.MF':`Manifest-Version: 1.0\r\n${manifest}\r\n\r\n`,'mcmod.info':'[{"modid":"unused"}]'}),'forge','1.12.2');
      expect(mods.some(mod=>mod.id==='actual')).toBe(false);
    }
    const [mod]=await inspectJar(await jar({'example/Mod.class':entry,'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\r\nFMLCorePlugin: example.Plugin\r\nFMLCorePluginContainsFMLMod: false\r\n\r\n'}),'forge','1.12.2');
    expect(mod.id).toBe('actual');
  });
  it('excludes client-only legacy containers while preserving a server mod in the same JAR',async()=>{
    const mods=await inspectJar(await jar({'example/Client.class':legacyForgeClass({modid:'client',clientSideOnly:true,dependencies:'required-after:missing_client_library'}),'example/Server.class':legacyForgeClass({modid:'server',serverSideOnly:true})}),'forge','1.12.2');
    const issues=checkCompatibility(mods.map(record),server);
    expect(mods).toHaveLength(2);expect(issues.filter(issue=>issue.severity==='error')).toEqual([]);expect(issues.some(issue=>issue.code==='environment-dependency'&&issue.modId==='client')).toBe(true);
  });
  it('reads version.properties only for actual annotated IDs',async()=>{
    const [mod]=await inspectJar(await jar({'example/Mod.class':legacyForgeClass({modid:'actual'}),'version.properties':'actual.version=3.2\nexamplemod.version=9\n'}),'forge','1.12.2');
    expect(mod).toMatchObject({id:'actual',version:'3.2'});
  });
  it('resolves only the container declared by the manifest-selected plugin and retains its runtime warning',async()=>{
    const entries={'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\r\nFMLCorePlugin: example.Core\r\n Plugin\r\n\r\n','example/CorePlugin.class':corePluginClass({conditional:true,classLiteral:true}),'example/CoreContainer.class':coreContainerClass(),'example/Unreachable.class':coreContainerClass({id:'unreachable',className:'example/Unreachable'})};
    const [mod]=await inspectJar(await jar(entries),'forge','1.12.2');
    expect(mod).toMatchObject({id:'realcore',legacyCoremod:{plugin:'example.CorePlugin',container:'example.CoreContainer',conditional:true}});
    expect(checkCompatibility([record(mod)],server).some(issue=>issue.code==='legacy-coremod-runtime'&&issue.severity==='warning')).toBe(true);
    const unbound=await inspectJar(await jar({...entries,'example/CoreContainer.class':coreContainerClass({className:'example/Wrong'})}),'forge','1.12.2');
    expect(unbound.some(item=>item.id==='realcore'||item.id==='unreachable')).toBe(false);
  });
  it('requires a Mixin launch bridge and a bound plugin, while preserving the runtime-only registration warning',async()=>{
    const manifest='Manifest-Version: 1.0\r\nTweakClass: org.spongepowered.asm.launch.MixinTweaker\r\nFMLCorePlugin: example.CorePlugin\r\nFMLCorePluginContainsFMLMod: true\r\n';
    const entries={'META-INF/MANIFEST.MF':manifest+'\r\n','example/CorePlugin.class':corePluginClass(),'example/CoreContainer.class':coreContainerClass({displayFields:true}),'example/Unused.class':legacyForgeClass({modid:'unused'})};
    const bridge=mixinBridgeClasses();
    const mods=await inspectJar(await jar({...entries,...bridge}),'forge','1.12.2');
    expect(mods).toHaveLength(1);
    expect(mods[0]).toMatchObject({id:'realcore',version:'0.12.0',legacyCoremod:{conditional:true}});
    expect(checkCompatibility(mods.map(record),server)).toContainEqual(expect.objectContaining({severity:'warning',code:'legacy-coremod-runtime'}));
    for(const files of [
      entries,
      {...entries,...bridge,'META-INF/MANIFEST.MF':manifest+'ModSide: CLIENT\r\n\r\n'},
      {...entries,...bridge,'META-INF/MANIFEST.MF':manifest.replace('org.spongepowered.asm.launch.MixinTweaker','other.Tweaker')+'\r\n'},
      {...entries,...bridge,'example/CoreContainer.class':coreContainerClass({dynamicRequirements:true})},
      {...entries,...bridge,'example/CorePlugin.class':corePluginClass({noContainer:true})},
    ]) {
      expect((await inspectJar(await jar(files),'forge','1.12.2')).some(mod=>mod.id==='realcore'||mod.id==='unused')).toBe(false);
    }
  });
  it('compares the SpongeForge release component only when MixinBooter requests it',()=>{
    const versionCheck:ModMetadata={id:'mixinbooter',name:'MixinBooter',file:'loader.jar',version:'9.4',loader:'forge',environment:'unknown',depends:{},optionalDependencies:{spongeforge:'[7.4.8,)'},breaks:{},provides:[],legacyCoremod:{plugin:'zone.rong.mixinbooter.MixinBooterPlugin',container:'Container',conditional:true}};
    const errors=(version?:string)=>checkCompatibility([record(versionCheck),...version?[record({...versionCheck,id:'spongeforge',version,legacyCoremod:undefined,optionalDependencies:{}})]:[]],server).filter(i=>i.severity==='error');
    expect(errors()).toEqual([]);
    expect(errors('1.12.2-2838-7.4.8-RC1')).toEqual([]);
    expect(errors('1.12.2-2838-7.4.7')).toContainEqual(expect.objectContaining({code:'dependency-version',dependencyId:'spongeforge'}));
  });
  it('ignores unreferenced and client-excluded core containers',async()=>{
    const entries={'example/CorePlugin.class':corePluginClass(),'example/CoreContainer.class':coreContainerClass()};
    expect((await inspectJar(await jar(entries),'forge','1.12.2')).some(mod=>mod.id==='realcore')).toBe(false);
    const file=await jar({...entries,'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\r\nFMLCorePlugin: example.CorePlugin\r\nModSide: CLIENT\r\n\r\n'});
    expect((await inspectJar(file,'forge','1.12.2')).some(mod=>mod.id==='realcore')).toBe(false);
  });
  it('preserves required and optional present-version checks, including additional AND constraints',async()=>{
    const [mod]=await inspectJar(await jar({'example/Mod.class':legacyForgeClass({modid:'actual',dependencies:'required-after:core@[1,);required-after:core@(,3);after:optional@[2,)'})}),'forge','1.12.2');
    const library=(id:string,version:string)=>record({...mod,id,version,depends:{},optionalDependencies:{},legacyDependencyConstraints:[]});
    const errors=(libraries:ModRecord[])=>checkCompatibility([record(mod),...libraries],server).filter(issue=>issue.severity==='error');
    expect(errors([]).some(issue=>issue.code==='missing-dependency'&&issue.dependencyId==='core')).toBe(true);
    expect(errors([library('core','2')])).toEqual([]);
    expect(errors([library('core','4')]).some(issue=>issue.code==='dependency-version')).toBe(true);
    expect(errors([library('core','2'),library('optional','1')]).some(issue=>issue.dependencyId==='optional')).toBe(true);
    expect(errors([library('core','2'),library('optional','2')])).toEqual([]);
  });
  it('rejects an annotation-only legacy mod on a modern Forge server',async()=>{
    const [mod]=await inspectJar(await jar({'example/Mod.class':legacyForgeClass({modid:'actual'}),'mcmod.info':'[]'}),'forge','1.20.1');
    expect(checkCompatibility([record(mod)],{...server,minecraftVersion:'1.20.1',loaderVersion:'47.4.20',javaVersion:17}).some(issue=>issue.code==='legacy-forge'&&issue.severity==='error')).toBe(true);
  });
  it('invalidates cached results from changed bytes and isolates callers from cached metadata',async()=>{
    const entry=(version:string)=>({'example/Mod.class':legacyForgeClass({modid:'actual',version,dependencies:'required-after:core@[1,)'})});
    const file=await jar(entry('1')),timestamp=await fs.stat(file);
    const [first]=await inspectJar(file,'forge','1.12.2');first.depends.core='*';
    expect((await inspectJar(file,'forge','1.12.2'))[0].depends.core).toBe('[1,)');
    await jar(entry('2'));await fs.utimes(file,timestamp.atime,timestamp.mtime);
    expect((await inspectJar(file,'forge','1.12.2'))[0].version).toBe('2');
  });
  it('still blocks adding a new standalone client-only JAR before backup or mutation',async()=>{
    const file=await jar({'example/Client.class':legacyForgeClass({modid:'client',clientSideOnly:true})});
    const directory=path.join(root,'server');await fs.mkdir(path.join(directory,'mods'),{recursive:true});await fs.writeFile(path.join(directory,'world-canary'),'untouched');
    const instance:ServerRecord={...server,id:'server',name:'Server',directory,status:'stopped',port:25565,minMemory:256,maxMemory:1024,eulaAccepted:false,runtimeVerified:false,createdAt:new Date().toISOString(),jvmArgs:[]};
    const create=vi.fn(),save=vi.fn();
    const transactions=new ModTransactions({catalog:{} as CatalogService,downloads:{} as DownloadService,backups:{create} as unknown as BackupService,saveMods:save,saveBackup:vi.fn()});
    await expect(transactions.local(instance,[],file)).rejects.toThrow(/only client-side mods/);
    expect(create).not.toHaveBeenCalled();expect(save).not.toHaveBeenCalled();expect(await fs.readdir(path.join(directory,'mods'))).toEqual([]);expect(await fs.readFile(path.join(directory,'world-canary'),'utf8')).toBe('untouched');
  });
});
