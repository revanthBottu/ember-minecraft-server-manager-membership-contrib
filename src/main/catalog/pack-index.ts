import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import initSqlJs, { type Database, type SqlValue } from 'sql.js';
import type { CatalogProject, CatalogVersion, PackIndexCoverage, PackIndexScope, Provider, SearchQuery, SearchResult } from '../../shared/types';
import { renameWithRetry } from '../atomic-rename';
import type { PackContents } from './pack-contents';

export interface IndexedPack extends PackContents { project: CatalogProject; release?: CatalogVersion; }
interface Scan { next_offset: number; total: number; started_at: number; }
type ScanOrder = 'downloads' | 'updated';
const refreshAfter = 24 * 60 * 60 * 1000;
const retryAfter = 30 * 60 * 1000;
const refreshInterval = 15 * 60 * 1000;
const startupDelay = 10_000;
const pageSize = 12;
const maxScan = 10_000;
const scopeKey = (scope: PackIndexScope, order: ScanOrder = 'downloads') => JSON.stringify([
  scope.query.trim().toLowerCase(), scope.minecraftVersion || '', scope.loader || '', scope.category || '', ...(order === 'updated' ? [order] : []),
]);

export class PackIndex {
  private dirty = false;
  private constructor(private db: Database, private file: string) {}

  static async open(root: string, wasmPath?: string) {
    const SQL = await initSqlJs(wasmPath ? { locateFile: () => wasmPath } : {});
    const file = path.join(root, 'catalog-packs.sqlite');
    const existing = await fs.lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('The modpack index must be a regular file.');
    const snapshot = existing ? await fs.readFile(file) : undefined;
    const db = new SQL.Database(snapshot);
    db.run(`PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS packs (
        row_id INTEGER PRIMARY KEY, provider TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL, release_id TEXT,
        downloads INTEGER NOT NULL, updated_at TEXT NOT NULL, created_at TEXT NOT NULL,
        checked_at INTEGER NOT NULL, complete INTEGER NOT NULL, UNIQUE (provider, id)
      );
      CREATE TABLE IF NOT EXISTS pack_members (
        provider TEXT NOT NULL, mod_id TEXT NOT NULL, pack_id TEXT NOT NULL,
        PRIMARY KEY (provider, mod_id, pack_id), FOREIGN KEY (provider, pack_id) REFERENCES packs(provider, id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pack_members_by_pack ON pack_members(provider, pack_id);
      CREATE INDEX IF NOT EXISTS packs_by_coverage ON packs(provider, complete, downloads DESC, id);
      CREATE TABLE IF NOT EXISTS pack_counts (provider TEXT PRIMARY KEY, checked INTEGER NOT NULL, complete INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS pack_count_insert AFTER INSERT ON packs BEGIN
        INSERT INTO pack_counts VALUES (new.provider, 1, new.complete)
        ON CONFLICT(provider) DO UPDATE SET checked = checked + 1, complete = complete + new.complete;
      END;
      CREATE TRIGGER IF NOT EXISTS pack_count_delete AFTER DELETE ON packs BEGIN
        UPDATE pack_counts SET checked = checked - 1, complete = complete - old.complete WHERE provider = old.provider;
      END;
      CREATE TABLE IF NOT EXISTS pack_facets (
        provider TEXT NOT NULL, pack_id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (provider, pack_id, kind, value), FOREIGN KEY (provider, pack_id) REFERENCES packs(provider, id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE VIRTUAL TABLE IF NOT EXISTS pack_text USING fts3(title, description, slug, tokenize=unicode61);
      CREATE TABLE IF NOT EXISTS pack_scans (
        provider TEXT NOT NULL, scope TEXT NOT NULL, next_offset INTEGER NOT NULL, total INTEGER NOT NULL, started_at INTEGER NOT NULL,
        PRIMARY KEY (provider, scope)
      ) WITHOUT ROWID;`);
    return new PackIndex(db, file);
  }

  private rows<T>(sql: string, values: SqlValue[]): T[] {
    const stmt = this.db.prepare(sql, values);
    try {
      const rows: T[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as T);
      return rows;
    } finally { stmt.free(); }
  }

