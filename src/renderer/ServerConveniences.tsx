import { useEffect,useState } from 'react';
import { Check,Copy,Globe,RefreshCw,ShieldCheck,Square } from 'lucide-react';
import type { ServerDetail,ServerRecord } from '../shared/types';
import { useApp } from './context';
import { Badge,Button,CopyButton,ErrorBox,invoke,SectionTitle } from './ui';

export const connectionAddress=(host:string,port:number)=>`${host.includes(':')?`[${host.replace(/^\[|\]$/g,'')}]`:host}:${port}`;
export function connectionContext(bind:string|undefined,port:number,lanAddresses:string[]) {
  if(bind===undefined)return{kind:'unknown' as const,address:undefined,network:[] as string[]};
  const host=bind.trim().replace(/^\[|\]$/g,'');const lower=host.toLowerCase();
  const wildcard=['','*','0.0.0.0','::','0:0:0:0:0:0:0:0'].includes(lower);
  const loopback=lower==='localhost'||/^127\.\d+\.\d+\.\d+$/.test(lower)||['::1','0:0:0:0:0:0:0:1'].includes(lower)||/^::ffff:127\.\d+\.\d+\.\d+$/.test(lower);
  return{kind:wildcard?'network' as const:loopback?'local' as const:'specific' as const,address:connectionAddress(wildcard?'localhost':host,port),network:wildcard?[...new Set(lanAddresses)].filter(address=>!(['','*','0.0.0.0'].includes(lower)&&address.includes(':'))).map(address=>connectionAddress(address,port)):[]};
}
export function ConnectionPanel({detail}:{detail:ServerDetail}) {
  const app=useApp();const connection=connectionContext(detail.properties['server-ip'],detail.server.port,app.data.host.lanAddresses);
  const sharing=app.data.playit.servers.some(s=>s.serverId===detail.server.id && s.enabled);
  return <section className="panel connection-panel" aria-label="Your connection"><SectionTitle title="Your connection" caption="Use this address after the server is running."><Badge tone={connection.kind==='local'?'neutral':connection.kind==='unknown'?'amber':'accent'}>{connection.kind==='local'?(sharing?'Local bind':'Local only'):connection.kind==='network'?'Network enabled':connection.kind==='specific'?'Specific interface':'Bind unavailable'}</Badge></SectionTitle>
    <div className="server-address"><div><span>{connection.kind==='local'?'THIS COMPUTER':connection.kind==='network'?'ON THIS COMPUTER':'CONFIGURED ADDRESS'}</span><strong>{connection.address||'Check server configuration'}</strong></div>{connection.address?<CopyButton value={connection.address}><Copy size={16}/>Copy address</CopyButton>:<Button disabled icon={<Copy size={16}/>}>Copy address</Button>}</div>
    <div className="connection-info"><ShieldCheck size={18}/><p>{connection.kind==='local'?(sharing?'Use this address on your computer. Friends join through the separate playit.gg address.':'This bind accepts connections from this computer only. To enable LAN access, change the bind address in server settings.'):connection.kind==='network'?'This server is configured to listen on network interfaces. LAN connections also depend on your network and firewall.':connection.kind==='specific'?'Connections use the configured interface shown above. Network access depends on that address and your firewall.':'The server has not exposed a bind address. Check its networking settings before connecting.'} Ember never changes firewall rules or router settings.</p></div>
    {connection.kind==='network'?<div className="connection-lan"><span><Globe size={13}/>LAN addresses</span>{connection.network.length?connection.network.map(address=><div key={address}><code>{address}</code><CopyButton value={address}><Copy size={13}/>Copy LAN address</CopyButton></div>):<p>No LAN address is currently available on this computer.</p>}</div>:connection.kind==='local'?<div className="connection-lan unavailable"><span><Globe size={13}/>LAN access is disabled by this bind</span><Button disabled icon={<Copy size={13}/>} title="Change the server bind address to enable LAN access.">Copy LAN address</Button></div>:null}
  </section>;
}

export function ServerAutomation({server,reload,compact=false}:{server:ServerRecord;reload?:()=>void;compact?:boolean}) {
  const app=useApp();const [autoStart,setAutoStart]=useState(!!server.autoStart);const [autoRestart,setAutoRestart]=useState(!!server.autoRestart);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  useEffect(()=>{setAutoStart(!!server.autoStart);setAutoRestart(!!server.autoRestart);},[server.id,server.autoStart,server.autoRestart]);
  const save=async()=>{setBusy(true);setError('');try{await invoke('server.automation',{id:server.id,autoStart,autoRestart});await app.refresh();reload?.();app.notify('Server automation saved.');}catch(error){setError(error instanceof Error?error.message:String(error));}finally{setBusy(false);}};
  const content=<section className="panel settings-section server-automation" aria-label="Start and recovery"><SectionTitle title="Start & recovery" caption="Optional conveniences for this server. These preferences can be saved while it is online."/><ErrorBox error={error}/><div className="automation-options">
    <label className="switch-row"><div><strong>Start when Ember opens</strong><p>Start this instance automatically when you open the app.</p></div><span className="switch"><input type="checkbox" role="switch" aria-label="Start when Ember opens" checked={autoStart} onChange={event=>setAutoStart(event.target.checked)}/><span/></span></label>
    <label className="switch-row"><div><strong>Restart after a crash</strong><p>Try to recover if the server exits unexpectedly.</p></div><span className="switch"><input type="checkbox" role="switch" aria-label="Restart after a crash" checked={autoRestart} onChange={event=>setAutoRestart(event.target.checked)}/><span/></span></label>
  </div><p className="automation-note">Crash recovery allows at most 3 retries in 10 minutes, waiting 10, 30 and 60 seconds. Manual stops and closing Ember never trigger a restart.{server.kind!=='velocity'&&' Minecraft EULA acceptance is still required before starting.'}</p><Button type="button" icon={<Check size={15}/>} busy={busy} onClick={()=>void save()}>Save automation</Button></section>;
  return compact?<details className="automation-overview"><summary><span><RefreshCw size={16}/>Start & recovery</span><span>{server.autoStart?'Start with Ember':'Manual startup'} · {server.autoRestart?'Crash recovery on':'Crash recovery off'}</span></summary>{content}</details>:content;
}

export function RecoveryNotice({server}:{server:ServerRecord}) {
  const app=useApp();const recovery=server.recovery;
  if(!recovery||(!recovery.nextAttemptAt&&!recovery.paused&&!recovery.error))return null;
  return <div className="info-strip recovery-strip" role="status"><RefreshCw size={20}/><div><strong>{recovery.nextAttemptAt?'Automatic start scheduled':recovery.paused?'Automatic recovery paused':'Recovery needs attention'}</strong><span>{recovery.nextAttemptAt?`Next attempt at ${new Date(recovery.nextAttemptAt).toLocaleTimeString([], {hour:'numeric',minute:'2-digit',second:'2-digit'})}. `:''}{recovery.attempts} of 3 recovery attempts used in this window.{recovery.paused?' Review the console before starting again.':''}</span>{recovery.error&&<p>{recovery.error}</p>}</div>{recovery.nextAttemptAt&&<Button type="button" icon={<Square size={13}/>} onClick={()=>void app.serverAction(server,'stop')}>{server.status==='crashed'?'Cancel restart':'Cancel start'}</Button>}</div>;
}
