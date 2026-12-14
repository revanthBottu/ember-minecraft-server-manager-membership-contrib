import { describe,expect,it } from 'vitest';
import type { ModMetadata,ModRecord,ServerRecord } from '../src/shared/types';
import { checkCompatibility,satisfiesVersion } from '../src/main/compatibility/check';
import { selectFabricCandidates } from '../src/main/compatibility/fabric-selection';

const server:Pick<ServerRecord,'kind'|'minecraftVersion'|'loaderVersion'|'javaVersion'|'preserveFabricClientArtifacts'>={kind:'fabric',minecraftVersion:'1.18.2',loaderVersion:'0.18.4',javaVersion:17,preserveFabricClientArtifacts:true};
const builtin={minecraft:'1.18.2',fabricloader:'0.18.4',java:'17'};
function metadata(id:string,version='1.0.0',extra:Partial<ModMetadata>={}):ModMetadata{return{id,name:id,version,file:`${id}-${version}.jar`,loader:'fabric',schemaVersion:1,environment:'both',depends:{},breaks:{},provides:[],...extra};}
function record(mod:ModMetadata,enabled=true):ModRecord{return{id:mod.id,name:mod.name,version:mod.version,file:mod.file,metadata:mod,enabled};}
const inspect=(mods:ModMetadata[])=>checkCompatibility(mods.map(mod=>record(mod)),server);
const errors=(mods:ModMetadata[])=>inspect(mods).filter(issue=>issue.severity==='error');
const select=(mods:ModMetadata[])=>selectFabricCandidates(mods.map(mod=>record(mod)),builtin,true,satisfiesVersion);
const cloth=(version:string)=>metadata('cloth-config',version,{provides:['cloth-config2']});

describe('Fabric candidate and alias selection',()=>{
  it.each([false,true])('selects the newer compatible root and its alias regardless of input order (%s)',reverse=>{
    const versions=[cloth('6.2.57'),cloth('6.5.116')];if(reverse)versions.reverse();
    const mods=[...versions,metadata('yigd','1.3.15',{depends:{'cloth-config2':'>=6.2.62'}})];
    const result=select(mods);expect(result.status).toBe('resolved');
    expect(result.selected.get('cloth-config')?.version).toBe('6.5.116');
    expect(result.selected.get('cloth-config2')).toBe(result.selected.get('cloth-config'));
    expect(errors(mods)).toEqual([]);
  });
  it('selects the older root when an exact dependency requires it',()=>{
    const mods=[cloth('6.2.57'),cloth('6.5.116'),metadata('consumer','1',{depends:{'cloth-config2':'=6.2.57'}})];
    expect(select(mods).selected.get('cloth-config2')?.version).toBe('6.2.57');expect(errors(mods)).toEqual([]);
  });
  it('selects a replacement provider instead of the replaced primary ID',()=>{
    const mods=[metadata('trinkets','3.7.2'),metadata('tclayer','3.8.1+beta.14',{provides:['trinkets']}),metadata('consumer','1',{depends:{trinkets:'>=3.8.0'}})];
    const result=select(mods);expect(result.status).toBe('resolved');expect(result.selected.get('trinkets')?.id).toBe('tclayer');expect(errors(mods)).toEqual([]);
  });
  it('does not keep aliases from an unselected version',()=>{
    const mods=[cloth('6.2.57'),cloth('6.5.116'),metadata('consumer','1',{depends:{'cloth-config':'>=6.5','cloth-config2':'>=6.5'}})];
    expect(errors(mods)).toEqual([]);
  });
  it('considers a candidate’s own dependencies instead of choosing the newest blindly',()=>{
    const mods=[metadata('library','2',{depends:{missing:'*'}}),metadata('library','1'),metadata('consumer','1',{depends:{library:'*'}})];
    expect(select(mods).selected.get('library')?.version).toBe('1');expect(errors(mods)).toEqual([]);
  });
  it('uses breaks constraints while choosing among alternatives',()=>{
    const mods=[metadata('library','2'),metadata('library','1'),metadata('consumer','1',{breaks:{library:'>=2'}})];
    expect(select(mods).selected.get('library')?.version).toBe('1');expect(errors(mods)).toEqual([]);
  });
  it('keeps children tied to their selected parent',()=>{
    const mods=[metadata('parent','2',{nested:[metadata('unselected_child','1',{depends:{missing:'*'}})]}),metadata('parent','1'),metadata('consumer','1',{depends:{parent:'=1'}})];
    const result=select(mods);expect(result.selected.has('unselected_child')).toBe(false);expect(errors(mods)).toEqual([]);
  });
  it('allows Fabric to omit an optional nested library whose dependencies cannot be met',()=>{
    const mods=[metadata('parent','1',{nested:[metadata('optional','1',{depends:{missing:'*'}})]})];
    expect(select(mods).selected.has('optional')).toBe(false);expect(errors(mods)).toEqual([]);
  });
  it('can select a compatible nested version when a root variant cannot satisfy dependencies',()=>{
    const mods=[metadata('library','1'),metadata('parent','1',{nested:[metadata('library','2')]}),metadata('consumer','1',{depends:{library:'>=2'}})];
    expect(select(mods).selected.get('library')?.version).toBe('2');expect(errors(mods)).toEqual([]);
  });
  it('retains true missing dependency errors',()=>{
    expect(errors([metadata('astralvinery','1.2.0',{depends:{vinery:'1.1.4'}})])).toEqual(expect.arrayContaining([expect.objectContaining({code:'missing-dependency',dependencyId:'vinery'})]));
  });
  it('retains unsatisfiable version errors',()=>{
    const mods=[cloth('6.2.57'),cloth('6.5.116'),metadata('consumer','1',{depends:{'cloth-config2':'>=7'}})];
    expect(select(mods).status).toBe('incompatible');expect(errors(mods).some(issue=>issue.code==='dependency-version')).toBe(true);
  });
  it('retains breaks errors for required roots',()=>{
    expect(errors([metadata('one','1',{breaks:{two:'*'}}),metadata('two')]).some(issue=>issue.code==='incompatible')).toBe(true);
  });
  it('rejects two required providers whose aliases cannot coexist',()=>{
    const mods=[metadata('one','1',{provides:['shared']}),metadata('two','1',{provides:['shared']})];
    expect(select(mods).status).toBe('incompatible');expect(errors(mods).some(issue=>issue.code==='duplicate')).toBe(true);
  });
  it('does not report success after reaching the bounded search limit',()=>{
    const result=selectFabricCandidates([record(metadata('one'))],builtin,true,satisfiesVersion,{maxStates:0});
    expect(result.status).toBe('unknown');expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({severity:'warning',code:'fabric-resolution-unknown'})]));
  });
  it('reports unsupported dependency comparisons as unverified',()=>{
    expect(inspect([metadata('one','1',{depends:{two:'>release-candidate'}}),metadata('two','release-next')])).toEqual(expect.arrayContaining([expect.objectContaining({severity:'warning',code:'unknown-constraint'})]));
  });
});

