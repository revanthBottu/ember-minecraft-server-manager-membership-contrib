import { describe, it, expect, vi, afterEach } from 'vitest';
import { Catalog, mapCurseForgeProject, mapCurseForgeVersion, mapModrinthProject, mapModrinthVersion } from '../src/main/catalog';

afterEach(() => vi.unstubAllGlobals());
describe('catalog mapping', () => {
  it('normalizes Modrinth screenshots and environment without treating release IDs as MC versions', () => {
    const project = mapModrinthProject({ id: 'project1', slug: 'example', title: 'Example', description: 'A pack', downloads: 12, versions: ['release-id'], gallery: [{ url: 'https://cdn.modrinth.com/a.png', featured: true }, 'javascript:evil()'], environment: 'dedicated_server_only', game_versions: ['1.21.1'], loaders: ['fabric'], project_type: 'modpack' });
    expect(project.gameVersions).toEqual(['1.21.1']); expect(project.serverSide).toBe('required'); expect(project.screenshots).toEqual(['https://cdn.modrinth.com/a.png']); expect(project.projectType).toBe('modpack');
  });
  it('preserves required and incompatible provider dependencies', () => {
    const version = mapModrinthVersion({ id: 'version1', project_id: 'project1', name: 'Example 1', version_number: '1', game_versions: ['1.20.1'], loaders: ['fabric'], date_published: '2024-01-01', version_type: 'release', files: [{ filename: 'mod.jar', url: 'https://cdn.modrinth.com/mod.jar', size: 10, hashes: { sha1: 'a'.repeat(40) }, primary: true }], dependencies: [{ project_id: 'needed', dependency_type: 'required' }, { version_id: 'incompatible-version', dependency_type: 'incompatible' }] });
    expect(version.dependencies).toEqual([{ projectId: 'needed', versionId: undefined, type: 'required' }, { projectId: undefined, versionId: 'incompatible-version', type: 'incompatible' }]);
  });
  it('does not reconstruct restricted CurseForge download URLs', () => {
    const version = mapCurseForgeVersion({ id: 42, modId: 8, displayName: 'Release', fileName: 'pack.zip', fileLength: 100, downloadUrl: null, hashes: [{ algo: 1, value: '1'.repeat(40) }, { algo: 2, value: 'a'.repeat(32) }], gameVersions: ['1.20.1', 'Forge', 'Java 17'], fileDate: '2024-01-01', releaseType: 1, serverPackFileId: 43, dependencies: [{ modId: 99, relationType: 3 }, { modId: 88, relationType: 5 }, { modId: 77, relationType: 4 }] });
    expect(version.files[0].url).toBeUndefined(); expect(version.serverPackFileId).toBe('43'); expect(version.gameVersions).toEqual(['1.20.1']); expect(version.loaders).toEqual(['forge']); expect(version.dependencies).toHaveLength(2); expect(version.files[0].hashes.sha1).toHaveLength(40);
  });
  it('labels CurseForge server environment unknown rather than compatible', () => {
    const project = mapCurseForgeProject({ id: 5, slug: 'my-pack', name: 'Pack', summary: 'description', downloadCount: 123, dateModified: '2024', classId: 4471, latestFilesIndexes: [{ gameVersion: '1.21.1', modLoader: 6 }] });
    expect(project.serverSide).toBe('unknown'); expect(project.projectType).toBe('modpack'); expect(project.loaders).toEqual(['neoforge']);
  });
  it('provides an actionable missing key error without making a request', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    await expect(new Catalog({ getCurseforgeKey: () => undefined }).search({ provider: 'curseforge', query: 'test', type: 'modpack' })).rejects.toThrow('Connect CurseForge'); expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects a release from a different Modrinth project', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.includes('/version/') ? { id: 'wrong-version-test', project_id: 'other', name: 'Other', files: [] } : { id: 'requested', slug: 'requested', title: 'Requested', description: '', downloads: 0 }))));
    await expect(new Catalog({ getCurseforgeKey: () => undefined }).version('modrinth', 'requested', 'wrong-version-test')).rejects.toThrow('does not belong');
  });
});
