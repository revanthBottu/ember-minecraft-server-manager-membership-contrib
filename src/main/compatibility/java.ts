import type {ModRecord, ServerRecord} from '../../shared/types';
import {requiredJava} from '../runtime/java';
import {checkCompatibility, satisfiesVersion} from './check';
import {selectFabricCandidates} from './fabric-selection';

/** Reuses the resolved metadata graph, including selected nested libraries. */
export function selectJavaForMods(mods: ModRecord[], server: ServerRecord): number {
  const minimum=requiredJava(server.minecraftVersion,server.kind);
  const current=server.javaVersion??minimum;
  const supported=server.kind==='forge'&&minimum===8?[8]:[8,11,16,17,21,25];
  const candidates=[...new Set([current,...supported])].filter(major=>major>=minimum&&supported.includes(major));
  const javaErrors=(major:number)=>checkCompatibility(mods,{...server,javaVersion:major}).filter(issue=>issue.severity==='error'&&issue.dependencyId==='java');
  const compatible=candidates.filter(major=>javaErrors(major).length===0);
  // A newer Java may enable an optional nested optimization without sacrificing
  // any required mod. Prefer that fuller resolved set, keeping the current Java on ties.
  const score=(major:number)=>server.kind==='fabric'
    ? new Set(selectFabricCandidates(mods,{minecraft:server.minecraftVersion,java:String(major),fabricloader:server.loaderVersion??'unknown'},server.preserveFabricClientArtifacts===true,satisfiesVersion).selected.values()).size
    : 0;
  const selected=compatible.map(major=>({major,score:score(major)})).sort((a,b)=>b.score-a.score)[0]?.major;
  if(selected!==undefined)return selected;
  throw new Error(`No supported managed Java runtime satisfies this mod set. ${javaErrors(current).map(issue=>issue.message).join(' ')}`);
}
