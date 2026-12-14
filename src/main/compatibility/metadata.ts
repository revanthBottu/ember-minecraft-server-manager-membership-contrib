import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import yauzl from 'yauzl';
import TOML from '@iarna/toml';
import { parseDocument } from 'yaml';
import type { ModMetadata, ModRecord, ServerKind } from '../../shared/types';
import { safePath } from '../files/safety';
import { parseProperties } from '../properties';
import { parseLegacyForgeClass, resolveLegacyForgeMetadata, parseLegacyCorePluginClass, parseLegacyCoreContainerClass, legacyMixinBridge, type LegacyForgeAnnotation } from './forge-legacy';

const MAX_META=2*1024*1024;
const inspectionCache=new Map<string,{value:ModMetadata[];bytes:number}>();
let inspectionCacheBytes=0;
async function entries(data: Buffer, names: (name: string)=>boolean): Promise<Map<string,Buffer>> {
  return new Promise((resolve,reject)=>{
    yauzl.fromBuffer(data,{lazyEntries:true,validateEntrySizes:true},(error,zip)=>{
      if(error||!zip) return reject(error||new Error('Invalid JAR archive.'));
      const out=new Map<string,Buffer>(); let total=0;
      zip.on('error',reject); zip.on('end',()=>resolve(out));
      zip.on('entry',(entry:yauzl.Entry)=>{
        if(!names(entry.fileName)) return zip.readEntry();
        const limit=entry.fileName.endsWith('.jar')?64*1024*1024:entry.fileName.endsWith('.class')?4*1024*1024:MAX_META;
        if(entry.uncompressedSize>limit || total+entry.uncompressedSize>128*1024*1024) { zip.close(); reject(new Error('Mod metadata exceeds inspection limits.')); return; }
        zip.openReadStream(entry,(err,stream)=>{
          if(err||!stream) { zip.close(); reject(err||new Error('Cannot read metadata.')); return; }
          const chunks:Buffer[]=[]; let size=0;
          stream.on('data',(chunk:Buffer)=>{size+=chunk.length; if(size>limit){stream.destroy(new Error('Metadata size exceeded.'));}else chunks.push(chunk);});
          stream.on('error',reject); stream.on('end',()=>{total+=size;out.set(entry.fileName,Buffer.concat(chunks));zip.readEntry();});
        });
      }); zip.readEntry();
    });
  });
}
function record(value:unknown):Record<string,any> { return value && typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{}; }
/** Fold manifest continuations, ignoring per-entry sections after the main attributes. */
function mainManifest(source:Buffer|undefined):string {
  return (source?.toString('utf8')??'').replace(/\r\n/g,'\n').split('\n\n')[0].replace(/\n /g,'');
}
export async function launchClassPath(file:string):Promise<string[]> {
  const info=await stat(file);
  if(!info.isFile()||info.size>8*1024*1024)throw new Error('Invalid Fabric launcher JAR.');
  const metadata=await entries(await readFile(file),name=>name==='META-INF/MANIFEST.MF');
  const fields=mainManifest(metadata.get('META-INF/MANIFEST.MF')).split('\n').filter(line=>/^Class-Path: /i.test(line));
  return fields.length===1?fields[0].slice('Class-Path: '.length).trim().split(/\s+/):[];
}
function constraints(value:unknown) { const out:Record<string,string|string[]>={}; for(const [k,v]of Object.entries(record(value))) if(typeof v==='string'||Array.isArray(v)&&v.every(x=>typeof x==='string')) out[k]=v as string|string[]; return out; }
function escapeGsonStringControls(source:string):string {
  // Fabric's bundled reader and legacy Forge's Gson accept raw controls in quoted strings.
  // Normalize only those descriptors for JSON.parse; retain their values and original JAR bytes.
  // https://github.com/FabricMC/fabric-loader/blob/0.18.4/src/main/java/net/fabricmc/loader/impl/lib/gson/JsonReader.java#L941-L988
  let quoted=false;let escaped=false;let start=0;const parts:string[]=[];
  for(let index=0;index<source.length;index++) {
    const character=source[index];
    if(escaped){escaped=false;continue;}
    if(character==='"')quoted=!quoted;
    else if(quoted&&character==='\\')escaped=true;
    else if(quoted&&source.charCodeAt(index)<0x20) {
      parts.push(source.slice(start,index),`\\u${source.charCodeAt(index).toString(16).padStart(4,'0')}`);
      start=index+1;
    }
  }
  if(!parts.length)return source;
  parts.push(source.slice(start));return parts.join('');
}
function parseLegacyInfo(source:string):unknown {
  const normalized=escapeGsonStringControls(source);
  try{return JSON.parse(normalized);}catch(original){
    // Some 1.12 mods use Gson's unquoted literals in dependency and author
    // lists, e.g. "dependencies": [minerva] or "authorList": [ZZZank].
    // Only accept simple identifiers within these specific mcmod.info fields.
    // Consume complete quoted tokens so text inside descriptions is never rewritten.
    const tokens=/"(?:[^"\\]|\\.)*"|[a-zA-Z_][\w.-]*|\S/g;
    let previous='',beforePrevious='',literalList=false,start=0;
    const parts:string[]=[];
    for(const match of normalized.matchAll(tokens)){
      const token=match[0];
      if(token==='[')literalList=previous===':'&&['"requiredMods"','"dependencies"','"dependants"','"authorList"'].includes(beforePrevious);
      else if(token===']'||token==='{'||token==='}')literalList=false;
      else if(literalList&&(previous==='['||previous===',')&&/^[a-zA-Z_][\w.-]{0,63}$/.test(token)&&!['true','false','null'].includes(token)){
        parts.push(normalized.slice(start,match.index),JSON.stringify(token));
        start=match.index+token.length;
      }
      beforePrevious=previous;previous=token;
    }
    if(!parts.length)throw original;
    parts.push(normalized.slice(start));
    return JSON.parse(parts.join(''));
  }
}
function parseForgeDescriptor(source:string,neoFile:boolean){
  // Twilight Forest and Dynamic Surroundings 1.16.5 ship literal newlines
  // in quoted display text. Retry only the line rejected by the strict parser.
  for(let attempt=0;;attempt++){
    try{return TOML.parse(source);}catch(error){
      const line=(error as {line?:number}).line;
      if(neoFile||attempt>=16||!(error instanceof Error)||!error.message.startsWith('Unterminated string')||line===undefined||!Number.isSafeInteger(line)||line<0)throw error;
      const lines=source.split('\n'), first=lines[line]?.replace(/\r$/,'');
      const author=/^[ \t]*authors[ \t]*=[ \t]*"[^"\\\r\n]+$/.test(first);
      if(!author&&!/^[ \t]*(?:credits|description)[ \t]*=[ \t]*"$/.test(first))throw error;
      let value=first, end=line;
      for(;;){
        if(++end>=lines.length||end-line>16||value.length>8192)throw error;
        const part=lines[end].replace(/\r$/,'');
        // Never absorb a table, assignment, comment, escape or another string.
        const close=part.match(/^([^"\\\r\[\]{}=#]*)"[ \t]*(?:#[^\r\n]*)?$/);
        if(author&&close?.[1]!=='')throw error;
        if(!close&&/["\\\r\[\]{}=#]/.test(part))throw error;
        value+='\\n'+part;
        if(close)break;
      }
      lines.splice(line,end-line+1,value);
      source=lines.join('\n');
    }
  }
}
export async function inspectJar(file: string,preferredLoader?:ServerKind,minecraftVersion?:string): Promise<ModMetadata[]> {
  const info=await stat(file);if(!info.isFile()||info.size>512*1024*1024)throw new Error('JAR exceeds the 512 MB inspection limit or is not a regular file.');
  const data=await readFile(file);if(data.length>512*1024*1024)throw new Error('JAR exceeds the 512 MB inspection limit.');
  // Always hash current bytes. Timestamps and filenames cannot hide replaced dependencies.
  const key=JSON.stringify([path.basename(file),preferredLoader,minecraftVersion,createHash('sha256').update(data).digest('hex')]);
  const cached=inspectionCache.get(key);
  if(cached){inspectionCache.delete(key);inspectionCache.set(key,cached);return structuredClone(cached.value);}
  const result=await inspectBuffer(data,path.basename(file),0,preferredLoader,minecraftVersion);
  const bytes=JSON.stringify(result).length*2;
  if(bytes<=1024*1024){
    while(inspectionCache.size>=1024||inspectionCacheBytes+bytes>32*1024*1024){const oldest=inspectionCache.keys().next().value;if(oldest===undefined)break;inspectionCacheBytes-=inspectionCache.get(oldest)!.bytes;inspectionCache.delete(oldest);}
    inspectionCache.set(key,{value:structuredClone(result),bytes});inspectionCacheBytes+=bytes;
  }
  return result;
}
async function inspectBuffer(data:Buffer,file:string,depth:number,preferredLoader?:ServerKind,minecraftVersion?:string):Promise<ModMetadata[]> {
  const metadata=await entries(data,n=>['fabric.mod.json','quilt.mod.json','META-INF/mods.toml','META-INF/neoforge.mods.toml','mcmod.info','META-INF/MANIFEST.MF','META-INF/jarjar/metadata.json','plugin.yml','paper-plugin.yml','velocity-plugin.json','version.properties'].includes(n));
  const json=(key:string)=>{
    const source=metadata.get(key)!.toString('utf8');
    try{return key==='mcmod.info'?parseLegacyInfo(source):JSON.parse(key==='fabric.mod.json'?escapeGsonStringControls(source):source);}
    catch(error){throw new Error(`Invalid JSON in ${file}!/${key}: ${error instanceof Error?error.message:String(error)}`);}
  };
  const nestedPaths:string[]=[]; const result:ModMetadata[]=[];
  const descriptors:Partial<Record<ServerKind,string>>={fabric:'fabric.mod.json',quilt:'quilt.mod.json',forge:'META-INF/mods.toml',neoforge:'META-INF/neoforge.mods.toml'};
  let selected:ServerKind|'plugin'|'velocity-plugin'|undefined=preferredLoader&&descriptors[preferredLoader]&&metadata.has(descriptors[preferredLoader]!)?preferredLoader:undefined;
  if(['paper','purpur','folia'].includes(preferredLoader||'')&&(metadata.has('paper-plugin.yml')||metadata.has('plugin.yml')))selected='plugin';
  if(preferredLoader==='velocity'&&metadata.has('velocity-plugin.json'))selected='velocity-plugin';
  if(!selected&&preferredLoader==='quilt'&&metadata.has('fabric.mod.json'))selected='fabric';
  if(!selected&&preferredLoader==='neoforge'&&metadata.has('META-INF/mods.toml')){
    // FancyModLoader 4.x JarModsDotTomlModFileReader reads neoforge.mods.toml
    // or a manifest library type. A nested GAMELIBRARY can carry dormant
    // Forge metadata without registering a Forge mod on NeoForge 1.21.
    if(depth>0&&/^1\.21(?:\.|$)/.test(minecraftVersion??'')){
      const fields=mainManifest(metadata.get('META-INF/MANIFEST.MF')).split('\n').filter(line=>/^FMLModType: /i.test(line));
      if(fields.length===1&&fields[0].slice('FMLModType: '.length)==='GAMELIBRARY')return [];
    }
    selected='forge';
  }
  if(!selected&&preferredLoader==='forge'&&metadata.has('mcmod.info'))selected='custom';
  // A nested plain Java library can carry metadata for another ecosystem. That metadata is not loaded as a mod.
  if(depth>0&&preferredLoader&&!selected)return [];
  if(!selected)selected=metadata.has('quilt.mod.json')?'quilt':metadata.has('fabric.mod.json')?'fabric':metadata.has('META-INF/neoforge.mods.toml')?'neoforge':metadata.has('META-INF/mods.toml')?'forge':metadata.has('mcmod.info')?'custom':metadata.has('paper-plugin.yml')||metadata.has('plugin.yml')?'plugin':metadata.has('velocity-plugin.json')?'velocity-plugin':undefined;
  const legacyTarget=preferredLoader==='forge'&&/^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(minecraftVersion??'');
  const legacyAnnotations:LegacyForgeAnnotation[]=[];
  const legacyCoremods:ModMetadata[]=[];
  if(depth===0&&(legacyTarget||selected==='custom'||minecraftVersion===undefined&&preferredLoader==='forge')){
    const main=mainManifest(metadata.get('META-INF/MANIFEST.MF'));
    const attributes=new Map(main.split('\n').flatMap(line=>{const match=line.match(/^([^:]+):\s?(.*)$/);return match?[[match[1].toLowerCase(),match[2]] as const]:[];}));
    const modSide=attributes.get('modside'),plugin=attributes.get('fmlcoreplugin')?.trim();
    // Forge sends a TweakClass to LaunchWrapper instead of scanning @Mod classes.
    // Sponge's MixinPlatformAgentFMLLegacy can still inject the named core plugin.
    const mixinTweaker=legacyTarget&&minecraftVersion==='1.12.2'&&!!plugin&&attributes.get('tweakclass')==='org.spongepowered.asm.launch.MixinTweaker';
    const ignored=modSide!==undefined&&modSide!=='BOTH'&&modSide!=='SERVER'||attributes.has('tweakclass')&&!mixinTweaker||attributes.has('modtype')&&!attributes.get('modtype')!.split(',').includes('FML');
    const scanAnnotations=!ignored&&!mixinTweaker&&(!attributes.has('fmlcoreplugin')||attributes.has('fmlcoreplugincontainsfmlmod'));
    // Forge 1.12's ITypeDiscoverer excludes Scala companion classes ending in '$'.
    const classes=ignored?new Map<string,Buffer>():await entries(data,name=>!name.startsWith('__MACOSX')&&/^[^\x09-\x0d $]+(?:\$[^\x09-\x0d ]+)?\.class$/.test(name));
    for(const [name,contents]of classes){
      if(!scanAnnotations||!contents.includes(Buffer.from('Lnet/minecraftforge/fml/common/Mod;')))continue;
      try{legacyAnnotations.push(...parseLegacyForgeClass(contents));}catch(error){throw new Error(`Invalid legacy Forge class metadata in ${file}!/${name}: ${(error as Error).message}`);}
    }
    if(!ignored&&plugin&&/^[\w$]+(?:\.[\w$]+)+$/.test(plugin)&&(!mixinTweaker||legacyMixinBridge(classes))){
      const pluginBytes=classes.get(`${plugin.replaceAll('.','/')}.class`);
      if(pluginBytes){
        const declaration=parseLegacyCorePluginClass(pluginBytes);
        if(declaration?.className===plugin&&declaration.containers.length===1){
          const container=declaration.containers[0],contents=classes.get(`${container.className.replaceAll('.','/')}.class`);
          if(contents){
            const spongeArtifact=mixinTweaker?classes.get(container.className.replaceAll('.','/')+'$SpongeForgeArtifactVersion.class'):undefined;
            const mod=parseLegacyCoreContainerClass(contents,file,container.className,spongeArtifact);
            if(mod)legacyCoremods.push({...mod,legacyForge:true,legacyCoremod:{plugin,container:container.className,conditional:mixinTweaker||container.conditional}});
          }
        }
      }
    }
    if(legacyAnnotations.length||legacyCoremods.length||ignored||!scanAnnotations)selected='custom';
  }
  if(selected==='plugin'||selected==='velocity-plugin') {
    const velocity=selected==='velocity-plugin';const paper=metadata.has('paper-plugin.yml');
    let plugin:Record<string,any>;
    if(velocity)plugin=record(json('velocity-plugin.json'));
    else {const document=parseDocument(metadata.get(paper?'paper-plugin.yml':'plugin.yml')!.toString('utf8'),{uniqueKeys:true});if(document.errors.length)throw new Error(`Invalid plugin YAML: ${document.errors[0].message}`);plugin=record(document.toJS({maxAliasCount:50}));}
    const identifier=String(velocity?plugin.id||'':plugin.name||'').trim().toLowerCase();
    if(!identifier||typeof plugin.main!=='string'||!plugin.main.trim())throw new Error(`${file} is missing the plugin name/id or main class.`);
    const depends:Record<string,string|string[]>={};
    if(velocity){for(const dep of Array.isArray(plugin.dependencies)?plugin.dependencies:[])if(typeof dep?.id==='string'&&dep.optional!==true)depends[dep.id.toLowerCase()]='*';}
    else if(paper){for(const scope of ['bootstrap','server'])for(const [name,dependency]of Object.entries(record(plugin.dependencies?.[scope])))if(record(dependency).required!==false)depends[name.toLowerCase()]='*';}
    else for(const name of Array.isArray(plugin.depend)?plugin.depend:[])if(typeof name==='string')depends[name.toLowerCase()]='*';
    const apiVersion=!velocity&&plugin['api-version']!==undefined?String(plugin['api-version']):undefined;
    if(apiVersion&&/^\d+(?:\.\d+){1,2}$/.test(apiVersion))depends.minecraft=`>=${apiVersion}`;
    result.push({id:identifier,name:String(plugin.name||plugin.id),version:String(plugin.version||'unknown'),loader:selected,environment:'server',depends,breaks:{},provides:Array.isArray(plugin.provides)?plugin.provides.filter((value:unknown)=>typeof value==='string').map((value:string)=>value.toLowerCase()):[],file,plugin:{foliaSupported:plugin['folia-supported']===true,apiVersion}});
  } else if(selected==='quilt') {
    const raw=json('quilt.mod.json');const q=record(raw.quilt_loader);const depends:Record<string,string|string[]>={};const breaks:Record<string,string|string[]>={};
    for(const [target,items]of [[depends,q.depends],[breaks,q.breaks]] as const) if(Array.isArray(items)) for(const item of items) {
      if(typeof item==='string') target[item]='*'; else if(item?.id && !item.optional && !item.unless) target[item.id]=typeof item.versions==='string'||Array.isArray(item.versions)?item.versions:'*';
    }
    const env=raw.minecraft?.environment || '*';
    result.push({id:String(q.id||file),name:String(q.metadata?.name||q.id||file),version:String(q.version||'unknown'),loader:'quilt',environment:env==='client'?'client':env==='dedicated_server'?'server':'both',depends,breaks,provides:(q.provides||[]).map((x:any)=>typeof x==='string'?x:x.id).filter(Boolean),file});
    nestedPaths.push(...(q.jars||[]).map((j:any)=>typeof j==='string'?j:j.file).filter(Boolean));
  } else if(selected==='fabric') {
    const f=json('fabric.mod.json');
    result.push({id:String(f.id||file),name:String(f.name||f.id||file),version:String(f.version||'unknown'),loader:'fabric',schemaVersion:typeof f.schemaVersion==='number'?f.schemaVersion:0,environment:f.environment==='client'?'client':f.environment==='server'?'server':'both',depends:constraints(f.depends),breaks:constraints(f.breaks),provides:Array.isArray(f.provides)?f.provides.filter((x:unknown)=>typeof x==='string'):[],file});
    nestedPaths.push(...(f.jars||[]).map((j:any)=>j.file).filter(Boolean));
  } else if(selected==='neoforge'||selected==='forge') {
    const neoFile=selected==='neoforge';const raw=parseForgeDescriptor(metadata.get(neoFile?'META-INF/neoforge.mods.toml':'META-INF/mods.toml')!.toString('utf8'),neoFile) as any;
    // Universal JARs may list the other loader as an optional dependency. Only a required
    // NeoForge dependency identifies its older mods.toml format; a preferred Forge
    // descriptor must not become NeoForge merely because that optional ID is present.
    const neo=neoFile||Object.values(raw.dependencies||{}).some(items=>Array.isArray(items)&&items.some(dep=>dep?.modId==='neoforge'&&(dep.type==='required'||dep.type===undefined&&dep.mandatory===true)));
    const manifest=metadata.get('META-INF/MANIFEST.MF')?.toString('utf8')||'';
    const impl=manifest.match(/^Implementation-Version:\s*(.+)$/m)?.[1]?.trim();
    for(const mod of raw.mods||[]) {
      const depends:Record<string,string|string[]>={};const breaks:Record<string,string|string[]>={};
      for(const dep of raw.dependencies?.[mod.modId]||[]) { if(dep.side==='CLIENT') continue; if(dep.type==='incompatible'||dep.type==='discouraged') { if(dep.type==='incompatible') breaks[dep.modId]=dep.versionRange||'*'; } else if(dep.type==='required'||dep.type===undefined&&(dep.mandatory===true||neo&&dep.mandatory!==false)) depends[dep.modId]=dep.versionRange||'*'; }
      const features=raw.features?.[mod.modId]||mod.features||{};const javaRange=features.javaVersion||features.java_version;if(typeof javaRange==='string')depends.java=javaRange;
      const languageLoader=typeof raw.loaderVersion==='string'?{id:String(raw.modLoader||'javafml'),range:raw.loaderVersion}:undefined;
      result.push({id:String(mod.modId),name:String(mod.displayName||mod.modId),version:String(mod.version==='${file.jarVersion}'?impl||'unknown':mod.version||impl||'unknown'),loader:neo?'neoforge':'forge',environment:raw.clientSideOnly===true?'client':'unknown',depends,breaks,provides:[],file,languageLoader});
    }
  } else if(selected==='custom') {
    const raw=legacyAnnotations.length&&metadata.has('mcmod.info')?json('mcmod.info'):undefined;
    const versionProperties=metadata.has('version.properties')?parseProperties(metadata.get('version.properties')!.toString('latin1')):undefined;
    result.push(...resolveLegacyForgeMetadata(legacyAnnotations,raw,file,{versionProperties,minecraftVersion}).map(mod=>({...mod,legacyForge:true})));
    result.push(...legacyCoremods);
  }
  if(selected!=='custom'&&metadata.has('META-INF/jarjar/metadata.json')) for(const jar of json('META-INF/jarjar/metadata.json').jars||[]) if(jar.path) nestedPaths.push(jar.path);
  if(depth<3&&nestedPaths.length) {
    if(nestedPaths.length>256) throw new Error('Too many nested mod libraries.');
    const nested=await entries(data,n=>nestedPaths.includes(n));const children:ModMetadata[]=[];
    for(const [name,buffer]of nested) children.push(...await inspectBuffer(buffer,`${file}!/${name}`,depth+1,preferredLoader,minecraftVersion));
    if(result[0])result[0].nested=children;else result.push(...children);
  }
  if(!result.length&&depth===0) result.push({id:path.basename(file).replace(/\.jar(?:\.disabled)?$/,''),name:path.basename(file),version:'unknown',loader:'unknown',environment:'unknown',depends:{},breaks:{},provides:[],file});
  return result;
}
export async function scanMods(directory:string,previous:ModRecord[]=[],preferredLoader?:ServerKind,minecraftVersion?:string):Promise<ModRecord[]> {
  const folder=['paper','purpur','folia','velocity'].includes(preferredLoader||'')?'plugins':'mods';
  let files:string[];try{files=await readdir(await safePath(directory,folder));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return[];throw e;}
  const records:ModRecord[]=[];
  for(const file of files.filter(x=>/\.jar(?:\.disabled)?$/i.test(x)).sort()) {
    const old=previous.find(x=>x.file===file||x.file.replace(/\.disabled$/,'')===file.replace(/\.disabled$/,''));
    const mods=await inspectJar(await safePath(directory,`${folder}/${file}`),preferredLoader,minecraftVersion);
    for(const metadata of mods) records.push({...old,id:metadata.id,name:metadata.name,version:metadata.version,file,enabled:!file.endsWith('.disabled'),metadata,environment:metadata.environment});
  }
  return records;
}
