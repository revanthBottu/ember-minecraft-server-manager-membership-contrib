import { useEffect, useState } from 'react';
import { ArrowRight, Download, LoaderCircle, Search } from 'lucide-react';
import type { CatalogProject, PackIndexScope, Provider } from '../shared/types';
import { useApp } from './context';
import { Button, compact, ErrorBox, invoke, Modal, SectionTitle, titleCase, useAsync } from './ui';

export function usePackIndex(scope: PackIndexScope, enabled = true) {
  const key = JSON.stringify(scope);
  const [request, setRequest] = useState<{ key: string; scope: PackIndexScope }>();
  const requested = enabled && request?.key === key;
  const scan = useAsync(() => request ? invoke('catalog.indexPacks', { ...request.scope, advance: true }) : Promise.resolve(undefined), [request]);
  return { loading: requested && scan.loading, error: requested ? scan.error : undefined, reload: scan.reload, check: () => setRequest({ key, scope }) };
}

export function usePackIndexRevision(enabled = true) {
  const [revision, setRevision] = useState(0);
  useEffect(() => enabled ? window.ember.onEvent(event => {
    if (event.type === 'catalogIndex') setRevision(current => current + 1);
  }) : undefined, [enabled]);
  return revision;
}

function ModChoices({ provider, search, onSelect }: { provider: Provider; search: string; onSelect(mod: CatalogProject): void }) {
  const lookup = useAsync(() => invoke('catalog.search', { provider, query: search, type: 'mod', sort: 'relevance', limit: 8 }), [provider, search]);
  return <><ErrorBox error={lookup.error} retry={lookup.reload}/>{lookup.loading ? <p role="status" className="inline-loading"><LoaderCircle className="spin"/>Finding mods</p> : !lookup.error && (lookup.data?.projects.length ? <div className="version-list membership-list">{lookup.data.projects.map(mod => <button className="version-row" key={mod.id} onClick={() => onSelect(mod)}><div><strong>{mod.title}</strong><span>by {mod.author}</span></div><ArrowRight size={16}/></button>)}</div> : <p className="muted small">No mods found. Try another name.</p>)}</>;
}

export function ModPicker({ provider, onClose, onSelect }: { provider: Provider; onClose(): void; onSelect(mod: CatalogProject): void }) {
  const [query, setQuery] = useState(''); const [search, setSearch] = useState('');
  useEffect(() => { const timer = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(timer); }, [query]);
  return <Modal open onClose={onClose} title="Filter modpacks by mod" subtitle={`Choose a mod from ${titleCase(provider)}.`}>
    <div className="modal-body"><div className="search-field"><Search size={18}/><input aria-label="Search for a mod" placeholder="Search for a mod" autoFocus maxLength={250} value={query} onChange={event => setQuery(event.target.value)}/></div>
      {search.length >= 2 && search === query.trim() && <ModChoices key={search} provider={provider} search={search} onSelect={onSelect}/>}
    </div>
  </Modal>;
}

export function RelatedModpacks({ mod }: { mod: CatalogProject }) {
  const app = useApp();
  const scope = { provider: mod.provider, query: '' };
  const revision = usePackIndexRevision();
  const packs = useAsync(() => invoke('catalog.search', { ...scope, type: 'modpack', modFilter: { modId: mod.id, mode: 'include' }, sort: 'downloads', limit: 3 }), [mod.id, mod.provider, revision]);
  return <section className="panel prose-panel related-modpacks"><SectionTitle title="Popular modpacks with this mod" caption="Top indexed packs by downloads."><Button variant="ghost" onClick={() => app.discoverModpacks(mod)}>Find more modpacks <ArrowRight size={15}/></Button></SectionTitle>
    <ErrorBox error={packs.error} retry={packs.reload}/>
    {packs.data?.projects.length ? <div className="version-list membership-list">{packs.data.projects.map(pack => <button key={pack.id} className="version-row" onClick={() => app.openProject(pack)}><div><strong>{pack.title}</strong><span><Download size={13}/> {compact(pack.downloads)} downloads</span></div><ArrowRight size={16}/></button>)}</div> : !packs.error && <p className="muted small">{packs.loading && !packs.data ? 'Finding modpacks…' : 'No matches in indexed releases yet.'}</p>}
  </section>;
}