  scan(scope: PackIndexScope, order: ScanOrder = 'downloads'): Scan | undefined {
    const scan = this.rows<Scan>('SELECT next_offset, total, started_at FROM pack_scans WHERE provider = ? AND scope = ?', [scope.provider, scopeKey(scope, order)])[0];
    // An exhausted search (including an empty one) must become refreshable even
    // on profiles that never run a background scan to clean up old cursors.
    if (scan && scan.next_offset >= Math.min(scan.total, maxScan) && Date.now() - scan.started_at >= refreshAfter) return undefined;
    return scan;
  }

  needsCheck(project: CatalogProject, now: number): boolean {
    const row = this.rows<{ updated_at: string; checked_at: number; complete: number }>('SELECT updated_at, checked_at, complete FROM packs WHERE provider = ? AND id = ?', [project.provider, project.id])[0];
    if (!row) return true;
    if (row.updated_at !== (project.updatedAt || '')) return !(Date.parse(row.updated_at) > Date.parse(project.updatedAt || ''));
    if (!row.complete) return now - row.checked_at >= retryAfter;
    return !project.updatedAt && now - row.checked_at >= refreshAfter;
  }

  async save(scope: PackIndexScope, scan: Scan, packs: IndexedPack[], projects: CatalogProject[], now: number, order: ScanOrder = 'downloads') {
    this.db.run('BEGIN');
    try {
      for (const pack of packs) this.replace(pack, now);
      const inspected = new Set(packs.map(pack => pack.project.id));
      for (const project of projects) if (!inspected.has(project.id)) {
        this.db.run('UPDATE packs SET project = ?, downloads = ?, created_at = ? WHERE provider = ? AND id = ? AND updated_at = ?',
          [JSON.stringify(project), project.downloads, project.createdAt || '', project.provider, project.id, project.updatedAt || '']);
      }
      this.db.run('INSERT OR REPLACE INTO pack_scans VALUES (?, ?, ?, ?, ?)', [scope.provider, scopeKey(scope, order), scan.next_offset, scan.total, scan.started_at]);
      this.db.run('DELETE FROM pack_scans WHERE started_at < ?', [now - 7 * refreshAfter]);
      this.db.run('COMMIT');
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
    this.dirty = true;
    return this.flush();
  }

  private exportSnapshot() {
    const snapshot = this.db.export();
    this.db.run('PRAGMA foreign_keys = ON');
    return snapshot;
  }

  reader(snapshot = this.exportSnapshot()) {
    const DatabaseClass = this.db.constructor as new (bytes: Uint8Array) => Database;
    return new PackIndex(new DatabaseClass(snapshot), this.file);
  }

  async flush() {
    if (!this.dirty) return;
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const snapshot = this.exportSnapshot();
      await fs.writeFile(temporary, snapshot);
      await renameWithRetry(temporary, this.file);
      this.dirty = false;
      return snapshot;
    } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }

