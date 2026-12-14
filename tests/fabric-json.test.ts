import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { inspectJar } from '../src/main/compatibility/metadata';
import { legacyForgeClass } from './helpers/legacy-forge-class';

let root:string;
beforeEach(async()=>{root=path.resolve('.local',`fabric-json-test-${randomUUID()}`);await fs.mkdir(root,{recursive:true});});
afterEach(async()=>{await fs.rm(root,{recursive:true,force:true});});

async function jar(name:string,entries:Record<string,string|Buffer>) {
  const zip=new yazl.ZipFile();
  for(const [entry,content]of Object.entries(entries))zip.addBuffer(Buffer.from(content),entry);
  zip.end();const file=path.join(root,name);
  await pipeline(zip.outputStream,createWriteStream(file));return file;
}

describe('Fabric loader-compatible JSON metadata',()=>{
  it('reads raw description newlines without losing following compatibility constraints or changing the JAR',async()=>{
    const source='{"schemaVersion":1,"id":"astral_fixture","version":"1.2.0","description":"First paragraph.\n\nSecond paragraph.","environment":"*","depends":{"fabricloader":">=0.14.14","minecraft":"1.18.2","java":">=17"}}';
    expect(()=>JSON.parse(source)).toThrow();
    const file=await jar('astral-fixture.jar',{'fabric.mod.json':source});const original=await fs.readFile(file);
    const [metadata]=await inspectJar(file,'fabric');
    expect(metadata).toMatchObject({id:'astral_fixture',version:'1.2.0',loader:'fabric',environment:'both',depends:{fabricloader:'>=0.14.14',minecraft:'1.18.2',java:'>=17'}});
    expect(await fs.readFile(file)).toEqual(original);
  });

  it('preserves raw control characters inside strings and existing escaped quotes/backslashes',async()=>{
    const controls=Array.from({length:32},(_,index)=>String.fromCharCode(index)).join('');
    const value=`A "quoted" value, C:\\mods\\, controls:${controls} end`;
    const encoded=JSON.stringify(value).replace(/\\u00([0-1][0-9a-f])/g,(_,code:string)=>String.fromCharCode(Number.parseInt(code,16))).replace(/\\[bfnrt]/g,escape=>({ '\\b':'\b','\\f':'\f','\\n':'\n','\\r':'\r','\\t':'\t' })[escape]!);
    const file=await jar('controls.jar',{'fabric.mod.json':`{"schemaVersion":1,"id":"controls","version":"1","name":${encoded},"depends":{"minecraft":"1.18.2"}}`});
    const [metadata]=await inspectJar(file,'fabric');
    expect(metadata.name).toBe(value);expect(metadata.depends.minecraft).toBe('1.18.2');
  });

  it('applies the same behavior to nested Fabric libraries',async()=>{
    const child=await jar('child.jar',{'fabric.mod.json':'{"schemaVersion":1,"id":"child","version":"1","description":"First\nSecond","depends":{"java":">=17"}}'});
    const parent=await jar('parent.jar',{'fabric.mod.json':JSON.stringify({schemaVersion:1,id:'parent',version:'1',jars:[{file:'META-INF/jars/child.jar'}]}),'META-INF/jars/child.jar':await fs.readFile(child)});
    expect((await inspectJar(parent,'fabric'))[0].nested?.[0]).toMatchObject({id:'child',depends:{java:'>=17'},file:'parent.jar!/META-INF/jars/child.jar'});
  });

  it.each([
    ['a trailing comma','{"id":"broken","description":"First\nSecond",}'],
    ['a comment','{"id":"broken",/* comment */"version":"1"}'],
    ['single quotes',"{'id':'broken','version':'1'}"],
    ['a control outside a string','{"id":"broken",\u0000"version":"1"}'],
    ['an invalid escape','{"id":"broken","description":"invalid\\q"}'],
    ['an unterminated string','{"id":"broken","description":"unterminated\n'],
  ])('still rejects %s with the exact JAR and descriptor path',async(_label,source)=>{
    const file=await jar('broken.jar',{'fabric.mod.json':source});
    await expect(inspectJar(file,'fabric')).rejects.toThrow('Invalid JSON in broken.jar!/fabric.mod.json:');
  });

  it.each([
    ['quilt.mod.json','{"quilt_loader":{"id":"strict","version":"1","metadata":{"name":"First\nSecond"}}}'],
    ['velocity-plugin.json','{"id":"strict","version":"1","main":"test.Main","name":"First\nSecond"}'],
    ['META-INF/jarjar/metadata.json','{"jars":[],"description":"First\nSecond"}'],
  ])('retains strict JSON parsing for %s',async(descriptor,source)=>{
    const file=await jar('strict.jar',{[descriptor]:source});
    await expect(inspectJar(file)).rejects.toThrow(`Invalid JSON in strict.jar!/${descriptor}:`);
  });

  it('reports the nested JAR location for invalid metadata',async()=>{
    const child=await jar('child.jar',{'fabric.mod.json':'{"id":"broken",}'});
    const parent=await jar('parent.jar',{'fabric.mod.json':JSON.stringify({schemaVersion:1,id:'parent',version:'1',jars:[{file:'META-INF/jars/child.jar'}]}),'META-INF/jars/child.jar':await fs.readFile(child)});
    await expect(inspectJar(parent,'fabric')).rejects.toThrow('Invalid JSON in parent.jar!/META-INF/jars/child.jar!/fabric.mod.json:');
  });
});

