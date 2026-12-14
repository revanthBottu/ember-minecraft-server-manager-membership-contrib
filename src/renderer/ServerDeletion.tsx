import { useEffect, useRef, useState } from 'react';
import { FolderArchive, Square, Trash2 } from 'lucide-react';
import type { ServerRecord } from '../shared/types';
import { useApp } from './context';
import { Button, ErrorBox, Field, invoke, Modal, ServerIcon, Status, titleCase } from './ui';

export function DeleteServerButton({ server, compact = false }: { server: ServerRecord; compact?: boolean }) {
  const app = useApp();
  return <Button
    type="button"
    variant={compact ? 'ghost' : 'danger'}
    className="delete-server-trigger"
    aria-label={compact ? `Delete ${server.name}` : 'Delete server'}
    aria-haspopup="dialog"
    icon={<Trash2 size={compact ? 14 : 15}/>}
    onClick={() => app.requestDelete(server)}
  >{compact ? 'Delete' : 'Delete server'}</Button>;
}

export function DeleteServerDialog({ server, onClose, onDeleted }: {
  server: ServerRecord;
  onClose(): void;
  onDeleted(): void;
}) {
  const app = useApp();
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState<'stop' | 'delete'>();
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const recovery = !!server.recovery?.nextAttemptAt;
  const active = ['starting', 'running'].includes(server.status);
  const waiting = ['installing', 'stopping'].includes(server.status);
  const blocked = active || waiting || recovery;
  const share = app.data.playit.servers.find(item => item.serverId === server.id);
  const matches = confirmation === server.name;
  const stopLabel = recovery ? (server.status === 'crashed' ? 'Cancel restart' : 'Cancel start') : 'Stop server';
  useEffect(() => { setConfirmation(''); setError(''); }, [blocked, server.name]);

  async function perform(action: 'stop' | 'delete') {
    if (inFlight.current || waiting || (action === 'delete' && (blocked || !matches))) return;
    inFlight.current = true;
    setBusy(action);
    setError('');
    try {
      if (action === 'stop') {
        await invoke('server.action', { id: server.id, action: 'stop' });
        await app.refresh();
      } else {
        await invoke('server.delete', { id: server.id, confirmation });
        onDeleted();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      void app.refresh().catch(() => {});
    } finally {
      inFlight.current = false;
      setBusy(undefined);
    }
  }

  return <Modal open onClose={() => { if (!inFlight.current) onClose(); }} title="Delete server?" subtitle="Review the server and its backups before deleting.">
    <div className="modal-body delete-server-body">
      <div className="delete-server-target">
        <ServerIcon server={server}/>
        <div><strong>{server.name}</strong><p>{titleCase(server.kind)} {server.minecraftVersion} · Port {server.port}</p></div>
        <Status status={server.status}/>
      </div>
      <p>This permanently removes the server folder, including its worlds, settings, mods and plugins. Incomplete installation files are removed too.</p>
      {(share?.reserved || share?.address) && <p>The tunnel stays reserved on playit.gg after deletion. To free the address first, cancel, turn off sharing in Overview and choose <strong>Release address</strong>.</p>}
      <div className="delete-server-backups">
        <FolderArchive size={18}/>
        <div><strong>Your backups stay available</strong><p>Ember creates a final local backup if there are server files to save. You can restore it from Backups. Existing local backups and Google Drive copies are kept.</p></div>
      </div>
      {blocked ? <div className="warning-box" role="status">
        {server.status === 'installing' ? 'Wait for the installation to finish before deleting this server.'
          : server.status === 'stopping' ? 'Waiting for the server to finish saving and stop…'
          : recovery ? 'Cancel the scheduled start before deleting this server.'
          : 'Stop this server before deleting it. Players will disconnect when you stop it.'}
      </div> : <Field label="Type the server name to confirm" help={confirmation && !matches ? 'The name must match exactly, including capitalization and spaces.' : undefined}>
        <input autoComplete="off" spellCheck={false} disabled={!!busy} value={confirmation}
          onChange={event => setConfirmation(event.target.value)} placeholder={server.name}/>
      </Field>}
      {busy === 'delete' && <p className="muted" role="status">Saving any server files and removing the server…</p>}
      <ErrorBox error={error}/>
    </div>
    <div className="modal-footer">
      <Button disabled={!!busy} onClick={onClose}>Cancel</Button>
      {!waiting && (active || recovery)
        ? <Button busy={busy === 'stop'} disabled={!!busy} icon={<Square size={15}/>} onClick={() => void perform('stop')}>{stopLabel}</Button>
        : <Button variant="danger" busy={busy === 'delete'} disabled={blocked || !!busy || !matches}
            icon={<Trash2 size={15}/>} onClick={() => void perform('delete')}>Delete server</Button>}
    </div>
  </Modal>;
}
