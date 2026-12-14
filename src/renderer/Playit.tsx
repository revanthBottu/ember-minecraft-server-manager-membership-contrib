import { useEffect, useId, useState } from 'react';
import { ExternalLink, Globe, LoaderCircle, Lock, Play, Plus, RefreshCw, ShieldCheck, Trash2, Unplug } from 'lucide-react';
import type { PlayitServerStatus, PlayitStatus, PlayitTunnelSlot, ServerRecord } from '../shared/types';
import { useApp } from './context';
import { Badge, Button, CopyButton, invoke, Modal } from './ui';

function usePlayit() {
  const { data, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const status = data.playit;
  useEffect(() => setError(''), [status.state]);

  async function run(action: () => Promise<PlayitStatus>, failure?: string) {
    setBusy(true);
    setError('');
    try {
      await action();
      await refresh();
    } catch {
      // Opening a browser can throw an OS error that contains the private claim link.
      setError(failure || 'Ember couldn’t complete the playit.gg request. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return { status, busy, error, run };
}
type PlayitControls = ReturnType<typeof usePlayit>;

function Switch({ name, hint, checked, disabled, onChange }: {
  name: string; hint: string; checked: boolean; disabled: boolean; onChange(value: boolean): void;
}) {
  const hintId = useId();
  return <label className="playit-switch">
    <span className="switch">
      <input type="checkbox" role="switch" aria-label={name} aria-describedby={hintId}
        checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span />
    </span>
    <span><strong>{name}</strong><small id={hintId}>{hint}</small></span>
  </label>;
}

function SetupActions({ controls, settings = false, disabled = false, retry = false }: {
  controls: PlayitControls; settings?: boolean; disabled?: boolean; retry?: boolean;
}) {
  const app = useApp();
  const { status, busy, run } = controls;
  const installing = status.state === 'installing';
  const claiming = status.state === 'claiming';
  const blocked = disabled || busy || status.poolBusy;
  const needsRetry = retry || status.state === 'error';
  async function disconnect() {
    const confirmed = await app.confirm('Disconnect playit.gg?',
      'Ember will close all public connections, turn off sharing for every server and forget this link. Your servers will keep running locally. Manage any remaining tunnels on playit.gg.', true);
    if (confirmed) await run(() => invoke('playit.disconnect', undefined));
  }
  if (status.linked && !settings && !needsRetry) return null;
  return <div className="playit-actions">
    {installing || claiming ? <>
      <span role="status"><LoaderCircle className="spin" size={14} />
        {installing ? 'Installing the playit.gg agent…' : 'Approve Ember in your browser.'}
      </span>
      {claiming && <Button type="button" disabled={blocked} icon={<ExternalLink size={14} />}
        onClick={() => void run(() => invoke('playit.reopen', undefined))}>Reopen browser</Button>}
      <Button type="button" variant="ghost" disabled={blocked}
        onClick={() => void run(() => invoke('playit.cancel', undefined))}>Cancel setup</Button>
    </> : !status.linked ?
      <Button type="button" busy={busy} disabled={disabled} variant={settings ? 'primary' : 'secondary'}
        icon={<ExternalLink size={14} />} onClick={() => void run(() => invoke('playit.setup', undefined))}>
        Set up playit.gg
      </Button>
      : <>
        {needsRetry && <Button type="button" disabled={blocked} icon={<RefreshCw size={14} />}
          onClick={() => void run(() => invoke('playit.retry', undefined))}>Retry connection</Button>}
        <Button type="button" disabled={blocked} icon={<ExternalLink size={14} />}
          onClick={() => void run(() => invoke('playit.manage', undefined))}>Manage on playit.gg</Button>
        {settings && <Button type="button" disabled={blocked} variant="ghost" icon={<Unplug size={14} />}
          onClick={() => void disconnect()}>Disconnect playit.gg</Button>}
      </>}
  </div>;
}

export function PlayitSettings() {
  const controls = usePlayit();
  const { status, busy, error, run } = controls;
  const setup = status.state === 'claiming' || status.state === 'installing';
  return <section className="panel settings-section playit-settings" aria-label="playit.gg">
    <div className="playit-heading">
      <span className="playit-emblem"><Globe size={21} /></span>
      <div><h2>playit.gg</h2><p>Give friends a public Minecraft address without port forwarding.</p></div>
      <Badge tone={status.state === 'error' ? 'red' : status.agent === 'online' ? 'green' : status.linked ? 'amber' : 'neutral'}>
        {status.state === 'error' ? status.linked ? 'Agent offline' : 'Needs attention'
          : status.agent === 'online' ? 'Agent online' : status.linked ? 'Connecting agent…' : setup ? 'Setting up' : 'Not linked'}
      </Badge>
    </div>
    {status.linked && !status.error && <p role="status">{status.agent === 'online'
      ? 'The agent is connected. Only servers with public sharing turned on can receive players through playit.gg.'
      : 'Account linked. Keep Ember open while the agent connects. You can leave your server stopped.'}</p>}
    {!status.linked && !setup && <p>Ember installs the local agent and opens your browser for approval. Players only need Minecraft.</p>}
    <PendingShares status={status} />
    <SetupActions controls={controls} settings />
    {(error || status.error) && <p role="alert">{error || status.error}</p>}
    {status.linked && <TunnelPool controls={controls} />}
    <Switch name="Automatically share new servers" checked={status.autoShareNew}
      disabled={!status.linked || busy}
      hint={status.linked
        ? 'Preselect public access for new servers and catalog packs. You can change it during setup. Existing servers and imports stay as they are.'
        : 'Link playit.gg first to set the default for new servers.'}
      onChange={autoShareNew => void run(() => invoke('playit.defaults', { autoShareNew }))} />
  </section>;
}

const freePortLimit = 4;
const freeSlot = (slot: PlayitTunnelSlot) => slot.state === 'available' && !slot.serverId;
const capacity = (status: PlayitStatus) => Math.max(0, freePortLimit - status.otherPorts);

type TunnelChoice = { selected: string; preferred?: string; choose(id: string): void };

function TunnelRow({ slot, controls, choice }: {
  slot: PlayitTunnelSlot; controls: PlayitControls; choice?: TunnelChoice;
}) {
  const app = useApp();
  const detailsId = useId();
  const { status, busy, run } = controls;
  const owner = app.data.servers.find(s => s.id === slot.serverId);
  const share = status.servers.find(s => s.serverId === slot.serverId);
  const available = freeSlot(slot);
  const failed = slot.state === 'error';
  const pending = slot.state === 'pending';
  const canRelease = !slot.serverId && (available || failed);
  const address = (available || slot.state === 'in-use') && slot.address;
  const canCopy = available || (share?.address === address && sharingStatus(status, share, owner).ready);
  const title = `Tunnel ${slot.number}`;
  const state = failed ? 'Needs attention' : pending ? 'Pending' : available ? 'Available' : 'In use';
  async function release() {
    const confirmed = slot.imported ? await app.confirm(`Remove tunnel ${slot.number} from Ember?`,
      'This removes the address from automatic selection and clears its saved server preferences. The tunnel stays on your playit.gg account.') : await app.confirm(`Release tunnel ${slot.number}?`,
      `This permanently removes ${address || 'this tunnel'} from playit.gg. The address may be lost forever. Keep the tunnel if you want to reuse it for another server.`, true);
    if (!confirmed) return;
    await run(() => invoke('playit.releaseSlot', { slotId: slot.id }),
      'Ember couldn’t confirm the release. Check that the tunnel is unused and try again.');
  }
  const details = <span className="tunnel-details" id={detailsId}>
    <span className="tunnel-title">
      <strong>{title}</strong>
      <Badge tone={failed ? 'red' : pending ? 'amber' : available ? 'green' : 'neutral'}>{state}</Badge>
      {choice?.preferred === slot.id && <span>Last used</span>}
      {slot.imported && <span>Imported</span>}
    </span>
    {address && <code>{address}</code>}
    {slot.serverId && <small>{owner?.name || 'Another server'}{slot.port && ` · Local port ${slot.port}`}</small>}
    {slot.error && <small className="text-red">{slot.error}</small>}
  </span>;
  return <div className="tunnel-row">
    {choice ? <label>
      <input type="radio" name="tunnel" value={slot.id} aria-label={title} aria-describedby={detailsId}
        disabled={!available || status.poolBusy || busy} checked={choice.selected === slot.id}
        onChange={() => choice.choose(slot.id)} />
      {details}
    </label> : details}
    {address && canCopy && <CopyButton value={address} label={`Copy address for tunnel ${slot.number}`} caption="Copy IP" />}
    {!choice && canRelease && <Button type="button" variant="ghost" aria-label={slot.imported ? `Remove tunnel ${slot.number} from Ember` : `Release tunnel ${slot.number}`}
      disabled={busy || status.poolBusy} icon={slot.imported ? <Unplug size={13} /> : <Trash2 size={13} />} onClick={() => void release()}>{slot.imported ? 'Remove' : 'Release'}</Button>}
  </div>;
}

function TunnelPool({ controls, choice }: { controls: PlayitControls; choice?: TunnelChoice }) {
  const app = useApp();
  const { status, busy, run } = controls;
  const { slots, poolBusy, poolError, otherPorts, importable = [] } = status;
  async function addExisting(candidateId:string,address:string) {
    if(!await app.confirm('Use this tunnel in Ember?',
      `Ember can assign ${address} to a server when you choose Automatic or select the tunnel. Anyone who knows the address can try to join. The address stays on your playit.gg account.`)) return;
    await run(()=>invoke('playit.importSlot',{candidateId}), 'That tunnel is no longer available. Refresh and try again.');
  }
  const available = slots.filter(freeSlot).length;
  const limit = capacity(status);
  const retry = poolError || slots.some(s => s.state === 'error') || (choice && (status.state === 'error' || controls.error));
  return <section className="tunnel-pool" aria-label="Reusable tunnels">
    <div className="tunnel-heading">
      <div>
        <h3>Reusable tunnels</h3>
        <p role="status">{poolBusy ? 'Updating tunnels…' : `${available} available · ${slots.length} of ${limit} slots`}</p>
      </div>
      {retry && <Button type="button" disabled={busy || poolBusy} icon={<RefreshCw size={13} />}
        onClick={() => void run(() => invoke('playit.retry', undefined))}>Retry tunnels</Button>}
      {slots.length < limit && <Button type="button" disabled={busy || poolBusy} icon={<Plus size={15} />}
        onClick={() => void run(() => invoke('playit.reserve', undefined))}>Reserve up to {freePortLimit}</Button>}
    </div>
    {otherPorts > 0 && <p>{otherPorts} of {freePortLimit} free ports in use outside this pool.</p>}
    {(!choice || !slots.length) && limit > 0 && <p>
      Reserve public addresses on playit.gg and choose one at startup. Stopping a server makes its tunnel available again.
    </p>}
    {(slots.length > 0 || importable.length > 0) && <div className="tunnel-list">
      {slots.map(slot => <TunnelRow key={slot.id} slot={slot} controls={controls} choice={choice} />)}
      {importable.map(({id,address})=><div key={id} className="tunnel-row">
        <div className="tunnel-details">
          <span className="tunnel-title"><strong>Existing playit.gg tunnel</strong></span>
          <code>{address}</code>
        </div>
        <Button type="button" icon={<Plus size={13}/>} disabled={busy || poolBusy}
          onClick={()=>void addExisting(id,address)}>Use in Ember</Button>
      </div>)}
    </div>}
    {poolError && <p role="alert">{poolError}</p>}
    {choice && (controls.error || status.error) && <p role="alert">{controls.error || status.error}</p>}
  </section>;
}

export function StartServerDialog({ server, onClose }: { server: ServerRecord; onClose(): void }) {
  const app = useApp();
  const controls = usePlayit();
  const { status } = controls;
  const share = status.servers.find(s => s.serverId === server.id);
  const [tunnel, setTunnel] = useState(() => {
    if (!share?.enabled) return 'private';
    return status.slots.find(slot => slot.id === share.slotId && freeSlot(slot))?.id ?? 'auto';
  });
  const [port, setPort] = useState(String(server.port));
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState('');
  const linked = status.linked && status.state !== 'error';
  const canAuto = status.slots.some(freeSlot) || status.slots.length < capacity(status);
  const portValid = /^\d{4,5}$/.test(port) && +port >= 1024 && +port <= 65535;
  const publicStart = tunnel !== 'private';
  const unavailable = publicStart && (tunnel === 'auto' ? !canAuto : !status.slots.some(s => s.id === tunnel && freeSlot(s)));
  const issue = !portValid ? 'Enter a whole number from 1024 to 65535.'
    : publicStart && !linked ? 'Reconnect playit.gg or choose Private.'
    : unavailable && canAuto ? 'That tunnel is no longer available. Choose another option.'
    : unavailable ? 'No free tunnels. Stop sharing on another server or choose Private.'
    : '';
  const blocked = launching || controls.busy || !!issue || (publicStart && status.poolBusy);
  function choose(id: string) {
    setTunnel(id);
    setError('');
  }
  async function launch() {
    if (blocked) return;
    setLaunching(true);
    setError('');
    try {
      await invoke('server.launch', { id: server.id, port: +port, tunnel });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Couldn’t start the server. Check the port and tunnel and try again.');
      setLaunching(false);
      return;
    }
    onClose();
    void app.refresh().catch(() => app.notify('Start requested. Couldn’t refresh the server list.', true));
  }
  return <Modal open title="Start server" subtitle={server.name} onClose={() => !launching && onClose()}>
    <form onSubmit={event => { event.preventDefault(); void launch(); }}>
      <fieldset className="modal-body tunnel-launch" disabled={launching}>
        <legend className="sr-only">Choose how players connect</legend>
        <div className="tunnel-modes">
          <label>
            <input type="radio" name="tunnel" value="private" aria-label="Private" checked={!publicStart} onChange={() => choose('private')} />
            <span><strong><Lock size={14} />Private</strong><small>Turn off playit.gg sharing</small></span>
          </label>
          <label>
            <input type="radio" name="tunnel" value="auto" aria-label="Automatic" checked={tunnel === 'auto'}
              disabled={!linked || !canAuto || status.poolBusy || controls.busy} onChange={() => choose('auto')} />
            <span><strong><Globe size={14} />Automatic</strong><small>Use a free public tunnel</small></span>
          </label>
        </div>
        {status.linked
          ? <TunnelPool controls={controls} choice={{ selected: tunnel, preferred: share?.slotId, choose }} />
          : <p role="alert">playit.gg disconnected. Choose Private or reconnect in Settings.</p>}
        <label className="tunnel-port">
          <span><strong>Local port</strong><small id="port-hint">Saved for this server. playit.gg assigns the public address and port.</small></span>
          <input type="number" aria-label="Local port" aria-describedby="port-hint" min="1024" max="65535"
            required value={port} aria-invalid={!portValid} onChange={event => { setPort(event.target.value); setError(''); }} />
        </label>
        {publicStart && <div className="tunnel-notice"><ShieldCheck size={15} />
          Anyone who knows a reused address can try to join. Enable the whitelist to limit access.
        </div>}
      </fieldset>
      <div className="modal-footer">
        {(issue || error) && <p className="tunnel-feedback" role="alert">{issue || error}</p>}
        <Button type="button" disabled={launching} onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={blocked} busy={launching} icon={<Play size={15} fill="currentColor" />}>Start server</Button>
      </div>
    </form>
  </Modal>;
}

function sharingStatus(status: PlayitStatus, share?: PlayitServerStatus, server?: ServerRecord) {
  if (!status.linked) return { label: 'Setup needed', tone: 'amber' };
  if (status.state === 'error' || share?.state === 'error') return { label: 'Needs attention', tone: 'red' };
  if (server?.status !== 'running') return { label: 'Set to share', tone: 'neutral' };
  if (status.agent === 'online' && share?.state === 'ready' && share.address) return { label: 'Tunnel ready', tone: 'green', ready: true };
  return { label: 'Connecting', tone: 'amber' };
}

function PendingShares({ status, except }: { status: PlayitStatus; except?: string }) {
  if (status.linked) return null;
  const count = status.servers.filter(s => s.enabled && s.serverId !== except).length;
  if (!count) return null;
  return <p className="playit-notice">
    {count} {except && 'other '}{count === 1 ? 'server is' : 'servers are'} set to share. Once linked, each will be public while running.
  </p>;
}

export function PlayitCardBadge({ server }: { server: ServerRecord }) {
  const { playit } = useApp().data;
  const share = playit.servers.find(s => s.serverId === server.id);
  if (!share?.enabled) return null;
  const { label, tone, ready } = sharingStatus(playit, share, server);
  return <>
    <Badge tone={tone}><Globe size={11} className="playit-card-globe" />playit.gg · {label}</Badge>
    {ready && share.address &&
      <CopyButton value={share.address} label="Copy public address" caption="Copy IP" />}
  </>;
}

type SharingProps =
  | { server: ServerRecord; properties: Record<string, string>; openSettings(): void }
  | { checked: boolean; disabled: boolean; onChange(value: boolean): void };

export function PlayitSharing(props: SharingProps) {
  const controls = usePlayit();
  const { status, busy, run } = controls;
  const server = 'server' in props ? props.server : undefined;
  const share = server && status.servers.find(s => s.serverId === server.id);
  const enabled = 'checked' in props ? props.checked : !!share?.enabled;
  const disabled = busy || ('disabled' in props && props.disabled);
  const { label, tone, ready = false } = sharingStatus(status, share, server);
  const error = controls.error || (enabled && share?.error) || status.error;
  const slot = status.slots.find(s => s.id === share?.slotId);
  const needsSettings = enabled && !ready && 'properties' in props &&
    (props.properties['online-mode'] === 'false' ||
      (props.properties['server-ip'] !== undefined && props.properties['server-ip'] !== '127.0.0.1'));
  const hint = !enabled ? server?.status === 'running' && status.linked
      ? 'Use a free tunnel. Anyone who knows its address can try to join.'
      : 'Let friends join over the internet without port forwarding.'
    : !status.linked ? 'Finish setup to make this server public whenever it runs.'
    : ready ? 'Send this address to players. Enable the whitelist to limit who can join.'
    : server?.status === 'starting' || server?.status === 'running'
      ? 'Keep Ember open while the tunnel connects.'
      : 'Choose a tunnel when you start this server. Other servers can reuse it when you stop.';
  function change(value: boolean) {
    if ('onChange' in props) props.onChange(value);
    else void run(() => invoke('playit.share', { id: props.server.id, enabled: value }));
  }
  return <section className={`panel playit-share ${server ? 'playit-overview' : 'playit-create'}`}
    aria-label="Public access with playit.gg">
    <div className="playit-share-row">
      <Switch name="Share publicly with playit.gg" hint={hint} checked={enabled}
        disabled={disabled} onChange={change} />
      {status.linked && !error && !needsSettings && <span role="status">
        <Badge tone={enabled ? tone : 'neutral'}>
          <Globe size={12} className="playit-card-globe" />{enabled ? label : 'Linked · Sharing off'}
        </Badge>
      </span>}
      <SetupActions controls={controls} disabled={disabled} retry={enabled && !needsSettings && share?.state === 'error'} />
    </div>
    <PendingShares status={status} except={server?.id} />
    {error && <p role="alert">{error}</p>}
    {needsSettings && <div className="playit-warning">
      {!error && <p className="playit-notice">To share, enable online authentication and set the server bind address to 127.0.0.1 before starting.</p>}
      <Button type="button" onClick={props.openSettings}>Open server settings</Button>
    </div>}
    {ready && enabled && share?.address && <div className="playit-address">
      <div><span>Public address{slot && ` · Tunnel ${slot.number}`}</span><strong>{share.address}</strong></div>
      <CopyButton value={share.address} label="Copy public address" />
    </div>}
  </section>;
}
