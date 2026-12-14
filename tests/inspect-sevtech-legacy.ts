/** Read-only JAR descriptors and javap annotation evidence; no mod classes are executed. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import yauzl from 'yauzl';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerRecord } from '../src/shared/types';

const args=process.argv.slice(2);
if(args.length!==4||args[0]!=='--server-id'||!args[1]||args[1].startsWith('--')||args[2]!=='--javap'||!args[3]||args[3].startsWith('--')){
  console.error('Usage: node --import tsx tests/inspect-sevtech-legacy.ts --server-id <id-from-inspect-sevtech-output> --javap <JDK-javap-executable>');process.exit(2);
}
const javap=path.resolve(args[3]);
const root=path.resolve('.local/sevtech-investigation');
const {servers}=JSON.parse(await fs.readFile(path.join(root,'source-records.json'),'utf8')) as {servers:ServerRecord[]};
const source=servers.find(server=>server.id===args[1]);
if(!source)throw new Error('The selected server ID is absent from inspect-sevtech output.');
const selected=/GalacticraftTweaker|playerbosses|Overloaded|SpartanShields|villages|reauth|cyclic|IGW|ocean|scannable|environmental|simplegenerators/i;
async function entries(file:string){return new Promise<{descriptors:Record<string,string>;classes:string[]}>((resolve,reject)=>{
  yauzl.open(file,{lazyEntries:true},(error,zip)=>{
    if(error||!zip)return reject(error||new Error('JAR unavailable'));const descriptors:Record<string,string>={},classes:string[]=[];
    zip.on('error',reject);zip.on('end',()=>resolve({descriptors,classes}));zip.on('entry',entry=>{
      const descriptor=['mcmod.info','META-INF/mods.toml','META-INF/MANIFEST.MF'].includes(entry.fileName);
      if(!descriptor&&!entry.fileName.endsWith('.class'))return zip.readEntry();if(entry.uncompressedSize>16*1024*1024){zip.close();return reject(new Error('Unexpected large class/descriptor'));}
      zip.openReadStream(entry,(failure,stream)=>{if(failure||!stream)return reject(failure||new Error('Entry unavailable'));const buffers:Buffer[]=[];stream.on('data',part=>buffers.push(part));stream.on('error',reject);stream.on('end',()=>{const data=Buffer.concat(buffers);if(descriptor)descriptors[entry.fileName]=data.toString('utf8');else if(data.includes(Buffer.from('Lnet/minecraftforge/fml/common/Mod;')))classes.push(entry.fileName.replace(/\.class$/,'').replaceAll('/','.'));zip.readEntry();});});
    });zip.readEntry();
  });
});}
const evidence=[];
for(const name of (await fs.readdir(path.join(source.directory,'mods'))).filter(name=>selected.test(name))){
  const file=path.join(source.directory,'mods',name);const found=await entries(file);const annotations=[];
  for(const className of found.classes){
    const result=await promisify(execFile)(javap,['-v','-classpath',file,className],{windowsHide:true,maxBuffer:16*1024*1024});
    await fs.writeFile(path.join(root,`${name}-${className}.javap.txt`),result.stdout);
    annotations.push({className,metadata:result.stdout.slice(result.stdout.lastIndexOf('RuntimeVisibleAnnotations:'))});
  }
  evidence.push({file:name,...found,annotations});
}
await fs.writeFile(path.join(root,'legacy-annotations.json'),JSON.stringify(evidence,null,2));
console.log(JSON.stringify(evidence.map(({file,annotations})=>({file,annotations})),null,2));
