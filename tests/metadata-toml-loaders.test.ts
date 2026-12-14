import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { inspectJar } from '../src/main/compatibility/metadata';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { ModMetadata, ModRecord } from '../src/shared/types';

let root: string;
beforeEach(async () => { await fs.mkdir('.local/tests', { recursive: true }); root = await fs.mkdtemp(path.resolve('.local/tests/toml-loaders-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
async function jar(entries: Record<string, string>) { const target = path.join(root, 'mod.jar'); const zip = new yazl.ZipFile(); for (const [name, value] of Object.entries(entries)) zip.addBuffer(Buffer.from(value), name); zip.end(); await pipeline(zip.outputStream, createWriteStream(target)); return target; }
const base = 'modLoader="javafml"\nloaderVersion="[1,)"\nlicense="MIT"\n[[mods]]\nmodId="sample"\nversion="1.0"\n';
const dependency = (id: string, flags: string, range = '[0,)') => `\n[[dependencies.sample]]\nmodId="${id}"\n${flags}\nversionRange="${range}"\nside="BOTH"\n`;
const record = (metadata: ModMetadata): ModRecord => ({ id: metadata.id, name: metadata.name, version: metadata.version, file: metadata.file, enabled: true, metadata });

describe('Forge and NeoForge universal TOML descriptors', () => {
  it.each(['\n','\r\n'])('preserves dependency tables after repeated Dynamic Surroundings display fields (%j)',async newline=>{
    const fields='\tcredits="\n\n§6Author§r\nMore credits\n\n"\n\tauthors="§6Author§r\n"\n\tdescription="\nExample."\n';
    const source=(base+fields+dependency('library','mandatory=true','[2,)')+'[[mods]]\nmodId="other"\nversion="1"\n'+fields).replaceAll('\n',newline);
    const file=await jar({'META-INF/mods.toml':source});
    const before=await fs.readFile(file);
    const mods=await inspectJar(file,'forge','1.16.5');
    expect(mods.map(mod=>mod.id)).toEqual(['sample','other']);
    expect(mods[0].depends).toEqual({library:'[2,)'});
    expect(await fs.readFile(file)).toEqual(before);
  });
  it.each(['credits="\n[[dependencies.sample]]\n"','description="\nmandatory=false\n"','description="\n# comment\n"','description="\ntext\\n\n"','credits="\n'+'text\n'.repeat(20)+'"'])('rejects ambiguous or oversized continuations in display text (%j)',async value=>{
    await expect(inspectJar(await jar({'META-INF/mods.toml':base+value}),'forge','1.16.5')).rejects.toThrow('Unterminated string');
  });
  it.each(['\n','\r\n'])('recovers a Twilight Forest authors field with a final newline, preserving dependencies and JAR bytes (%j)',async newline=>{
    const source=(base+'authors="First Author, Second Author\n" #optional\n'+dependency('forge','mandatory=true','[36.1.0,)')+dependency('library','mandatory=true','[2,)')).replaceAll('\n',newline);
    const file=await jar({'META-INF/mods.toml':source});
    const original=await fs.readFile(file);
    const [mod]=await inspectJar(file,'forge','1.16.5');
    expect(mod.depends).toEqual({forge:'[36.1.0,)',library:'[2,)'});
    expect(checkCompatibility([record(mod)],{kind:'forge',minecraftVersion:'1.16.5',loaderVersion:'36.2.34',javaVersion:8})).toContainEqual(expect.objectContaining({severity:'error',code:'missing-dependency',dependencyId:'library'}));
    expect(await fs.readFile(file)).toEqual(original);
  });
  it.each(['authors="x\n[[dependencies.sample]]\n"','authors="x\n" mandatory=false','loaderVersion="[36,)\n"','authors="x\n"\nversionRange="oops'])('still rejects malformed TOML outside a final authors newline (%j)',async value=>{
    const file=await jar({'META-INF/mods.toml':base+value});
    await expect(inspectJar(file,'forge','1.16.5')).rejects.toThrow();
  });
  it('keeps native NeoForge metadata strict',async()=>{
    const file=await jar({'META-INF/neoforge.mods.toml':base+'authors="A\n" #optional\n'});
    await expect(inspectJar(file,'neoforge','1.21.1')).rejects.toThrow('Unterminated string');
  });
  it('keeps the preferred Forge descriptor when the other loader is explicitly optional', async () => {
    const file = await jar({
      'META-INF/mods.toml': base + dependency('forge', 'mandatory=false', '[46,)') + dependency('neoforge', 'mandatory=false', '[20.2,)') + dependency('minecraft', 'mandatory=true', '[1.20,1.21)'),
      'META-INF/neoforge.mods.toml': base + dependency('neoforge', 'mandatory=false', '[20.2,)') + dependency('minecraft', 'mandatory=true', '[1.20,1.21)'),
      'fabric.mod.json': JSON.stringify({ schemaVersion: 1, id: 'sample', version: '1.0', depends: { fabricloader: '*' } }),
    });
    const [mod] = await inspectJar(file, 'forge');
    expect(mod.loader).toBe('forge'); expect(mod.depends).toEqual({ minecraft: '[1.20,1.21)' });
    expect(checkCompatibility([record(mod)], { kind: 'forge', minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 }).filter(issue => issue.severity === 'error')).toEqual([]);
    const [neo] = await inspectJar(file, 'neoforge');
    expect(neo.loader).toBe('neoforge'); expect(neo.depends).toEqual({ minecraft: '[1.20,1.21)' });
  });
  it('still identifies older NeoForge mods.toml with a required NeoForge dependency', async () => {
    const [mod] = await inspectJar(await jar({ 'META-INF/mods.toml': base + dependency('neoforge', 'mandatory=true', '[20.2,)') }), 'forge');
    expect(mod.loader).toBe('neoforge'); expect(mod.depends.neoforge).toBe('[20.2,)');
    expect(checkCompatibility([record(mod)], { kind: 'forge', minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 }).some(issue => issue.code === 'loader' && issue.severity === 'error')).toBe(true);
  });
  it('uses explicit NeoForge dependency types before legacy mandatory flags', async () => {
    const [mod] = await inspectJar(await jar({ 'META-INF/neoforge.mods.toml': base + dependency('optional_library', 'type="optional"\nmandatory=true') + dependency('required_library', 'type="required"\nmandatory=false') + dependency('legacy_optional', 'mandatory=false') + dependency('default_required', '') }), 'neoforge');
    expect(mod.depends).toEqual({ required_library: '[0,)', default_required: '[0,)' });
  });
  it('keeps genuine missing bridge dependencies blocked', async () => {
    const [mod] = await inspectJar(await jar({ 'META-INF/mods.toml': base + dependency('connectormod', 'mandatory=true', '[1.0.0-beta.18,)') }), 'forge');
    expect(checkCompatibility([record(mod)], { kind: 'forge', minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 }).some(issue => issue.code === 'missing-dependency' && issue.dependencyId === 'connectormod' && issue.severity === 'error')).toBe(true);
  });
  it('does not make Fabric JARs compatible with Forge without a real bridge', async () => {
    const [mod] = await inspectJar(await jar({ 'fabric.mod.json': JSON.stringify({ schemaVersion: 1, id: 'fabric_only', version: '1.0', depends: { fabricloader: '>=0.14.21' } }) }), 'forge');
    expect(checkCompatibility([record(mod)], { kind: 'forge', minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 }).some(issue => issue.code === 'loader' && issue.severity === 'error')).toBe(true);
  });
});