describe('Fabric environment-disabled dependencies',()=>{
  it.each([0,1])('softens a matching nested client dependency for schema%s',schemaVersion=>{
    const mods=[metadata('create','1',{nested:[metadata('flywheel','0.6.10-39',{environment:'client'})]}),metadata('createdeco','1',{schemaVersion,depends:{flywheel:'*'}})];
    expect(errors(mods)).toEqual([]);expect(inspect(mods).some(issue=>issue.code==='environment-dependency')).toBe(true);
  });
  it('preserves client pack artifacts as environment evidence without selecting their code',()=>{
    const mods=[metadata('ctm','1.0.0',{environment:'client'}),metadata('chipped','2',{depends:{ctm:'*'}})];
    const result=select(mods);expect(result.selected.has('ctm')).toBe(false);expect(errors(mods)).toEqual([]);
    expect(result.issues.some(issue=>issue.code==='environment-filtered')).toBe(true);
  });
  it('retains strict standalone client-only rejection without the pack flag',()=>{
    const issues=checkCompatibility([record(metadata('ctm','1',{environment:'client'}))],{...server,preserveFabricClientArtifacts:false});
    expect(issues.some(issue=>issue.severity==='error'&&issue.code==='client-only')).toBe(true);
  });
  it('does not count a manually disabled artifact as environment evidence',()=>{
    const records=[record(metadata('ctm','1',{environment:'client',file:'ctm.jar.disabled'}),false),record(metadata('chipped','2',{depends:{ctm:'*'}}))];
    expect(checkCompatibility(records,server).some(issue=>issue.severity==='error'&&issue.code==='missing-dependency')).toBe(true);
  });
  it('does not soften an unmatched version',()=>{
    const mods=[metadata('clientlib','1',{environment:'client'}),metadata('consumer','1',{depends:{clientlib:'>=2'}})];
    expect(errors(mods).some(issue=>issue.code==='missing-dependency')).toBe(true);
  });
  it('does not soften when a non-disabled candidate for the ID is present',()=>{
    const mods=[metadata('clientlib','2',{environment:'client'}),metadata('clientlib','1'),metadata('consumer','1',{depends:{clientlib:'>=2'}})];
    expect(errors(mods).some(issue=>issue.code==='dependency-version')).toBe(true);
  });
  it.each([undefined,2])('does not soften unsupported or unknown schema%s',schemaVersion=>{
    const mods=[metadata('clientlib','1',{environment:'client'}),metadata('consumer','1',{schemaVersion,depends:{clientlib:'*'}})];
    expect(errors(mods).some(issue=>issue.code==='missing-dependency')).toBe(true);
  });
  it('does not discover grandchildren under an environment-disabled parent',()=>{
    const mods=[metadata('client','1',{environment:'client',nested:[metadata('hidden','1',{environment:'client'})]}),metadata('consumer','1',{depends:{hidden:'*'}})];
    expect(errors(mods).some(issue=>issue.code==='missing-dependency')).toBe(true);
  });
  it('does not treat a client mod’s provided aliases as environment-disabled IDs',()=>{
    const mods=[metadata('client','1',{environment:'client',provides:['alias']}),metadata('consumer','1',{depends:{alias:'*'}})];
    expect(errors(mods).some(issue=>issue.code==='missing-dependency')).toBe(true);
  });
  it('does not apply the pack flag to another loader',()=>{
    expect(checkCompatibility([record(metadata('client','1',{loader:'quilt',environment:'client'}))],{...server,kind:'quilt'}).some(issue=>issue.code==='client-only'&&issue.severity==='error')).toBe(true);
  });
});
