import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ZipFile } from 'yazl';
import { afterEach, expect, it, vi } from 'vitest';
import { Catalog } from '../src/main/catalog';
import { PackIndex, PackIndexer } from '../src/main/catalog/pack-index';
import { validateCommand } from '../src/main/validation';
import type { CatalogProject, CatalogVersion, SearchQuery } from '../src/shared/types';

const roots: string[] = [];
const catalogs: Catalog[] = [];
const indexes: PackIndex[] = [];
async function testRoot() {
  const base = path.resolve('.local/tests');
  await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'pack-index-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(catalogs.splice(0).map(catalog => catalog.shutdown()));
  for (const index of indexes.splice(0)) index.close();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
  vi.unstubAllGlobals();
});

async function packZip(name: string, manifest: object, overrides = false) {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), name);
  if (overrides) zip.addBuffer(Buffer.from('test'), 'overrides/mods/unknown.jar');
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it('indexes Modrinth client manifests by hash and answers filtered and ranked searches without provider calls', async () => {
  const root = await testRoot();
  const catalog = new Catalog({ indexRoot: root, getCurseforgeKey: () => undefined }); catalogs.push(catalog);
  const contentHash = 'a'.repeat(40);
  const optionalHash = 'b'.repeat(40);
  const jar = (name: string, sha1: string, client: string) => ({ path: `mods/${name}.jar`, hashes: { sha1, sha512: 'c'.repeat(128) }, fileSize: 10, downloads: [`https://cdn.modrinth.com/${name}.jar`], env: { client, server: 'unsupported' } });
  const manifest = { formatVersion: 1, game: 'minecraft', name: 'Pack', versionId: 'one', dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.17.0' } };
  const required = jar('lithium', contentHash, 'required');
  const optional = jar('optional', optionalHash, 'optional');
  const archives = new Map([
    ['WithMod', await packZip('modrinth.index.json', { ...manifest, files: [required, optional] })],
    ['WithoutMod', await packZip('modrinth.index.json', { ...manifest, files: [optional] })],
    ['Partial', await packZip('modrinth.index.json', { ...manifest, files: [] }, true)],
    ['MorePopular', await packZip('modrinth.index.json', { ...manifest, files: [required] })],
  ]);
  const hits = ['WithMod', 'WithoutMod', 'Partial', 'MorePopular'].map((id, index) => ({ project_id: id, slug: id, title: `Mechanical ${id}`, description: 'Build machines', downloads: 100 + index, versions: ['1.21.1', '1.20.1'], categories: ['fabric', 'technology'], updated: '2026-01-01' }));
  let staleVersion = true;
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/v2/search') return Response.json({ hits, total_hits: hits.length });
    if (url.pathname === '/v2/version_files') {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ algorithm: 'sha1', hashes: [contentHash] });
      return Response.json({ [contentHash]: { project_id: 'ModA' } });
    }
    const id = url.pathname.split('/').at(url.hostname === 'api.modrinth.com' ? -2 : -1)!.replace('.mrpack', '');
    const archive = archives.get(id)!;
    if (url.hostname === 'cdn.modrinth.com') return new Response(new Uint8Array(archive));
    if (staleVersion && id === 'WithMod') return Response.json([]);
    return Response.json([{ id: `${id}Version`, project_id: id, name: 'Stable', version_number: '1', game_versions: ['1.21.1'], loaders: ['fabric'], date_published: '2026-01-01', version_type: 'release', files: [{ filename: 'pack.mrpack', url: `https://cdn.modrinth.com/${id}.mrpack`, size: archive.length, hashes: { sha512: createHash('sha512').update(archive).digest('hex') }, primary: true }] }]);
  });
  vi.stubGlobal('fetch', fetcher);
  const query: SearchQuery = { provider: 'modrinth', query: '', type: 'modpack', modFilter: { modId: 'ModA', mode: 'include' } };
  expect(await catalog.search(query)).toMatchObject({ total: 0, packIndex: { checked: 0 } });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await catalog.versions('modrinth', 'WithMod')).toEqual([]);
  staleVersion = false;
  const scope = { provider: query.provider, query: query.query };
  const [first, duplicate] = await Promise.all([catalog.indexPacks(scope), catalog.indexPacks(scope)]);
  expect(first).toEqual(duplicate);
  expect(first).toMatchObject({ checked: 4, complete: 3, scanned: 4, canContinue: false });
  const networkCalls = fetcher.mock.calls.length;
  expect((await catalog.search({ ...query, limit: 1 })).projects.map(pack => pack.id)).toEqual(['MorePopular']);
  expect((await catalog.search({ ...query, offset: 1, limit: 1 })).projects.map(pack => pack.id)).toEqual(['WithMod']);
  expect((await catalog.search({ ...query, query: 'mechan mach', category: 'technology', loader: 'fabric', minecraftVersion: '1.21.1' })).total).toBe(2);
  expect((await catalog.search({ ...query, minecraftVersion: '1.20.1' })).total).toBe(0);
  expect((await catalog.search({ ...query, modFilter: { modId: 'ModA', mode: 'exclude' } })).projects.map(pack => pack.id)).toEqual(['WithoutMod']);
  await catalog.indexPacks(scope);
  expect(fetcher).toHaveBeenCalledTimes(networkCalls);
  await catalog.shutdown(); catalogs.pop();
  const reopened = new Catalog({ indexRoot: root, getCurseforgeKey: () => undefined }); catalogs.push(reopened);
  expect((await reopened.search(query)).total).toBe(2);
  expect(fetcher).toHaveBeenCalledTimes(networkCalls);
});

