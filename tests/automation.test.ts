import {afterEach,beforeEach,describe,expect,it,vi,type Mock} from 'vitest';
import {ServerAutomation} from '../src/main/automation';
import type {ServerRecord} from '../src/shared/types';

const base=(id='one'):ServerRecord=>({id,name:id,kind:'vanilla',minecraftVersion:'1.21.1',directory:'/fixture/'+id,status:'crashed',port:25565,minMemory:256,maxMemory:1024,eulaAccepted:true,createdAt:new Date().toISOString(),runtimeVerified:true,jvmArgs:[],launch:{javaPath:'/fixture/java',cwd:'/fixture/'+id,args:['-jar','server.jar']}});
let automation:ServerAutomation,servers:Map<string,ServerRecord>,busy:boolean,running:boolean;
let start:Mock<(id:string,valid:()=>boolean)=>Promise<void>>,activity:Mock<(title:string,detail:string,id:string)=>void>;
beforeEach(()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-13T22:00:00Z'));servers=new Map([['one',base()]]);busy=false;running=false;
  start=vi.fn(async(_id:string,_valid:()=>boolean)=>{});activity=vi.fn<(title:string,detail:string,id:string)=>void>();
  automation=new ServerAutomation({servers:()=>[...servers.values()],get:id=>servers.get(id),busy:()=>busy,running:()=>running,start:(...args)=>start(...args),state:(id,recovery)=>{const server=servers.get(id);if(server)servers.set(id,{...server,recovery});},activity});
});
afterEach(async()=>{await automation.shutdown();vi.useRealTimers();});
const update=(patch:Partial<ServerRecord>,id='one')=>servers.set(id,{...servers.get(id)!,...patch});
const state=()=>servers.get('one')!.recovery;

