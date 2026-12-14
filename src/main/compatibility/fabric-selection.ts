import type { CompatibilityIssue, ModMetadata, ModRecord } from '../../shared/types';

type Range = string | string[];
type VersionMatcher = (version:string,range:Range)=>boolean|undefined;
interface Candidate { metadata:ModMetadata; root:boolean; parents:Set<Candidate>; labels:string[]; labelSet:Set<string>; index:number; depth:number; }
interface Limits { maxCandidates:number; maxStates:number; maxWork:number; }
type SolveResult = { status:'resolved'; state:Int8Array } | { status:'incompatible'|'unknown' };
export interface FabricSelection {
  selected:Map<string,ModMetadata>;
  issues:CompatibilityIssue[];
  status:'resolved'|'incompatible'|'unknown';
  canSoften:(mod:ModMetadata,id:string,range:Range)=>boolean|undefined;
  certain:Set<ModMetadata>;
  availableIds:Set<string>;
}

// Fabric prioritizes roots, then newer versions; version components are not limited to three.
function compareVersions(a:string,b:string):number {
  const pattern=/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]*))?(?:\+.*)?$/;
  const av=a.match(pattern),bv=b.match(pattern);
  if(!av||!bv)return a<b?-1:a>b?1:0;
  const an=av[1].split('.').map(BigInt),bn=bv[1].split('.').map(BigInt);
  for(let i=0;i<Math.max(an.length,bn.length);i++){const left=an[i]??0n,right=bn[i]??0n;if(left!==right)return left<right?-1:1;}
  if(av[2]===undefined||bv[2]===undefined)return av[2]===bv[2]?0:av[2]===undefined?1:-1;
  const ap=av[2].split('.'),bp=bv[2].split('.');
  for(let i=0;i<Math.max(ap.length,bp.length);i++){
    if(ap[i]===undefined||bp[i]===undefined)return ap[i]===bp[i]?0:ap[i]===undefined?-1:1;
    if(ap[i]===bp[i])continue;
    const numericA=/^\d+$/.test(ap[i]),numericB=/^\d+$/.test(bp[i]);
    if(numericA&&numericB)return BigInt(ap[i])<BigInt(bp[i])?-1:1;
    if(numericA!==numericB)return numericA?-1:1;
    return ap[i]<bp[i]?-1:1;
  }
  return 0;
}