it('uses authorized CurseForge manifests and explicit Include metadata without treating restricted packs as exclusions', async () => {
  const apiKey = randomUUID();
  const catalog = new Catalog({ indexRoot: await testRoot(), getCurseforgeKey: () => apiKey }); catalogs.push(catalog);
  const projectIds = [941, 942, 943, 944];
  const bundled = await packZip('manifest.json', {
    manifestType: 'minecraftModpack', manifestVersion: 1, name: 'Bundled', overrides: 'overrides/',
    minecraft: { version: '1.21.1', modLoaders: [{ id: 'forge-52.0.1', primary: true }] }, files: [],
  }, true);
  const archive = await packZip('manifest.json', { manifestType: 'minecraftModpack', manifestVersion: 1, name: 'CF Pack', minecraft: { version: '1.21.1', modLoaders: [{ id: 'forge-52.0.1', primary: true }] }, files: [{ projectID: 99, fileID: 100, required: false }] });
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === 'edge.forgecdn.net') { expect(new Headers(init?.headers).has('x-api-key')).toBe(false); return new Response(new Uint8Array(url.pathname.endsWith('/bundled.zip') ? bundled : archive)); }
    if (url.pathname === '/v1/mods/search') return Response.json({ data: projectIds.map(id => ({ id, name: `Pack ${id}`, slug: `pack-${id}`, classId: 4471, dateModified: '2026-01-01', downloadCount: 100 })), pagination: { totalCount: projectIds.length } });
    const modId = Number(url.pathname.split('/').at(-2));
    return Response.json({ data: [{ id: modId * 10, modId, displayName: 'Release', fileName: 'pack.zip', fileLength: modId === 944 ? bundled.length : archive.length, fileDate: '2026-01-01', releaseType: 1, gameVersions: ['1.21.1', 'Forge'], downloadUrl: modId === 944 ? 'https://edge.forgecdn.net/files/test/bundled.zip' : modId === 941 ? 'https://edge.forgecdn.net/files/test/pack.zip' : null, dependencies: [{ modId: 99, relationType: modId === 942 ? 6 : 3 }] }] });
  });
  vi.stubGlobal('fetch', fetcher);
  const scope = { provider: 'curseforge', query: 'fixture' } as const;
  expect(await catalog.indexPacks(scope)).toMatchObject({ checked: 4, complete: 1 });
  const query = { provider: 'curseforge', query: '', type: 'modpack' } as const;
  expect((await catalog.search({ ...query, modFilter: { modId: '99', mode: 'include' } })).projects.map(pack => pack.id)).toEqual(['942']);
  expect((await catalog.search({ ...query, modFilter: { modId: '99', mode: 'exclude' } })).projects.map(pack => pack.id)).toEqual(['941']);
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).hostname === 'edge.forgecdn.net')).toHaveLength(2);
});

