import { describe, expect, it } from 'vitest';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { ModMetadata, ModRecord } from '../src/shared/types';

const forge = { kind: 'forge' as const, minecraftVersion: '1.16.5', loaderVersion: '36.2.34', javaVersion: 8 };
const neo = { kind: 'neoforge' as const, minecraftVersion: '1.21.1', loaderVersion: '21.1.247', javaVersion: 21 };
function errors(server:typeof forge|typeof neo, fields:Partial<ModMetadata>){
  const metadata:ModMetadata={id:'fixture',name:'Example',version:'1',file:'fixture.jar',loader:server.kind,environment:'both',depends:{},breaks:{},provides:[],...fields};
  const record:ModRecord={id:metadata.id,name:metadata.name,version:metadata.version,file:metadata.file,enabled:true,metadata};
  return checkCompatibility([record],server).filter(i=>i.severity==='error');
}
describe('loader-specific built-in version compatibility',()=>{
  it('interprets a bare JavaFML recommendation separately from an exact Maven restriction',()=>{
    const modern={...forge,minecraftVersion:'1.20.1',loaderVersion:'47.3.11',javaVersion:17};
    expect(errors(modern,{languageLoader:{id:'javafml',range:'47.2.20'}})).toEqual([]);
    expect(errors(modern,{languageLoader:{id:'javafml',range:'[47.2.20]'}})).toContainEqual(expect.objectContaining({code:'language-loader'}));
    expect(errors(modern,{languageLoader:{id:'javafml',range:'[48,)'}})).toContainEqual(expect.objectContaining({code:'language-loader'}));
  });
  it('uses the JavaFML implementation version in the official Forge 36.2.34 manifest',()=>{
    expect(errors(forge,{languageLoader:{id:'javafml',range:'[36.1.0,)'}})).toEqual([]);
    expect(errors(forge,{languageLoader:{id:'javafml',range:'[36.2]'}})).toEqual([]);
    expect(errors(forge,{languageLoader:{id:'javafml',range:'[36.2.1,)'}})).toContainEqual(expect.objectContaining({code:'language-loader'}));
  });
  it.each([['1.16.3','34.1.42','34'], ['1.16.4','35.1.37','35']])('accepts only Forge 1.16 matrix aliases for %s', (mc,v,fml)=>{
    const spec={depends:{minecraft:'['+mc+']',forge:'['+v+']'},languageLoader:{id:'javafml',range:'['+fml+']'}};
    expect(errors(forge,spec)).toEqual([]);
    expect(errors({...forge,minecraftVersion:'1.16.4',loaderVersion:'35.1.37'},spec)).toEqual([]);
    expect(errors({...forge,minecraftVersion:'1.18.2',loaderVersion:'40.2.14'},spec)).toHaveLength(3);
  });
  it('isolates JavaFML aliases from lowcodefml and ordinary mods',()=>{
    const issues=errors(forge,{languageLoader:{id:'lowcodefml',range:'[34]'},depends:{minecraft:'[1.16.2]',forge:'[34.1.43]',other:'[1.16.4]'}});
    expect(issues.map(i=>i.code)).toEqual(['language-loader','dependency-version','dependency-version','missing-dependency']);
  });
  it('recognizes the loader matrix in Forge 1.19.2 only for that release',()=>{
    const spec={languageLoader:{id:'javafml',range:'[42]'},depends:{minecraft:'[1.19.1]',forge:'[42.0.9]'}};
    expect(errors({...forge,minecraftVersion:'1.19.2',loaderVersion:'43.2.0'},spec)).toEqual([]);
    expect(errors({...forge,minecraftVersion:'1.19.3',loaderVersion:'44.1.0'},spec)).toHaveLength(3);
  });
  it.each(['[1.21,1.21.1)','[1.21, 1.21.1)','[1.21,1.21z)','[1.21]'])('uses the NeoForge 1.21.1 matrix for %s',range=>{
    expect(errors(neo,{depends:{minecraft:range,neoforge:'[21.0.166]'}})).toEqual([]);
    expect(errors({...neo,minecraftVersion:'1.21.2',loaderVersion:'21.2.1'},{depends:{minecraft:range,neoforge:'[21.0.166]'}})).toHaveLength(2);
  });
  it('applies declared NeoForge incompatibilities to alternate built-in versions too',()=>{
    expect(errors(neo,{breaks:{minecraft:'[1.21]',neoforge:'[21.0.166]'}}).map(i=>i.code)).toEqual(['incompatible','incompatible']);
  });
  it('keeps genuine incompatible ranges, loader mismatches and missing libraries blocked',()=>{
    const issues=errors(neo,{depends:{minecraft:'[1.20.6]',neoforge:'[21.0.165]',library:'[1.21]'}});
    expect(issues.map(i=>i.code)).toEqual(['dependency-version','dependency-version','missing-dependency']);
    expect(errors(neo,{loader:'forge',depends:{minecraft:'[1.21]'}}).map(i=>i.code)).toEqual(['loader','dependency-version']);
    expect(errors({...forge,minecraftVersion:'1.21.1',loaderVersion:'52.1.0'},{depends:{minecraft:'[1.21]'}})).toHaveLength(1);
  });
});