describe('opt-in server automation',()=>{
  it('does nothing by default and never accepts an EULA or repairs an incomplete install',async()=>{
    automation.startConfigured();automation.crashed('one');await vi.advanceTimersByTimeAsync(120_000);expect(start).not.toHaveBeenCalled();
    for(const patch of [{eulaAccepted:false},{launch:undefined},{status:'failed' as const},{status:'installing' as const},{status:'awaiting-eula' as const}]){
      servers.set('one',{...base(),autoStart:true,autoRestart:true,...patch});automation.startConfigured();automation.crashed('one');await vi.advanceTimersByTimeAsync(120_000);
    }
    expect(start).not.toHaveBeenCalled();expect(servers.get('one')!.eulaAccepted).toBe(true);
  });
  it('starts explicitly configured instances in stages and permits an independent proxy without EULA',async()=>{
    update({autoStart:true,status:'stopped'});servers.set('two',{...base('two'),autoStart:true,kind:'velocity',eulaAccepted:false,status:'stopped'});
    automation.startConfigured();expect(state()?.nextAttemptAt).toBe('2026-12-13T22:00:02.000Z');
    await vi.advanceTimersByTimeAsync(1999);expect(start).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(1);expect(start.mock.calls.map(call=>call[0])).toEqual(['one']);
    await vi.advanceTimersByTimeAsync(5000);expect(start.mock.calls.map(call=>call[0])).toEqual(['one','two']);expect(start.mock.calls[1][1]()).toBe(true);
  });
  it('backs off three actual restart attempts and then pauses a crash loop until manual intervention',async()=>{
    update({autoRestart:true});
    for(const [index,delay] of [10_000,30_000,60_000].entries()){
      automation.crashed('one','exit code 1');await vi.advanceTimersByTimeAsync(delay-1);expect(start).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);expect(start).toHaveBeenCalledTimes(index+1);expect(state()?.attempts).toBe(index+1);
    }
    automation.crashed('one');expect(state()).toMatchObject({attempts:3,paused:true});await vi.advanceTimersByTimeAsync(3600_000);expect(start).toHaveBeenCalledTimes(3);
    await automation.cancel('one');expect(state()).toBeUndefined();automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);expect(start).toHaveBeenCalledTimes(4);
  });
  it('uses a rolling ten-minute attempt window',async()=>{
    update({autoRestart:true});automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);expect(state()?.attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(600_001);automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);expect(state()?.attempts).toBe(1);expect(start).toHaveBeenCalledTimes(2);
  });
  it('defers during a backup or mod transaction without consuming restart attempts',async()=>{
    update({autoRestart:true});busy=true;automation.crashed('one');await vi.advanceTimersByTimeAsync(15_000);expect(start).not.toHaveBeenCalled();expect(state()?.attempts).toBe(0);
    busy=false;await vi.advanceTimersByTimeAsync(1000);expect(start).toHaveBeenCalledOnce();expect(state()?.attempts).toBe(1);
  });
  it('cancels a pending retry for manual Stop without a later start',async()=>{
    update({autoRestart:true});automation.crashed('one');await automation.cancel('one');await vi.advanceTimersByTimeAsync(120_000);expect(start).not.toHaveBeenCalled();expect(state()).toBeUndefined();
  });
  it('waits for an in-flight start to finish and invalidates its guard before a manual lifecycle action proceeds',async()=>{
    update({autoRestart:true});let release!:()=>void;start.mockImplementation(async(_id:string,valid:()=>boolean)=>{await new Promise<void>(resolve=>{release=resolve;});expect(valid()).toBe(false);});
    automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);let cancelled=false;const cancel=automation.cancel('one').then(()=>{cancelled=true;});
    await Promise.resolve();expect(cancelled).toBe(false);release();await cancel;expect(cancelled).toBe(true);await vi.advanceTimersByTimeAsync(120_000);expect(start).toHaveBeenCalledOnce();
  });
  it('handles failed start preflights using the same bounded retry budget',async()=>{
    update({autoRestart:true});start.mockRejectedValue(new Error('The chosen port is already in use.'));automation.crashed('one');
    await vi.advanceTimersByTimeAsync(100_000);expect(start).toHaveBeenCalledTimes(3);expect(state()).toMatchObject({paused:true,attempts:3});
  });
  it('suppresses a crash reported during cancellation of an in-flight start',async()=>{
    update({autoRestart:true});let release!:()=>void;start.mockImplementation(async()=>{await new Promise<void>(resolve=>{release=resolve;});});
    automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);
    const cancel=automation.cancel('one');automation.crashed('one','late child exit');await vi.advanceTimersByTimeAsync(20_000);expect(start).toHaveBeenCalledOnce();
    release();await cancel;await vi.advanceTimersByTimeAsync(120_000);expect(start).toHaveBeenCalledOnce();expect(state()).toBeUndefined();
  });
  it('does not duplicate recovery if a crashing start already scheduled the next attempt',async()=>{
    update({autoRestart:true});start.mockImplementation(async()=>{automation.crashed('one','child exited');throw new Error('spawn failed');});
    automation.crashed('one');await vi.advanceTimersByTimeAsync(10_000);expect(start).toHaveBeenCalledOnce();expect(state()?.nextAttemptAt).toBe('2026-12-13T22:00:40.000Z');
    await vi.advanceTimersByTimeAsync(30_000);expect(start).toHaveBeenCalledTimes(2);expect(state()?.nextAttemptAt).toBe('2026-12-13T22:01:40.000Z');
  });
  it('does not start a removed, disabled or already-running server from a stale timer',async()=>{
    update({autoRestart:true});automation.crashed('one');update({autoRestart:false});await vi.advanceTimersByTimeAsync(10_000);expect(start).not.toHaveBeenCalled();
    update({autoRestart:true});automation.crashed('one');running=true;await vi.advanceTimersByTimeAsync(10_000);expect(start).not.toHaveBeenCalled();
    running=false;automation.crashed('one');servers.delete('one');await vi.advanceTimersByTimeAsync(10_000);expect(start).not.toHaveBeenCalled();
  });
  it('keeps a persistent crash-loop pause across application restart and clears stale countdowns',async()=>{
    update({autoStart:true,autoRestart:true,recovery:{attempts:3,paused:true,nextAttemptAt:'2026-12-12T00:00:00Z'}});automation.startConfigured();
    expect(state()).toMatchObject({paused:true});expect(state()?.nextAttemptAt).toBeUndefined();await vi.advanceTimersByTimeAsync(120_000);expect(start).not.toHaveBeenCalled();
  });
  it('cancels all pending starts during application shutdown',async()=>{
    update({autoStart:true,autoRestart:true});automation.startConfigured();await automation.shutdown();await vi.advanceTimersByTimeAsync(120_000);expect(start).not.toHaveBeenCalled();expect(state()?.nextAttemptAt).toBeUndefined();
    automation.crashed('one');automation.startConfigured();await vi.advanceTimersByTimeAsync(120_000);expect(start).not.toHaveBeenCalled();
  });
});
