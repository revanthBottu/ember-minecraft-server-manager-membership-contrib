import type { CatalogService } from '../contracts';
import type { CatalogDependency, CatalogProject, CatalogVersion, PackIndexScope, Provider, SearchQuery, SearchResult } from '../../shared/types';
import { requestJson, safeImage } from './http';
import { PackIndexer, type IndexedPack } from './pack-index';
import { inspectPackArchive } from './pack-contents';

const MR = 'https://api.modrinth.com/v2';
const CF = 'https://api.curseforge.com/v1';
const LOADERS = ['fabric', 'forge', 'neoforge', 'quilt', 'paper', 'purpur', 'folia', 'spigot', 'bukkit', 'velocity', 'bungeecord'];
const CF_LOADERS: Record<string, number> = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };
interface MRProject {
  id?: string; project_id?: string; slug: string; title: string; description: string; author?: string; team?: string;
  icon_url?: string; featured_gallery?: string; gallery?: (string | { url: string; featured?: boolean })[]; downloads: number;
  follows?: number; followers?: number; categories?: string[]; display_categories?: string[]; versions?: string[];
  game_versions?: string[]; loaders?: string[]; date_modified?: string; updated?: string; date_created?: string; published?: string; server_side?: string;
  environment?: string; body?: string; project_type?: string;
}
interface MRVersion {
  id: string; project_id: string; name: string; version_number: string; game_versions: string[]; loaders: string[];
  date_published: string; version_type: 'release' | 'beta' | 'alpha';
  files: { filename: string; url: string; size: number; hashes: Record<string, string>; primary?: boolean }[];
  dependencies?: { project_id?: string; version_id?: string; dependency_type: CatalogDependency['type'] }[];
}
interface CFFile {
  id: number; modId: number; displayName: string; fileName: string; fileLength: number; downloadUrl?: string | null;
  hashes?: { algo: number; value: string }[]; gameVersions: string[]; fileDate: string; releaseType: number;
  dependencies?: { modId: number; relationType: number }[]; serverPackFileId?: number; isServerPack?: boolean;
}
interface CFProject {
  id: number; slug: string; name: string; summary: string; authors?: { name: string }[]; logo?: { url: string; thumbnailUrl: string };
  screenshots?: { url: string; thumbnailUrl: string }[]; downloadCount: number; categories?: { id: number; name: string; slug: string }[];
  latestFilesIndexes?: { gameVersion: string; modLoader?: number }[]; dateModified: string; dateCreated?: string; links?: { websiteUrl: string }; classId: number;
}

function serverSide(project: MRProject): CatalogProject['serverSide'] {
  if (['required', 'optional', 'unsupported'].includes(project.server_side ?? '')) return project.server_side as CatalogProject['serverSide'];
  if (project.environment?.includes('client_only') || project.environment === 'singleplayer_only') return project.environment === 'client_only_server_optional' ? 'optional' : 'unsupported';
  if (['server_only', 'dedicated_server_only', 'server_only_client_optional', 'client_and_server'].includes(project.environment ?? '')) return 'required';
  if (['client_or_server', 'client_or_server_prefers_both'].includes(project.environment ?? '')) return 'optional';
  return 'unknown';
}

export function mapModrinthProject(project: MRProject, type?: SearchQuery['type']): CatalogProject {
  const id = project.id ?? project.project_id;
  if (!id || !project.title) throw new Error('Modrinth returned a project without an ID or title.');
  const screenshots = (project.gallery ?? []).map(s => safeImage(typeof s === 'string' ? s : s.url)).filter((s): s is string => !!s);
  const featured = (project.gallery ?? []).find(s => typeof s !== 'string' && s.featured);
  const categories = [...new Set([...(project.categories ?? []), ...(project.display_categories ?? [])])];
  const kind = type ?? (project.project_type === 'modpack' ? 'modpack' : 'mod');
  return { id, provider: 'modrinth', slug: project.slug, title: project.title, description: project.description ?? '', author: project.author ?? 'Modrinth community',
    iconUrl: safeImage(project.icon_url), coverUrl: safeImage(project.featured_gallery) ?? (typeof featured === 'object' ? safeImage(featured.url) : screenshots[0]), screenshots,
    downloads: project.downloads ?? 0, follows: project.follows ?? project.followers, categories, gameVersions: project.game_versions ?? (project.project_id ? project.versions ?? [] : []),
    loaders: project.loaders ?? categories.filter(c => LOADERS.includes(c)), updatedAt: project.updated ?? project.date_modified, createdAt: project.date_created ?? project.published,
    serverSide: serverSide(project), body: project.body, websiteUrl: `https://modrinth.com/${kind === 'modpack' ? 'modpack' : 'mod'}/${encodeURIComponent(project.slug || id)}`, projectType: kind };
}

