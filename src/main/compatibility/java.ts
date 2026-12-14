import type {ModMetadata, ModRecord, ServerRecord} from '../../shared/types';
import {requiredJava} from '../runtime/java';
import {checkCompatibility, satisfiesVersion} from './check';
import {selectFabricCandidates} from './fabric-selection';

/** Reuses the resolved metadata graph, including selected nested libraries. */
export function selectJavaForMods(mods: ModRecord[], server: ServerRecord, loaderLibraries:ModMetadata[]=[]): number {
  const minimum=requiredJava(server.minecraftVersion,server.kind);
  const current=server.javaVersion??minimum;
  // Fabric Loader 0.16.13 still packages ASM 9.7.1, which cannot parse
  // Java 25 class files. An optional nested optimization must not break startup.
  const oldFabric=server.kind==='fabric'&&!!server.loaderVersion&&satisfiesVersion(server.loaderVersion,'<0.16.14')===true;
  const supported=server.kind==='forge'&&minimum===8?[8]:oldFabric?[8,11,16,17,21]:[8,11,16,17,21,25];
  const candidates=[...new Set([current,...supported])].filter(major=>major>=minimum&&supported.includes(major));
  const javaErrors=(major:number)=>checkCompatibility(mods,{...server,javaVersion:major},loaderLibraries).filter(issue=>issue.severity==='error'&&issue.dependencyId==='java');
  const compatible=candidates.filter(major=>javaErrors(major).length===0);
  // A newer Java may enable an optional nested optimization without sacrificing
  // any required mod. Prefer that fuller resolved set, keeping the current Java on ties.
  const score=(major:number)=>server.kind==='fabric'
    ? new Set(selectFabricCandidates(mods,{minecraft:server.minecraftVersion,java:String(major),fabricloader:server.loaderVersion??'unknown'},server.preserveFabricClientArtifacts===true,satisfiesVersion,{},loaderLibraries).selected.values()).size
    : 0;
  const selected=compatible.map(major=>({major,score:score(major)})).sort((a,b)=>b.score-a.score)[0]?.major;
  if(selected!==undefined)return selected;
  const hint=oldFabric?' This Fabric Loader cannot run on Java 25. Choose a compatible pack release using Fabric Loader 0.16.14 or newer.':'';
  throw new Error(`No supported managed Java runtime satisfies this mod set.${hint} ${javaErrors(current).map(issue=>issue.message).join(' ')}`);
}
