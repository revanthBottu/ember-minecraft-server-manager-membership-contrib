import type {ServerRecord} from '../shared/types';

interface Options {
  servers():ServerRecord[];
  get(id:string):ServerRecord|undefined;
  running(id:string):boolean;
  busy(id:string):boolean;
  start(id:string,valid:()=>boolean):Promise<void>;
  state(id:string,recovery:ServerRecord['recovery']):void;
  activity(title:string,detail:string,id:string):void;
}
const delays=[10_000,30_000,60_000];
const windowMs=10*60_000;
type Reason='startup'|'crash';

/** Opt-in process recovery. Never accepts a licence or runs arbitrary shell commands. */
export class ServerAutomation {
  private timers=new Map<string,ReturnType<typeof setTimeout>>();
  private generations=new Map<string,number>();
  private attempts=new Map<string,number[]>();
  private active=new Map<string,Promise<void>>();
  private cancelling=new Map<string,number>();
  private closed=false;
  constructor(private options:Options){}
  private eligible(server:ServerRecord|undefined,reason:Reason):server is ServerRecord {
    return !!server&&!!server.launch&&(server.kind==='velocity'||server.eulaAccepted)
      &&!['installing','failed','awaiting-eula','stopping'].includes(server.status)
      &&!server.recovery?.paused&&(reason==='startup'?!!server.autoStart:!!server.autoRestart);
  }
  private invalidate(id:string){const timer=this.timers.get(id);if(timer)clearTimeout(timer);this.timers.delete(id);const generation=(this.generations.get(id)??0)+1;this.generations.set(id,generation);return generation;}
  /** A manual lifecycle action invalidates pending work and waits for any already-started preflight. */
  async cancel(id:string,reset=true):Promise<void>{
    this.cancelling.set(id,(this.cancelling.get(id)??0)+1);
    try{
      this.invalidate(id);
      if(reset)this.attempts.delete(id);
      if(this.options.get(id))this.options.state(id,undefined);
      await this.active.get(id);
    }finally{
      this.invalidate(id);
      if(reset)this.attempts.delete(id);
      if(this.options.get(id))this.options.state(id,undefined);
      const remaining=(this.cancelling.get(id)??1)-1;
      if(remaining)this.cancelling.set(id,remaining);else this.cancelling.delete(id);
    }
  }
  startConfigured(){
    if(this.closed)return;
    let index=0;
    for(const server of this.options.servers()){
      if(server.recovery?.nextAttemptAt)this.options.state(server.id,{...server.recovery,nextAttemptAt:undefined});
      if(this.eligible(server,'startup')&&!this.options.running(server.id))this.schedule(server.id,'startup',2000+index++*5000);
    }
  }
  crashed(id:string,error?:string){
    if(this.closed||this.cancelling.has(id))return;
    const server=this.options.get(id);if(!this.eligible(server,'crash'))return;
    const recent=(this.attempts.get(id)??[]).filter(time=>Date.now()-time<windowMs);
    this.attempts.set(id,recent);
    if(recent.length>=delays.length){
      this.invalidate(id);this.options.state(id,{attempts:recent.length,paused:true,error:'Automatic recovery paused after three restart attempts in ten minutes. Review the logs, then start manually.'});
      this.options.activity('Crash recovery paused',`${server.name}: repeated failures need attention.`,id);return;
    }
    this.schedule(id,'crash',delays[recent.length],error);
  }
  private schedule(id:string,reason:Reason,delay:number,error?:string){
    if(this.closed)return;
    const generation=this.invalidate(id);
    const valid=()=>!this.closed&&this.generations.get(id)===generation&&this.eligible(this.options.get(id),reason);
    const next=Date.now()+delay;
    this.options.state(id,{attempts:this.attempts.get(id)?.length??0,nextAttemptAt:new Date(next).toISOString(),error});
    const timer=setTimeout(()=>{
      this.timers.delete(id);
      if(!valid())return;
      if(this.options.running(id)){this.options.state(id,undefined);return;}
      if(this.options.busy(id)) {this.schedule(id,reason,1000,error);return;}
      if(reason==='crash')this.attempts.set(id,[...(this.attempts.get(id)??[]).filter(time=>Date.now()-time<windowMs),Date.now()]);
      this.options.state(id,{attempts:this.attempts.get(id)?.length??0});
      const name=this.options.get(id)!.name;
      this.options.activity(reason==='startup'?'Starting configured server':'Recovering crashed server',name,id);
      const work=(async()=>{
        try{if(valid())await this.options.start(id,valid);}
        catch(failure){
          if(valid()){
            if(reason==='startup'&&!this.options.get(id)?.autoRestart)this.options.state(id,{attempts:0,paused:true,error:`Automatic start failed: ${(failure as Error).message}`});
            else this.crashed(id,(failure as Error).message);
          }
        }
      })().finally(()=>{if(this.active.get(id)===work)this.active.delete(id);});
      this.active.set(id,work);
    },delay);timer.unref();this.timers.set(id,timer);
  }
  async shutdown(){
    this.closed=true;
    for(const id of [...this.timers.keys()]){this.invalidate(id);const server=this.options.get(id);if(server?.recovery?.nextAttemptAt)this.options.state(id,{...server.recovery,nextAttemptAt:undefined});}
    for(const id of this.active.keys())this.invalidate(id);
    await Promise.allSettled([...this.active.values()]);
  }
}