export function mapModrinthVersion(version: MRVersion): CatalogVersion {
  if (!version.id || !Array.isArray(version.files)) throw new Error('Modrinth returned invalid version metadata.');
  return { id: version.id, projectId: version.project_id, provider: 'modrinth', name: version.name, version: version.version_number,
    gameVersions: version.game_versions ?? [], loaders: version.loaders ?? [], publishedAt: version.date_published, releaseType: version.version_type,
    files: version.files.map(f => ({ name: f.filename, url: safeImage(f.url), size: f.size, hashes: f.hashes, primary: f.primary })),
    dependencies: (version.dependencies ?? []).map(d => ({ projectId: d.project_id, versionId: d.version_id, type: d.dependency_type })) };
}

export function mapCurseForgeProject(project: CFProject): CatalogProject {
  if (!project.id || !project.name) throw new Error('CurseForge returned a project without an ID or name.');
  const screenshots = (project.screenshots ?? []).map(s => safeImage(s.url)).filter((s): s is string => !!s);
  const type = project.classId === 4471 ? 'modpack' : project.classId === 5 ? 'plugin' : 'mod';
  return { id: String(project.id), provider: 'curseforge', slug: project.slug, title: project.name, description: project.summary ?? '', author: (project.authors ?? []).map(a => a.name).join(', ') || 'CurseForge community',
    iconUrl: safeImage(project.logo?.thumbnailUrl ?? project.logo?.url), coverUrl: screenshots[0], screenshots, downloads: project.downloadCount ?? 0,
    categories: (project.categories ?? []).map(c => c.name), categorySlugs: (project.categories ?? []).flatMap(c => [c.slug, String(c.id)]), gameVersions: [...new Set((project.latestFilesIndexes ?? []).map(f => f.gameVersion))],
    loaders: [...new Set((project.latestFilesIndexes ?? []).map(f => Object.keys(CF_LOADERS).find(k => CF_LOADERS[k] === f.modLoader)).filter((v): v is string => !!v))],
    updatedAt: project.dateModified, createdAt: project.dateCreated, serverSide: 'unknown', websiteUrl: safeImage(project.links?.websiteUrl) ?? `https://www.curseforge.com/minecraft/${type === 'modpack' ? 'modpacks' : type === 'plugin' ? 'bukkit-plugins' : 'mc-mods'}/${encodeURIComponent(project.slug)}`, projectType: type };
}

export function mapCurseForgeVersion(file: CFFile): CatalogVersion {
  if (!file.id || !file.fileName) throw new Error('CurseForge returned invalid file metadata.');
  const hashes: Record<string, string> = {};
  for (const hash of file.hashes ?? []) if (hash.algo === 1 || hash.algo === 2) hashes[hash.algo === 1 ? 'sha1' : 'md5'] = hash.value;
  const relations: Record<number, CatalogDependency['type']> = { 1: 'embedded', 2: 'optional', 3: 'required', 5: 'incompatible', 6: 'embedded' };
  return { id: String(file.id), projectId: String(file.modId), provider: 'curseforge', name: file.displayName, version: file.displayName,
    gameVersions: (file.gameVersions ?? []).filter(v => /^\d+\.\d+(?:\.\d+)?(?:[-+].*)?$/.test(v)), loaders: (file.gameVersions ?? []).map(v => v.toLowerCase()).filter(v => LOADERS.includes(v)),
    publishedAt: file.fileDate, releaseType: file.releaseType === 1 ? 'release' : file.releaseType === 2 ? 'beta' : 'alpha',
    files: [{ id: String(file.id), name: file.fileName, url: safeImage(file.downloadUrl), size: file.fileLength, hashes, primary: true }],
    dependencies: (file.dependencies ?? []).filter(d => relations[d.relationType]).map(d => ({ projectId: String(d.modId), type: relations[d.relationType] })),
    serverPackFileId: file.serverPackFileId ? String(file.serverPackFileId) : undefined };
}

