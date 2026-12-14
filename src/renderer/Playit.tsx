import { useEffect, useId, useState } from 'react';
import { Check, Copy, ExternalLink, Globe, LoaderCircle, RefreshCw, Trash2, Unplug } from 'lucide-react';
import type { PlayitServerStatus, PlayitStatus, ServerRecord } from '../shared/types';
import { useApp } from './context';
import { Badge, Button, invoke } from './ui';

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
  const blocked = disabled || busy;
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
    <Switch name="Automatically share new servers" checked={status.autoShareNew}
      disabled={!status.linked || busy}
      hint={status.linked
        ? 'Preselect public access for new servers and catalog packs. You can change it during setup. Existing servers and imports stay as they are.'
        : 'Link playit.gg first to set the default for new servers.'}
      onChange={autoShareNew => void run(() => invoke('playit.defaults', { autoShareNew }))} />
  </section>;
}

function JoinAddress({ address, ready }: { address: string; ready: boolean }) {
  const { notify } = useApp();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
    } catch {
      notify('Select the public address and press Ctrl+C to copy it.', true);
    }
  }
  return <div className="playit-address">
    <div><span>{ready ? 'Public address' : 'Reserved address'}</span><strong>{address}</strong></div>
    <Button type="button" aria-label="Copy public address" onClick={() => void copy()}
      icon={copied ? <Check size={15} /> : <Copy size={15} />}>{copied ? 'Copied' : 'Copy public address'}</Button>
  </div>;
}

function sharingStatus(status: PlayitStatus, share?: PlayitServerStatus, server?: ServerRecord) {
  if (!status.linked) return { label: 'Setup needed', tone: 'amber' };
  if (status.state === 'error' || share?.state === 'error') return { label: 'Needs attention', tone: 'red' };
  if (server?.status !== 'running') return { label: 'Set to share', tone: 'neutral' };
  if (share?.state === 'ready' && share.address) return { label: 'Tunnel ready', tone: 'green', ready: true };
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
  const { label, tone } = sharingStatus(playit, share, server);
  return <Badge tone={tone}>
    <Globe size={11} className="playit-card-globe" />playit.gg · {label}
  </Badge>;
}

function ReleaseAddress({ controls, server, address }: {
  controls: PlayitControls; server: ServerRecord; address?: string;
}) {
  const app = useApp();
  const [releasing, setReleasing] = useState(false);
  async function release() {
    const approved = await app.confirm('Release this address?',
      `This removes the playit.gg tunnel for “${server.name}”. The old address will be lost. Sharing again will request a new address. Your Minecraft server and files will stay in place.`, true);
    if (!approved) return;
    setReleasing(true);
    await controls.run(async () => {
      const result = await invoke('playit.release', { id: server.id });
      if (result.servers.some(s => s.serverId === server.id && s.reserved)) throw new Error('Address still reserved.');
      app.notify('Released the playit.gg address.');
      return result;
    }, 'Ember couldn’t confirm the address was released. Check playit.gg and try Release address again.');
    setReleasing(false);
  }
  return <div className="playit-reservation">
    <div><strong>Reserved address · Sharing off</strong>
      {address && <code>{address}</code>}
    </div>
    <Button type="button" variant="danger" busy={releasing} disabled={controls.busy} icon={<Trash2 size={14} />}
      onClick={() => void release()}>Release address</Button>
  </div>;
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
  const reserved = status.linked && share?.enabled === false && share.reserved;
  const needsSettings = enabled && !ready && 'properties' in props &&
    (props.properties['online-mode'] === 'false' ||
      (props.properties['server-ip'] !== undefined && props.properties['server-ip'] !== '127.0.0.1'));
  const hint = !enabled ? 'Let friends join over the internet without port forwarding.'
    : !status.linked ? 'Finish setup to make this server public whenever it runs.'
    : ready ? 'Send this address to players. Enable the whitelist to limit who can join.'
    : 'Sharing starts and stops with this server. Enable the whitelist to limit who can join.';
  function change(value: boolean) {
    if ('onChange' in props) props.onChange(value);
    else void run(() => invoke('playit.share', { id: props.server.id, enabled: value }));
  }
  return <section className={`panel playit-share ${server ? 'playit-overview' : 'playit-create'}`}
    aria-label="Public access with playit.gg">
    <div className="playit-share-row">
      <Switch name="Share publicly with playit.gg" hint={hint} checked={enabled}
        disabled={disabled} onChange={change} />
      {status.linked && !error && !reserved && !needsSettings && <span role="status">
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
    {server && reserved && <ReleaseAddress controls={controls} server={server} address={share.address} />}
    {enabled && status.linked && share?.address &&
      <JoinAddress key={share.address} address={share.address} ready={ready} />}
  </section>;
}