it('continues in bounded pages, persists progress, and does not recheck previous pages to answer a new mod query', async () => {
  const root = await testRoot();
  const scope = { provider: 'modrinth', query: '' } as const;
  const packs: CatalogProject[] = Array.from({ length: 13 }, (_, n) => ({ ...scope, projectType: 'modpack', id: `Pack${n}`, title: `Pack ${n}`, slug: `pack-${n}`, description: '', author: 'Test', categories: [], loaders: [], gameVersions: [], screenshots: [], downloads: 100 - n, websiteUrl: 'https://modrinth.com' }));
  const findPacks = vi.fn(async (_scope, offset: number, limit: number) => ({ projects: packs.slice(offset, offset + limit), total: packs.length, offset }));
  const inspect = vi.fn(async (project: CatalogProject) => ({ project, modIds: [project.id === 'Pack12' ? 'LateMod' : 'CommonMod'], complete: true }));
  const options = { root, findPacks, inspect };
  const first = new PackIndexer(options);
  try {
    expect(await first.refresh(scope)).toMatchObject({ checked: 12, scanned: 12, canContinue: true });
  } finally { await first.shutdown(); }
  const reopened = new PackIndexer(options);
  try {
    const query: SearchQuery & { modFilter: NonNullable<SearchQuery['modFilter']> } = { ...scope, type: 'modpack', modFilter: { modId: 'LateMod', mode: 'include' } };
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Snapshot write failed'));
    try { await expect(reopened.refresh(scope, true)).rejects.toThrow('Snapshot write failed'); }
    finally { rename.mockRestore(); }
    expect(await reopened.search(query)).toMatchObject({ total: 0, packIndex: { checked: 12, scanned: 12 } });
    expect(await reopened.refresh(scope)).toMatchObject({ checked: 13, scanned: 13, canContinue: false });
    expect((await reopened.search(query)).projects.map(pack => pack.id)).toEqual(['Pack12']);
    expect(findPacks.mock.calls.map(([, offset]) => offset)).toEqual([0, 12]);
    expect(inspect).toHaveBeenCalledTimes(13);
  } finally { await reopened.shutdown(); }
  const saved = await PackIndex.open(root); indexes.push(saved);
  expect(saved.coverage(scope)).toMatchObject({ checked: 13, scanned: 13 });
});

it('refreshes popular and recently updated packs independently of searches and publishes only after saving', async () => {
  const root = await testRoot();
  const scope = { provider: 'modrinth', query: '' } as const;
  const project: CatalogProject = { provider: scope.provider, projectType: 'modpack', id: 'Pack', title: 'Pack', slug: 'pack', description: '', author: 'Test', categories: [], loaders: [], gameVersions: [], screenshots: [], downloads: 100, updatedAt: '2026-12-10', websiteUrl: 'https://modrinth.com' };
  const query = { ...scope, type: 'modpack', modFilter: { modId: 'OldMod', mode: 'include' } } as const;
  let current = project;
  const findPacks = vi.fn(async (_scope, offset: number, _limit: number, _signal: AbortSignal, order: string) => ({ projects: [order === 'downloads' ? project : current], total: 1, offset }));
  const inspect = vi.fn(async (candidate: CatalogProject) => ({ project: candidate, modIds: [candidate.updatedAt === project.updatedAt ? 'OldMod' : 'NewMod'], complete: true }));
  const published = vi.fn();
  const indexer = new PackIndexer({ root, findPacks, inspect, onPublish: published });
  let notifyWrite!: () => void; let finishWrite!: () => void;
  const publishStarted = new Promise<void>(resolve => { notifyWrite = resolve; });
  const releasePublish = new Promise<void>(resolve => { finishWrite = resolve; });
  let restoreRename: (() => void) | undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    indexer.start(() => ['modrinth']);
    expect((await indexer.search(query)).total).toBe(0);
    expect(findPacks).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(2));
    expect((await indexer.search(query)).total).toBe(1);
    expect(inspect).toHaveBeenCalledTimes(1);

    const realRename = fs.rename;
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (source, destination) => {
      notifyWrite();
      await releasePublish;
      await realRename(source, destination);
    });
    restoreRename = () => rename.mockRestore();
    current = { ...project, updatedAt: '2026-12-15' };
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await publishStarted;
    expect((await indexer.search(query)).total).toBe(1);
    expect(published).toHaveBeenCalledTimes(2);
    finishWrite();
    await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(3));
    expect((await indexer.search(query)).total).toBe(0);
    expect((await indexer.search({ ...query, modFilter: { modId: 'NewMod', mode: 'include' } })).total).toBe(1);
    expect(findPacks.mock.calls.map(call => call[4])).toEqual(['downloads', 'updated', 'updated']);
    await indexer.shutdown();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(findPacks).toHaveBeenCalledTimes(3);
  } finally {
    finishWrite();
    restoreRename?.();
    vi.useRealTimers();
    await indexer.shutdown();
  }
});