  private replace(pack: IndexedPack, now: number) {
    const { project, release, modIds, complete } = pack;
    const key = [project.provider, project.id];
    const prior = this.rows<{ row_id: number }>('SELECT row_id FROM packs WHERE provider = ? AND id = ?', key)[0];
    if (prior) {
      this.db.run('DELETE FROM pack_text WHERE docid = ?', [prior.row_id]);
      this.db.run('DELETE FROM packs WHERE row_id = ?', [prior.row_id]);
    }
    this.db.run('INSERT INTO packs(provider, id, project, title, release_id, downloads, updated_at, created_at, checked_at, complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [...key, JSON.stringify(project), project.title, release?.id ?? null, project.downloads, project.updatedAt || '', project.createdAt || '', now, Number(complete)]);
    this.db.run('INSERT INTO pack_text(docid, title, description, slug) VALUES (last_insert_rowid(), ?, ?, ?)', [project.title, project.description, project.slug]);
    const insertMember = this.db.prepare('INSERT OR IGNORE INTO pack_members VALUES (?, ?, ?)');
    const insertFacet = this.db.prepare('INSERT OR IGNORE INTO pack_facets VALUES (?, ?, ?, ?)');
    try {
      for (const modId of modIds) insertMember.run([project.provider, modId, project.id]);
      const facets = { version: release?.gameVersions || [], loader: release?.loaders || [], category: [...project.categories, ...(project.categorySlugs || [])] };
      for (const [kind, values] of Object.entries(facets)) for (const value of values) insertFacet.run([...key, kind, value.toLowerCase()]);
    } finally { insertMember.free(); insertFacet.free(); }
  }

  coverage(scope: PackIndexScope): PackIndexCoverage {
    const count = this.rows<{ checked: number; complete: number }>('SELECT checked, complete FROM pack_counts WHERE provider = ?', [scope.provider])[0] || { checked: 0, complete: 0 };
    const scan = this.scan(scope);
    return { ...count, scanned: scan?.next_offset || 0, total: scan?.total, canContinue: !scan || scan.next_offset < Math.min(scan.total, maxScan) };
  }

  search(query: SearchQuery & { modFilter: NonNullable<SearchQuery['modFilter']> }): SearchResult {
    const { modId, mode } = query.modFilter;
    const source = mode === 'include'
      ? 'pack_members m JOIN packs p ON p.provider = m.provider AND p.id = m.pack_id WHERE m.provider = ? AND m.mod_id = ?'
      : 'packs p WHERE p.provider = ? AND p.complete = 1 AND NOT EXISTS (SELECT 1 FROM pack_members m WHERE m.provider = p.provider AND m.mod_id = ? AND m.pack_id = p.id)';
    const terms = (query.query.match(/[\p{L}\p{N}]+/gu) || []).map(word => `"${word}*"`);
    const predicates: string[] = [];
    const values: SqlValue[] = [query.provider, modId];
    if (terms.length) {
      predicates.push('p.row_id IN (SELECT docid FROM pack_text WHERE pack_text MATCH ?)');
      values.push(terms.join(' AND '));
    }
    for (const [kind, value] of Object.entries({ version: query.minecraftVersion, loader: query.loader, category: query.category })) if (value) {
      predicates.push('EXISTS (SELECT 1 FROM pack_facets f WHERE f.provider = p.provider AND f.pack_id = p.id AND f.kind = ? AND f.value = ?)');
      values.push(kind, value.toLowerCase());
    }
    const from = `FROM ${source}${predicates.map(predicate => ` AND ${predicate}`).join('')}`;
    const ranking: Record<NonNullable<SearchQuery['sort']>, string> = {
      downloads: '', relevance: 'CASE WHEN lower(p.title) = lower(?) THEN 0 ELSE 1 END, ',
      updated: 'p.updated_at DESC, ', newest: 'p.created_at DESC, ',
    };
    const sort = query.sort || 'downloads';
    const offset = query.offset || 0;
    const total = this.rows<{ total: number }>(`SELECT COUNT(*) AS total ${from}`, values)[0].total;
    const projects = this.rows<{ project: string }>(`SELECT p.project ${from} ORDER BY ${ranking[sort]}p.downloads DESC, p.id LIMIT ? OFFSET ?`,
      [...values, ...(sort === 'relevance' ? [query.query.trim()] : []), query.limit || 20, offset]);
    return { projects: projects.map(row => JSON.parse(row.project) as CatalogProject), total, offset, packIndex: this.coverage(query) };
  }

  close() { this.db.close(); }
}

export class PackIndexer {
  private readonly abort = new AbortController();
  private readonly flights = new Map<string, Promise<PackIndexCoverage>>();
  private tail: Promise<unknown> = Promise.resolve();
  private opened?: Promise<{ writer: PackIndex; reader: PackIndex }>;
  private timer?: NodeJS.Timeout;
  private automatic?: AbortController;

  constructor(private options: {
    root: string; wasmPath?: string;
    findPacks(scope: PackIndexScope, offset: number, limit: number, signal: AbortSignal, order: ScanOrder): Promise<SearchResult>;
    inspect(project: CatalogProject, signal: AbortSignal): Promise<IndexedPack>;
    onPublish?(): void;
  }) {}

  private index() {
    return this.opened ??= PackIndex.open(this.options.root, this.options.wasmPath)
      .then(writer => ({ writer, reader: writer.reader() }))
      .catch(error => { this.opened = undefined; throw error; });
  }

  async search(query: SearchQuery & { modFilter: NonNullable<SearchQuery['modFilter']> }) {
    this.abort.signal.throwIfAborted();
    const { reader } = await this.index();
    this.abort.signal.throwIfAborted();
    return reader.search(query);
  }