export class Catalog implements CatalogService {
  private readonly packIndexer?: PackIndexer;
  constructor(private readonly options: { getCurseforgeKey: () => string | undefined; indexRoot?: string; wasmPath?: string; onIndexPublished?(): void }) {
    if (options.indexRoot) this.packIndexer = new PackIndexer({
      root: options.indexRoot, wasmPath: options.wasmPath,
      findPacks: (scope, offset, limit, signal, sort) => this.searchProvider({ ...scope, type: 'modpack', sort, offset, limit }, signal),
      inspect: (project, signal) => this.inspectPack(project, signal),
      onPublish: options.onIndexPublished,
    });
  }
  private cfHeaders(): Record<string, string> { const key = this.options.getCurseforgeKey()?.trim(); if (!key) throw new Error('Connect CurseForge in Settings using an authorized API key. Modrinth works without a key.'); return { 'x-api-key': key }; }
  async search(query: SearchQuery): Promise<SearchResult> {
    if (query.modFilter) {
      if (query.type !== 'modpack') throw new Error('Mod membership filters apply to modpacks.');
      if (!this.packIndexer) throw new Error('The modpack index is unavailable.');
      return this.packIndexer.search({ ...query, modFilter: query.modFilter });
    }
    return this.searchProvider(query);
  }
  async indexPacks(input: PackIndexScope & { advance?: boolean }) {
    if (!this.packIndexer) throw new Error('The modpack index is unavailable.');
    if (input.provider === 'curseforge') this.cfHeaders();
    return this.packIndexer.refresh(input, input.advance);
  }
  setIndexUpdates(enabled: boolean) {
    if (!enabled) return this.packIndexer?.stop();
    this.packIndexer?.start(() => this.options.getCurseforgeKey()?.trim() ? ['modrinth', 'curseforge'] : ['modrinth']);
  }
  async shutdown() { await this.packIndexer?.shutdown(); }
  private async searchProvider(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult> {
    const limit = Math.max(1, Math.min(50, query.limit ?? 20)); const offset = Math.max(0, query.offset ?? 0);
    if (query.provider === 'modrinth') {
      const facets: string[][] = [[`project_type:${query.type === 'modpack' ? 'modpack' : 'mod'}`]];
      if (query.minecraftVersion) facets.push([`versions:${query.minecraftVersion}`]);
      if (query.loader) facets.push([`categories:${query.loader}`]);
      else if (query.type === 'plugin') facets.push(['categories:paper', 'categories:spigot', 'categories:bukkit', 'categories:velocity', 'categories:purpur', 'categories:folia']);
      if (query.category) facets.push([`categories:${query.category}`]);
      const index = { relevance: 'relevance', downloads: 'downloads', updated: 'updated', newest: 'newest' }[query.sort ?? 'downloads'];
      const params = new URLSearchParams({ query: query.query, facets: JSON.stringify(facets), index, offset: String(offset), limit: String(limit) });
      const data = await requestJson<{ hits: MRProject[]; total_hits: number }>(`${MR}/search?${params}`, {}, 60_000, { signal });
      if (!Array.isArray(data.hits)) throw new Error('Invalid Modrinth search response.');
      return { projects: data.hits.map(p => mapModrinthProject(p, query.type)), total: data.total_hits, offset };
    }
    const params = new URLSearchParams({ gameId: '432', classId: query.type === 'modpack' ? '4471' : query.type === 'plugin' ? '5' : '6', searchFilter: query.query, index: String(offset), pageSize: String(limit), sortOrder: 'desc', sortField: String({ relevance: 1, downloads: 6, updated: 3, newest: 11 }[query.sort ?? 'downloads']) });
    if (query.minecraftVersion) params.set('gameVersion', query.minecraftVersion);
    if (query.loader && CF_LOADERS[query.loader]) params.set('modLoaderType', String(CF_LOADERS[query.loader]));
    if (query.category) {
      if (/^\d+$/.test(query.category)) params.set('categoryId', query.category);
      else {
        const categories = await requestJson<{ data: { id: number; slug: string; name: string }[] }>(`${CF}/categories?gameId=432`, this.cfHeaders(), 3_600_000, { signal });
        const category = categories.data.find(c => c.slug === query.category || c.name.toLowerCase() === query.category!.toLowerCase());
        if (category) params.set('categoryId', String(category.id));
      }
    }
    const data = await requestJson<{ data: CFProject[]; pagination: { totalCount: number } }>(`${CF}/mods/search?${params}`, this.cfHeaders(), 60_000, { signal });
    if (!Array.isArray(data.data)) throw new Error('Invalid CurseForge search response.');
    return { projects: data.data.map(mapCurseForgeProject), total: data.pagination?.totalCount ?? data.data.length, offset };
  }
  private async inspectPack(project: CatalogProject, signal: AbortSignal): Promise<IndexedPack> {
    const { provider, id } = project;
    let candidates: CatalogVersion[];
    let declaredMembers: (release: CatalogVersion) => string[];
    if (provider === 'modrinth') {
      candidates = await this.versions(provider, id, undefined, undefined, signal);
      declaredMembers = release => release.dependencies.flatMap(dep => dep.type === 'embedded' && dep.projectId ? [dep.projectId] : []);
    } else {
      this.numeric(id);
      const raw = await requestJson<{ data: CFFile[] }>(`${CF}/mods/${id}/files?pageSize=50&index=0`, this.cfHeaders(), 0, { signal, fresh: true });
      const files = raw.data.filter(file => !file.isServerPack && String(file.modId) === id && /\.zip$/i.test(file.fileName));
      candidates = files.map(mapCurseForgeVersion);
      declaredMembers = release => (files.find(file => String(file.id) === release.id)?.dependencies || []).flatMap(dep => dep.relationType === 6 ? [String(dep.modId)] : []);
    }
    candidates = candidates.filter(version => version.projectId === id).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.id.localeCompare(b.id));
    const release = candidates.find(version => version.releaseType === 'release') || candidates[0];
    if (!release) return { project, modIds: [], complete: false };
    const extension = provider === 'modrinth' ? /\.mrpack$/i : /\.zip$/i;
    const archives = release.files.filter(file => extension.test(file.name));
    const archive = archives.find(file => file.primary) || archives[0];
    if (archive?.url) {
      try { return { project, release, ...await inspectPackArchive(archive, provider, signal) }; }
      catch { signal.throwIfAborted(); }
    }
    // Declared inclusions can prove presence even when the provider restricts the archive.
    return { project, release, modIds: declaredMembers(release).filter(id => /^[a-zA-Z0-9]{1,64}$/.test(id)), complete: false };
  }
  async project(provider: Provider, id: string): Promise<CatalogProject> {
    if (provider === 'modrinth') {
      const raw = await requestJson<MRProject>(`${MR}/project/${encodeURIComponent(id)}`);
      const project = mapModrinthProject(raw);
      if (raw.team) {
        try { const members = await requestJson<{ role: string; user: { username: string } }[]>(`${MR}/team/${encodeURIComponent(raw.team)}/members`); project.author = members.filter(m => m.role === 'Owner').map(m => m.user.username).join(', ') || members[0]?.user.username || project.author; } catch { /* Core metadata remains usable if team lookup fails. */ }
      }
      return project;
    }
    this.numeric(id);
    const [raw, description] = await Promise.all([requestJson<{ data: CFProject }>(`${CF}/mods/${id}`, this.cfHeaders()), requestJson<{ data: string }>(`${CF}/mods/${id}/description`, this.cfHeaders())]);
    const project = mapCurseForgeProject(raw.data); project.body = description.data; return project;
  }
  async versions(provider: Provider, id: string, minecraftVersion?: string, loader?: string, signal?: AbortSignal): Promise<CatalogVersion[]> {
    if (provider === 'modrinth') {
      const params = new URLSearchParams(); if (minecraftVersion) params.set('game_versions', JSON.stringify([minecraftVersion])); if (loader) params.set('loaders', JSON.stringify([loader]));
      const raw = await requestJson<MRVersion[]>(`${MR}/project/${encodeURIComponent(id)}/version?${params}`, {}, signal ? 0 : 60_000, { signal, fresh: !!signal });
      if (!Array.isArray(raw)) throw new Error('Invalid Modrinth version response.');
      return raw.map(mapModrinthVersion);
    }
    this.numeric(id);
    const params = new URLSearchParams({ pageSize: '50', index: '0' });
    if (minecraftVersion) params.set('gameVersion', minecraftVersion); if (loader && CF_LOADERS[loader]) params.set('modLoaderType', String(CF_LOADERS[loader]));
    const result: CatalogVersion[] = [];
    // CurseForge caps pagination at 10,000. Keep metadata work bounded while covering historical releases.
    for (let page = 0; page < 20; page++) {
      params.set('index', String(page * 50));
      const raw = await requestJson<{ data: CFFile[]; pagination?: { totalCount: number } }>(`${CF}/mods/${id}/files?${params}`, this.cfHeaders());
      if (!Array.isArray(raw.data)) throw new Error('Invalid CurseForge file response.');
      result.push(...raw.data.filter(f => !f.isServerPack).map(mapCurseForgeVersion));
      if (raw.data.length < 50 || (page + 1) * 50 >= (raw.pagination?.totalCount ?? Infinity)) break;
    }
    return result.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  }
  async version(provider: Provider, projectId: string, versionId: string): Promise<CatalogVersion> {
    if (provider === 'modrinth') {
      const raw = await requestJson<MRVersion>(`${MR}/version/${encodeURIComponent(versionId)}`);
      if (raw.project_id !== projectId) {
        const project = await this.project(provider, projectId);
        if (project.id !== raw.project_id) throw new Error('Selected release does not belong to this project.');
      }
      return mapModrinthVersion(raw);
    }
    this.numeric(projectId); this.numeric(versionId);
    const raw = await requestJson<{ data: CFFile }>(`${CF}/mods/${projectId}/files/${versionId}`, this.cfHeaders());
    const mapped = mapCurseForgeVersion(raw.data);
    if (mapped.projectId !== projectId) throw new Error('Selected file does not belong to this project.');
    // Missing URLs indicate distribution restrictions. Never reconstruct a CDN URL.
    return mapped;
  }
  private numeric(id: string): void { if (!/^\d{1,14}$/.test(id)) throw new Error('CurseForge requires a numeric project or file ID.'); }
}