describe('legacy Forge loader-compatible JSON metadata',()=>{
  it.each(['array','modList'])('reads a multiline Chisel-style description in a %s descriptor without changing the archive',async(shape)=>{
    const entry='{"modid":"chisel","name":"Chisel","version":"MC1.12.2-0.2.1.35","description":"Decorative blocks.\n\nAnother paragraph with a tab\tand carriage return\r.","mcversion":"1.12.2","requiredMods":["ctm@[MC1.12.2-0.3.2,)"]}';
    const source=shape==='array'?`[${entry}]`:`{"modListVersion":"2","modList":[${entry}]}`;
    expect(()=>JSON.parse(source)).toThrow();
    const file=await jar('chisel-legacy.jar',{'mcmod.info':source,'example/Chisel.class':legacyForgeClass({modid:'chisel',dependencies:'required-after:ctm@[MC1.12.2-0.3.2,)',acceptedMinecraftVersions:'[1.12.2]'})});const original=await fs.readFile(file);
    expect(await inspectJar(file,'forge','1.12.2')).toEqual([expect.objectContaining({id:'chisel',name:'Chisel',version:'MC1.12.2-0.2.1.35',loader:'forge',depends:{minecraft:'[1.12.2]',ctm:'[MC1.12.2-0.3.2,)'}})]);
    expect(await fs.readFile(file)).toEqual(original);
  });

  it('preserves literal controls, escaped quotes and backslashes in legacy display fields',async()=>{
    const value='Chisel "blocks" C:\\mods\\\n\t\r\u0000\u001f';
    const encoded=JSON.stringify(value).replace(/\\u00([0-1][0-9a-f])/g,(_,code:string)=>String.fromCharCode(Number.parseInt(code,16))).replace(/\\[bfnrt]/g,escape=>({ '\\b':'\b','\\f':'\f','\\n':'\n','\\r':'\r','\\t':'\t' })[escape]!);
    const file=await jar('legacy-controls.jar',{'mcmod.info':`[{"modid":"chisel","name":${encoded},"version":"1"}]`,'example/Chisel.class':legacyForgeClass({modid:'chisel'})});
    expect((await inspectJar(file,'forge'))[0].name).toBe(value);
  });

  it.each([
    ['a control outside a string','[{"modid":"broken",\u0000"version":"1"}]'],
    ['an unterminated string','[{"modid":"broken","description":"unterminated\n'],
  ])('still reports %s with the exact legacy descriptor location',async(_label,source)=>{
    const file=await jar('broken-legacy.jar',{'mcmod.info':source,'example/Broken.class':legacyForgeClass({modid:'broken'})});
    await expect(inspectJar(file,'forge')).rejects.toThrow('Invalid JSON in broken-legacy.jar!/mcmod.info:');
  });
});