  refresh(scope: PackIndexScope, advance = false): Promise<PackIndexCoverage> {
    return this.queue(scope, advance, 'downloads');
  }

  start(providers: () => Provider[]) {
    if (this.automatic || this.abort.signal.aborted) return;
    this.automatic = new AbortController();
    const signal = this.automatic.signal;
    const schedule = (delay: number) => {
      this.timer = setTimeout(() => {
        void this.refreshCatalog(providers, signal).finally(() => {
          if (!signal.aborted) schedule(refreshInterval);
        }).catch(() => {});
      }, delay).unref();
    };
    schedule(startupDelay);
  }

  stop() {
    clearTimeout(this.timer);
    this.automatic?.abort();
    this.automatic = undefined;
  }

  private async refreshCatalog(providers: () => Provider[], signal: AbortSignal) {
    for (const provider of providers()) {
      const scope = { provider, query: '' };
      for (const order of ['downloads', 'updated'] as const) {
        if (signal.aborted) return;
        try {
          const coverage = await this.queue(scope, order === 'downloads', order, signal);
          if (order === 'downloads' && !coverage.canContinue && !signal.aborted) await this.queue(scope, false, order, signal);
        }
        catch { /* A provider failure leaves the current snapshot available for search. */ }
      }
    }
  }

  private queue(scope: PackIndexScope, advance: boolean, order: ScanOrder, signal = this.abort.signal): Promise<PackIndexCoverage> {
    signal.throwIfAborted();
    const key = `${scope.provider}:${scopeKey(scope, order)}`;
    const existing = this.flights.get(key);
    if (existing) return existing;
    if (this.flights.size >= 4) return Promise.reject(new Error('Ember is checking other modpack searches. Try again shortly.'));
    const flight = this.tail.then(() => this.scanPage(scope, advance, order, signal)).finally(() => this.flights.delete(key));
    this.flights.set(key, flight);
    this.tail = flight.catch(() => {});
    return flight;
  }

  private publish(index: { writer: PackIndex; reader: PackIndex }, snapshot?: Uint8Array) {
    if (!snapshot) return;
    const next = index.writer.reader(snapshot);
    index.reader.close();
    index.reader = next;
    this.options.onPublish?.();
  }

  private async scanPage(scope: PackIndexScope, advance: boolean, order: ScanOrder, signal: AbortSignal) {
    signal.throwIfAborted();
    const index = await this.index();
    this.publish(index, await index.writer.flush());
    signal.throwIfAborted();
    const scan = index.writer.scan(scope, order);
    const now = Date.now();
    if (!advance && scan && now - scan.started_at < (order === 'updated' ? refreshInterval : refreshAfter)) return index.reader.coverage(scope);
    const offset = advance ? (scan?.next_offset ?? 0) : 0;
    if (advance && offset >= Math.min(scan?.total ?? maxScan, maxScan)) return index.reader.coverage(scope);
    const result = await this.options.findPacks(scope, offset, Math.min(pageSize, maxScan - offset), signal, order);
    const candidates = result.projects.filter(project => index.writer.needsCheck(project, now));
    const packs: IndexedPack[] = [];
    for (let offset = 0; offset < candidates.length; offset += 2) {
      signal.throwIfAborted();
      const inspected = await Promise.all(candidates.slice(offset, offset + 2).map(async project => {
        try { return await this.options.inspect(project, signal); }
        catch { signal.throwIfAborted(); return undefined; }
      }));
      for (const pack of inspected) if (pack) packs.push(pack);
    }
    signal.throwIfAborted();
    if (candidates.length && !packs.length) throw new Error('Ember could not check these modpack releases. Try again shortly.');
    const total = result.projects.length ? result.total : Math.min(result.total, offset);
    this.publish(index, await index.writer.save(scope, { next_offset: offset + result.projects.length, total, started_at: now }, packs, result.projects, now, order));
    return index.reader.coverage(scope);
  }

  async shutdown() {
    this.stop();
    this.abort.abort();
    await this.tail;
    const opened = this.opened;
    this.opened = undefined;
    await opened?.then(({ writer, reader }) => { writer.close(); reader.close(); }).catch(() => {});
  }
}
