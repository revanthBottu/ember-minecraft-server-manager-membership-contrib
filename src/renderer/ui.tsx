import React, { useEffect, useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Check, Copy, ChevronRight, Flame, LoaderCircle, X } from 'lucide-react';
import type { CatalogProject, ServerRecord } from '../shared/types';

export const invoke = <K extends import('../shared/types').CommandName>(method: K, input: import('../shared/types').Commands[K]['input']) => window.ember.invoke(method, input);
export const bytes = (n?: number) => n == null ? '—' : n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`;
export const compact = (n: number) => Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
export const date = (value: string) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
export const duration = (seconds: number) => seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m` : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
export const titleCase = (str: string) => str.split(/[-_ ]/).map(s => s[0]?.toUpperCase() + s.slice(1)).join(' ');
export function Button({ children, variant = 'secondary', busy, icon, className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; busy?: boolean; icon?: React.ReactNode }) {
  return <button {...props} disabled={busy || props.disabled} className={`btn btn-${variant} ${className}`}>{busy ? <LoaderCircle size={16} className="spin" /> : icon}{children}</button>;
}
export function IconButton({ label, children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) { return <button {...props} className={`icon-button ${props.className || ''}`} aria-label={label} title={label}>{children}</button>; }
export function Badge({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: string }) { return <span className={`badge badge-${tone}`}>{children}</span>; }
export function Status({ status }: { status: ServerRecord['status'] }) { return <span className={`status status-${status}`}><i />{titleCase(status)}</span>; }
export function Field({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  const id = useId(); let index = 0; let firstControl: string | undefined;
  const connect = (nodes: React.ReactNode): React.ReactNode => React.Children.map(nodes, node => {
    if (!React.isValidElement<Record<string, unknown>>(node)) return node;
    const control = typeof node.type === 'string' && ['input','select','textarea'].includes(node.type);
    const props: Record<string, unknown> = {};
    if (control) { const controlId = typeof node.props.id === 'string' ? node.props.id : `${id}-control-${index++}`; firstControl ||= controlId; props.id = controlId; if (!node.props['aria-label']) props['aria-labelledby'] = `${id}-label`; if (help) props['aria-describedby'] = `${id}-help`; }
    if (node.props.children) props.children = connect(node.props.children as React.ReactNode);
    return React.cloneElement(node,props);
  });
  const fields = connect(children);
  return <div className="field"><label id={`${id}-label`} htmlFor={firstControl}>{label}</label>{fields}{help && <small id={`${id}-help`}>{help}</small>}</div>;
}
export function Empty({ icon, title, text, children }: { icon: React.ReactNode; title: string; text: string; children?: React.ReactNode }) { return <div className="empty-state"><div className="empty-icon">{icon}</div><h3>{title}</h3><p>{text}</p>{children}</div>; }
export function ErrorBox({ error, retry }: { error?: string | null; retry?: () => void }) { return error ? <div className="error-box" role="alert"><AlertCircle size={18} /><div><strong>Something needs attention</strong><p>{error}</p></div>{retry && <Button onClick={retry}>Try again</Button>}</div> : null; }
export function Modal({ open, onClose, title, subtitle, children, wide = false }: { open: boolean; onClose: () => void; title: string; subtitle?: string; children: React.ReactNode; wide?: boolean }) {
  return <Dialog.Root open={open} onOpenChange={v => !v && onClose()}><Dialog.Portal><Dialog.Overlay className="modal-overlay" /><Dialog.Content className={`modal ${wide ? 'modal-wide' : ''}`}><div className="modal-head"><div><Dialog.Title>{title}</Dialog.Title><Dialog.Description>{subtitle || 'Manage your local Minecraft experience.'}</Dialog.Description></div><Dialog.Close asChild><IconButton label="Close dialog"><X size={20} /></IconButton></Dialog.Close></div>{children}</Dialog.Content></Dialog.Portal></Dialog.Root>;
}
export function Art({ project, className = '' }: { project: Pick<CatalogProject, 'title' | 'iconUrl' | 'coverUrl'>; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [project.coverUrl, project.iconUrl]);
  return <div className={`project-art ${className}`}>{!failed && (project.coverUrl || project.iconUrl) ? <img src={project.coverUrl || project.iconUrl} alt="" onError={() => setFailed(true)} loading="lazy" /> : <div className="art-fallback"><Flame size={42} /><span>{project.title}</span></div>}</div>;
}
export function ServerIcon({ server, large }: { server: Pick<ServerRecord, 'name' | 'kind' | 'iconUrl'>; large?: boolean }) { return <div className={`server-icon ${large ? 'server-icon-large' : ''} kind-${server.kind}`}>{server.iconUrl ? <img src={server.iconUrl} alt="" onError={e => { e.currentTarget.style.display = 'none'; }} /> : <span>{server.name.slice(0, 2).toUpperCase()}</span>}</div>; }
export function Progress({ value }: { value: number }) { return <div className="progress-track" role="progressbar" aria-valuenow={Math.round(Math.max(0, Math.min(100, value)))} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>; }
export function SectionTitle({ title, caption, children }: { title: string; caption?: string; children?: React.ReactNode }) { return <div className="section-title"><div><h2>{title}</h2>{caption && <p>{caption}</p>}</div>{children}</div>; }
export function PageTitle({ eyebrow, title, description, children }: { eyebrow?: string; title: string; description: string; children?: React.ReactNode }) { return <header className="page-title"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1><p>{description}</p></div><div className="page-actions">{children}</div></header>; }
export function SkeletonGrid({ count = 6 }: { count?: number }) { return <div className="project-grid" aria-label="Loading projects">{Array.from({ length: count }, (_, i) => <div className="skeleton-card" key={i}><div className="skeleton skeleton-art" /><div className="skeleton skeleton-line" /><div className="skeleton skeleton-line short" /></div>)}</div>; }
export function CopyButton({ value, label, caption = label }: { value: string; label: string; caption?: string }) {
  const [copied, setCopied] = useState('');
  const [manual, setManual] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    setBusy(true);
    setCopied('');
    try {
      await invoke('app.copy', { text: value, kind: 'address' });
      setCopied(value);
    } catch {
      setManual(value);
    } finally {
      setBusy(false);
    }
  }
  const success = !!value && copied === value;
  return <>
    <Button type="button" busy={busy} disabled={!value} aria-label={label} aria-live="polite" title={value} onClick={() => void copy()}
      icon={success ? <Check size={15} /> : <Copy size={15} />}>
      {success ? 'Copied' : caption}
    </Button>
    {manual && <Modal open title="Copy address manually" subtitle="Ember couldn’t write to the clipboard. Select the address and press Ctrl+C." onClose={() => setManual('')}>
      <div className="modal-body">
        <Field label="Address"><input readOnly autoFocus value={manual} onFocus={event => event.target.select()} onClick={event => event.currentTarget.select()} /></Field>
      </div>
      <div className="modal-footer"><Button type="button" onClick={() => setManual('')}>Done</Button></div>
    </Modal>}
  </>;
}
export function useAsync<T>(load: () => Promise<T>, deps: React.DependencyList) {
  const [data, setData] = useState<T>(); const [error, setError] = useState<string>(); const [loading, setLoading] = useState(true); const [refresh, setRefresh] = useState(0);
  useEffect(() => { let active = true; setLoading(true); setError(undefined); load().then(value => { if (active) setData(value); }).catch(e => { if (active) setError(String(e.message || e)); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [...deps, refresh]);
  return { data, error, loading, reload: () => setRefresh(n => n + 1), setData };
}
export function MountainArt() { return <svg className="mountain-art" viewBox="0 0 780 330" aria-hidden="true"><defs><linearGradient id="sky" x2="0" y2="1"><stop stopColor="#283837"/><stop offset="1" stopColor="#142626"/></linearGradient><linearGradient id="ground" x2="0" y2="1"><stop stopColor="#486b56"/><stop offset="1" stopColor="#243b32"/></linearGradient></defs><rect width="780" height="330" fill="url(#sky)"/><circle cx="589" cy="74" r="38" fill="#efc485" opacity=".8"/><path d="M0 200H60V165H100V136H143V104H186V137H219V167H266V197H298V165H330V116H365V70H398V43H434V81H469V116H504V159H543V190H580V162H617V118H654V89H686V131H723V166H780V330H0Z" fill="#506e64"/><path d="M0 256H50V227H94V206H135V174H179V200H223V229H274V265H318V218H362V183H408V144H452V168H496V212H540V243H578V214H626V183H669V212H711V242H780V330H0Z" fill="#2f4e40"/><path d="M0 295H64V266H109V243H157V266H201V290H248V276H291V247H336V274H380V299H432V272H482V246H531V266H576V293H625V262H675V241H728V273H780V330H0Z" fill="url(#ground)"/><g fill="#192f29"><path d="M535 233h12v59h-12zM515 248h52v-16h-12v-17h-27v17h-13zM650 214h13v75h-13zM628 236h56v-18h-13v-20h-29v20h-14zM718 250h10v47h-10zM703 261h41v-16h-10v-13h-20v13h-11z"/></g><g fill="#bdd1bb" opacity=".24"><rect x="124" y="104" width="44" height="8"/><rect x="291" y="58" width="53" height="7"/><rect x="688" y="57" width="50" height="7"/></g></svg>; }