/** Metadata-only, bounded candidate resolution. It never loads or modifies JARs. */
export function selectFabricCandidates(
  mods:ModRecord[],builtin:Record<string,string>,preserveClientArtifacts:boolean,match:VersionMatcher,
  overrides:Partial<Limits>={},loaderLibraries:ModMetadata[]=[],
):FabricSelection {
  const limits:Limits={maxCandidates:4096,maxStates:20000,maxWork:12_000_000,...overrides};
  const issues:CompatibilityIssue[]=[];
  const candidates:Candidate[]=[];
  const environmentDisabled=new Map<string,ModMetadata[]>();
  let unsupported=false,visited=0;
  const visit=(metadata:ModMetadata,parent?:Candidate,depth=0)=>{
    if(++visited>limits.maxCandidates||depth>32||metadata.provides.length>256){unsupported=true;return;}
    if(metadata.environment==='client'){
      if(depth===0&&!(metadata.loader==='fabric'&&preserveClientArtifacts)){
        issues.push({severity:'error',code:'client-only',modId:metadata.id,message:`${metadata.name} is client-only and cannot run on a dedicated server.`});
      }else if(metadata.loader==='fabric'){
        environmentDisabled.set(metadata.id,[...(environmentDisabled.get(metadata.id)||[]),metadata]);
        if(depth===0)issues.push({severity:'info',code:'environment-filtered',modId:metadata.id,message:`${metadata.name} is retained for this pack. Fabric excludes its client-only code on a dedicated server.`});
      }
      // Fabric does not discover children of an environment-disabled parent.
      return;
    }
    const labelSet=new Set([metadata.id,...metadata.provides]);
    const candidate:Candidate={metadata,root:depth===0,parents:new Set(parent?[parent]:[]),labels:[...labelSet],labelSet,index:0,depth};
    if(metadata.loader==='fabric'&&metadata.schemaVersion!==undefined&&metadata.schemaVersion!==0&&metadata.schemaVersion!==1)unsupported=true;
    candidates.push(candidate);
    for(const nested of metadata.nested||[])visit(nested,candidate,depth+1);
  };
  for(const record of mods){
    if(!record.enabled||record.file.endsWith('.disabled'))continue;
    if(record.metadata)visit(record.metadata);
    else issues.push({severity:'warning',code:'unknown-metadata',modId:record.id,message:`${record.name}: compatibility metadata is unavailable.`});
  }
  // The actual Fabric loader is always present. Its declared children are
  // optional nested providers whose parent does not need a solver variable.
  for(const library of loaderLibraries)visit(library,undefined,1);
  candidates.sort((a,b)=>Number(b.root)-Number(a.root)||a.metadata.id.localeCompare(b.metadata.id)||compareVersions(b.metadata.version,a.metadata.version)||a.depth-b.depth||a.metadata.file.localeCompare(b.metadata.file));
  // Bring newer overlapping providers ahead without crossing the root/nested boundary.
  // The hard constraints below still decide whether any preferred provider can be selected.
  let orderingWork=0;
  ordering:for(let index=1;index<candidates.length;index++){
    const candidate=candidates[index];let before=index;
    for(let previous=index-1;previous>=0;previous--){
      const other=candidates[previous];if(other.root!==candidate.root)break;
      if(other.metadata.id===candidate.metadata.id)break;
      orderingWork+=candidate.labels.length;
      if(orderingWork>limits.maxWork){unsupported=true;break ordering;}
      if(candidate.labels.some(label=>other.labelSet.has(label))&&compareVersions(candidate.metadata.version,other.metadata.version)>0)before=previous;
    }
    if(before!==index){candidates.splice(index,1);candidates.splice(before,0,candidate);}
  }
  candidates.forEach((candidate,index)=>{candidate.index=index;});
  const providers=new Map<string,Candidate[]>();
  const required=new Set<string>();
  for(const candidate of candidates)for(const id of candidate.labels){
    providers.set(id,[...(providers.get(id)||[]),candidate]);
    if(candidate.root)required.add(id);
  }
  const canSoften=(mod:ModMetadata,id:string,range:Range):boolean|undefined=>{
    // Fabric 0.18.4 ModResolver lines55–74: only schema0/1, only positive dependencies,
    // only if no active candidate exists, and a physically present excluded version matches.
    if(mod.loader!=='fabric'||!(mod.schemaVersion===0||mod.schemaVersion===1)||providers.has(id))return false;
    const matches=(environmentDisabled.get(id)||[]).map(candidate=>match(candidate.version,range));
    return matches.includes(true)?true:matches.includes(undefined)?undefined:false;
  };
  const structural:number[][]=[];
  const dependencies:number[][]=[];
  const groups=[...providers.values()].map(group=>group.map(candidate=>candidate.index));
  for(const id of required)structural.push(providers.get(id)!.map(candidate=>candidate.index+1));
  for(const candidate of candidates){
    const negative=-candidate.index-1;
    if(candidate.parents.size)structural.push([negative,...[...candidate.parents].map(parent=>parent.index+1)]);
    if(candidate.labels.some(id=>Object.hasOwn(builtin,id)))structural.push([negative]);
    for(const [id,range]of Object.entries(candidate.metadata.depends)){
      if(Object.hasOwn(builtin,id)){
        if(match(builtin[id],range)===false)dependencies.push([negative]);
      }else if(canSoften(candidate.metadata,id,range)!==false){
        // Unknown range support remains visibly unverified during the final metadata checks.
      }else dependencies.push([negative,...(providers.get(id)||[]).filter(other=>match(other.metadata.version,range)!==false).map(other=>other.index+1)]);
    }
    for(const [id,range]of Object.entries(candidate.metadata.breaks)){
      if(Object.hasOwn(builtin,id)){
        if(match(builtin[id],range)===true)dependencies.push([negative]);
      }else for(const other of providers.get(id)||[])if(match(other.metadata.version,range)===true)dependencies.push([negative,-other.index-1]);
    }
    if(structural.length+dependencies.length>100_000){unsupported=true;break;}
  }
  const solve=(clauses:number[][]):SolveResult=>{
    let states=0,work=0;
    const pending=[new Int8Array(candidates.length).fill(-1)];
    while(pending.length){
      if(++states>limits.maxStates)return{status:'unknown'};
      const state=pending.pop()!;let conflict=false,changed=true;
      while(changed&&!conflict){
        changed=false;
        for(const group of groups){
          let selected=-1;
          for(const index of group){
            if(++work>limits.maxWork)return{status:'unknown'};
            if(state[index]===1){if(selected!==-1&&selected!==index){conflict=true;break;}selected=index;}
          }
          if(conflict)break;
          if(selected!==-1)for(const index of group)if(index!==selected&&state[index]===-1){state[index]=0;changed=true;}
        }
        if(conflict)break;
        for(const clause of clauses){
          let satisfied=false,unknown=0,last=0;
          for(const literal of clause){
            if(++work>limits.maxWork)return{status:'unknown'};
            const value=state[Math.abs(literal)-1];
            if(value===-1){unknown++;last=literal;}
            else if((value===1)===(literal>0)){satisfied=true;break;}
          }
          if(satisfied)continue;
          if(!unknown){conflict=true;break;}
          if(unknown===1){state[Math.abs(last)-1]=last>0?1:0;changed=true;}
        }
      }
      if(conflict)continue;
      const next=state.indexOf(-1);
      if(next===-1)return{status:'resolved',state};
      const excluded=state.slice();excluded[next]=0;pending.push(excluded);
      state[next]=1;pending.push(state);
    }
    return{status:'incompatible'};
  };
  let resolution:SolveResult=unsupported?{status:'unknown'}:solve([...structural,...dependencies]);
  const status=resolution.status;
  if(status!=='resolved')resolution=solve(structural);
  const structuralConflict=resolution.status==='incompatible';
  const chosen=new Set<Candidate>();
  if(resolution.status==='resolved'){const state=resolution.state;candidates.forEach(candidate=>{if(state[candidate.index]===1)chosen.add(candidate);});}
  else{
    // Diagnostic fallback only; never claim a compatibility result after hitting a limit.
    const occupied=new Set<string>();
    for(const candidate of candidates){
      if(candidate.labels.some(id=>occupied.has(id)))continue;
      if(candidate.parents.size&&![...candidate.parents].some(parent=>chosen.has(parent)))continue;
      chosen.add(candidate);candidate.labels.forEach(id=>occupied.add(id));
    }
  }
  const selected=new Map<string,ModMetadata>();
  for(const candidate of chosen)for(const id of candidate.labels)selected.set(id,candidate.metadata);
  const certain=new Set<ModMetadata>();
  for(const id of required){const options=providers.get(id)!;if(options.length===1)certain.add(options[0].metadata);}
  if(status==='unknown')issues.push({severity:'warning',code:'fabric-resolution-unknown',message:'Fabric candidate resolution exceeded inspection limits or contains unsupported metadata. The selected versions are unverified; a runtime check is required.'});
  else if(status==='incompatible'&&structuralConflict)issues.push({severity:'error',code:'duplicate',message:'Fabric cannot select a consistent set of the required mod IDs and provided aliases. Remove or replace the conflicting alternatives.'});
  return{selected,issues,status,canSoften,certain,availableIds:new Set(providers.keys())};
}