it('cancels automatic scans when disabled, keeps manual scans usable and can restart', async () => {
  const scope = { provider: 'modrinth', query: '' } as const;
  let active!: AbortSignal;
  const findPacks = vi.fn(async (_scope, offset: number, _limit: number, signal: AbortSignal) => {
    if (!active) {
      active = signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      signal.throwIfAborted();
    }
    return { projects: [], total: 0, offset };
  });
  const indexer = new PackIndexer({ root: await testRoot(), findPacks, inspect: vi.fn() });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(findPacks).not.toHaveBeenCalled();
    indexer.start(() => ['modrinth']);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(findPacks).toHaveBeenCalledOnce());
    indexer.stop();
    expect(active.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(findPacks).toHaveBeenCalledOnce();
    await indexer.refresh({ ...scope, query: 'user search' }, true);
    expect(findPacks).toHaveBeenCalledTimes(2);
    indexer.start(() => ['modrinth']);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(findPacks).toHaveBeenCalledTimes(4));
  } finally {
    await indexer.shutdown();
    vi.useRealTimers();
  }
});

it('lets a manual search check again after a completed scope expires', async () => {
  const scope = { provider: 'modrinth', query: 'rare pack' } as const;
  const findPacks = vi.fn(async () => ({ projects: [], total: 0, offset: 0 }));
  const indexer = new PackIndexer({ root: await testRoot(), findPacks, inspect: vi.fn() });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    expect((await indexer.refresh(scope, true)).canContinue).toBe(false);
    await indexer.refresh(scope, true);
    expect(findPacks).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    const result = await indexer.search({ ...scope, type: 'modpack', modFilter: { modId: 'AnotherMod', mode: 'include' } });
    expect(result.packIndex?.canContinue).toBe(true);
    await indexer.refresh(scope, true);
    expect(findPacks).toHaveBeenCalledTimes(2);
  } finally {
    await indexer.shutdown();
    vi.useRealTimers();
  }
});

it('replaces old release membership and text together and separates provider identities', async () => {
  const index = await PackIndex.open(await testRoot()); indexes.push(index);
  const project: CatalogProject = { provider: 'modrinth', projectType: 'modpack', id: 'Pack', title: 'Before', slug: 'test', description: '', author: 'Test', categories: [], loaders: [], gameVersions: [], screenshots: [], downloads: 2, websiteUrl: 'https://modrinth.com' };
  const scope = { provider: project.provider, query: '' };
  const scan = { next_offset: 1, total: 1, started_at: Date.now() };
  const release: CatalogVersion = { provider: 'modrinth', id: 'Current', projectId: project.id, name: 'Current', version: '1', files: [], dependencies: [], gameVersions: [], loaders: [], publishedAt: '', releaseType: 'release' };
  await index.save(scope, scan, [{ project, release, modIds: ['99'], complete: true }], [project], scan.started_at);
  const changed = { ...project, title: 'After' };
  await index.save(scope, scan, [{ project: changed, release: { ...release, id: 'Next' }, modIds: ['New'], complete: true }], [changed], scan.started_at);
  const query = { ...scope, type: 'modpack', modFilter: { modId: '99', mode: 'include' } } as const;
  expect(index.search(query).total).toBe(0);
  expect(index.search({ ...query, query: 'before', modFilter: { modId: 'New', mode: 'include' } }).total).toBe(0);
  expect(index.search({ ...query, query: 'afte', modFilter: { modId: 'New', mode: 'include' } }).total).toBe(1);
  expect(index.search({ ...query, provider: 'curseforge', modFilter: { modId: 'New', mode: 'include' } }).total).toBe(0);
  expect(index.coverage(scope)).toMatchObject({ checked: 1, complete: 1 });
});

it('validates membership IPC inputs and the provider ID format', () => {
  expect(() => validateCommand('catalog.search', { provider: 'modrinth', query: '', type: 'mod', modFilter: { modId: 'a', mode: 'include' } })).toThrow();
  expect(() => validateCommand('catalog.search', { provider: 'curseforge', query: '', type: 'modpack', modFilter: { modId: 'abc', mode: 'exclude' } })).toThrow();
  expect(() => validateCommand('catalog.indexPacks', { provider: 'modrinth', query: '', unexpected: true })).toThrow();
});
