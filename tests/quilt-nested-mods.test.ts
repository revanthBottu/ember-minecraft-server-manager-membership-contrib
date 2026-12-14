import { describe, expect, it } from 'vitest';
import { checkCompatibility } from '../src/main/compatibility/check';
import type { ModMetadata, ModRecord } from '../src/shared/types';

const server = { kind: 'quilt' as const, minecraftVersion: '1.19.2', loaderVersion: '0.19.0-beta.18', javaVersion: 17 };
function mod(id: string, fields: Partial<ModMetadata> = {}): ModMetadata {
  return {
    id, name: id, version: '1.0.2', file: id + '.jar', loader: 'quilt',
    environment: 'both', depends: {}, breaks: {}, provides: [], ...fields,
  };
}
function root(metadata: ModMetadata): ModRecord {
  const {id, name, version, file} = metadata;
  return {id, name, version, file, enabled: true, metadata};
}
const errors = (records: ModRecord[]) => checkCompatibility(records,server).filter(i => i.severity === 'error');
const client = mod('screen', {environment: 'client', provides: ['display']});
const api = root(mod('api', {depends: {screen: '*'}, nested: [client]}));

describe('Quilt nested modules on a dedicated server', () => {
  it('reports a matching bundled client module as excluded from the server', () => {
    expect(checkCompatibility([api],server)).toEqual([
      expect.objectContaining({severity: 'info', code: 'environment-dependency', modId: 'api', dependencyId: 'screen'}),
    ]);
  });

  it('keeps missing modules, unmatched versions and unverified aliases as errors', () => {
    const record = root(mod('api', {depends: {screen: '>=2', display: '*', absent: '*'}, nested: [client]}));
    expect(errors([record]).map(i => [i.code, i.dependencyId])).toEqual([
      ['missing-dependency','screen'], ['missing-dependency','display'], ['missing-dependency','absent'],
    ]);
  });

  it('never mistakes a disabled archive or a foreign loader module for an available client module', () => {
    const required = root(mod('required', {depends: {screen: '*'}}));
    for (const other of [
      {...api, enabled: false},
      {...api, file: api.file + '.disabled'},
      root(mod('foreign', {nested: [{...client,loader: 'forge'}]})),
    ]) {
      expect(errors([required,other])).toEqual([expect.objectContaining({code: 'missing-dependency', dependencyId: 'screen'})]);
    }
  });

  it('preserves checks on client-only roots and selected server dependencies', () => {
    expect(errors([root(client)])).toContainEqual(expect.objectContaining({code: 'client-only'}));
    const required = root(mod('required', {depends: {screen: '>=1'}, nested: [client]}));
    expect(errors([required,root(mod('screen', {version:'0.9.0'}))])).toEqual([
      expect.objectContaining({code: 'dependency-version', dependencyId: 'screen'}),
    ]);
  });

  it('does not change other loaders', () => {
    const forge = root(mod('api', {loader: 'forge', depends: {screen: '*'}, nested: [client]}));
    expect(checkCompatibility([forge], {...server,kind:'forge'})).toContainEqual(
      expect.objectContaining({severity:'error',code:'missing-dependency', dependencyId:'screen'}),
    );
  });
});

const adapter = (minecraft: string | string[], fields: Partial<ModMetadata> = {}) =>
  mod('adapter', {loader:'fabric', depends:{minecraft}, file:'pack.jar!/adapter-' + minecraft + '.jar', ...fields});
const pack = (...nested: ModMetadata[]) => root(mod('pack', {loader:'fabric', depends:{adapter:'*'}, nested}));
describe('Quilt with alternate nested Fabric adapters', () => {
  it('selects the adapter for this game and retains its aliases', () => {
    const matching = adapter(['1.19.1','1.19.2'], {provides:['current']});
    const old = adapter('1.19', {provides:['previous']});
    const consumer = root(mod('consumer', {depends:{current:'*'}, breaks:{previous:'*'}}));
    for (const nested of [[adapter('1.18.2'), old, matching], [old, matching], [matching, old]]) {
      expect(errors([consumer,pack(...nested)])).toEqual([]);
    }
  });

  it('uses Fabric equality for a two-component release, preserving explicit wildcards', () => {
    expect(errors([pack(adapter('1.19'),adapter('1.19.1'))])).toEqual([
      expect.objectContaining({code:'dependency-version', dependencyId:'minecraft'}),
    ]);
    expect(errors([pack(adapter('1.19'),adapter('1.19.x'))])).toEqual([]);
  });

  it('still checks the selected adapter for other requirements and incompatible mods', () => {
    const chosen = adapter('1.19.2', {depends:{minecraft:'1.19.2', missing:'*'},breaks:{pack:'*'}});
    expect(errors([pack(adapter('1.18.2'),chosen)]).map(i=>i.code)).toEqual(['missing-dependency','incompatible']);
  });

  it('does not substitute a nested adapter for a mandatory root or a different release', () => {
    expect(errors([root(adapter('1.18.2')),pack(adapter('1.19.2'))])).toContainEqual(
      expect.objectContaining({code:'dependency-version', dependencyId:'minecraft'}),
    );
    expect(errors([pack(adapter('1.18.2'),adapter('1.19.2',{version:'1.0.1'}))])).toContainEqual(
      expect.objectContaining({code:'dependency-version', dependencyId:'minecraft'}),
    );
  });
});
