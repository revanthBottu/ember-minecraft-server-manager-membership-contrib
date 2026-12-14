import { describe, expect, it } from 'vitest';
import { compareMavenVersions, satisfiesMavenVersion } from '../src/main/compatibility/maven-version';
import { checkCompatibility, satisfiesVersion } from '../src/main/compatibility/check';
import type { ModMetadata, ModRecord } from '../src/shared/types';

describe('Maven qualifier and numeric ordering', () => {
  it.each<[string, string, number]>([
    ['1801.0.3-build.109', '1801.0.3', 1],
    ['1.0-build.109', '1.0-sp', 1],
    ['1.0-alpha1', '1.0-beta1', -1],
    ['1.0-beta2', '1.0-m1', -1],
    ['1.0-m1', '1.0-rc1', -1],
    ['1.0-rc1', '1.0-SNAPSHOT', -1],
    ['1.0-SNAPSHOT', '1.0', -1],
    ['1.0', '1.0-sp', -1],
    ['1.0-ga', '1.0', 0],
    ['1.0-FINAL', '1.0-release', 0],
    ['1.0-cr1', '1.0-rc1', 0],
    ['1.0a1', '1.0-alpha-1', 0],
    ['1.0b1', '1.0-beta-1', 0],
    ['1.0m1', '1.0-milestone-1', 0],
    ['1.0-a', '1.0', 1],
    ['1.0.0.0', '1', 0],
    ['1-0', '1', 0],
    ['1.0-foo.2', '1.0-foo.10', -1],
    ['1.0-1', '1.0.1', -1],
    ['1.0.99999999999999999999', '1.0.100000000000000000000', -1],
    ['1.20.1-1.5.2-neoforge', '1.20.1-', 1],
  ])('%s compared with %s is %i', (left, right, order) => {
    expect(compareMavenVersions(left, right)).toBe(order); expect(compareMavenVersions(right, left)).toBe(-order || 0);
  });
});

describe('loader-specific dependency constraints', () => {
  function record(id: string, loader: string, depends: ModMetadata['depends'], breaks: ModMetadata['breaks'] = {}, version = '1.0.0'): ModRecord {
    const metadata: ModMetadata = { id, name: id, loader, version, environment: 'both', depends, breaks, provides: [], file: `${id}.jar` };
    return { id, name: id, version, file: metadata.file, enabled: true, metadata };
  }
  it.each(['forge', 'neoforge'] as const)('treats bare %s versions as recommendations while exact brackets remain mandatory', kind => {
    const server = { kind, minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 };
    const recommended = record('sample', kind, { [kind]: '1.20.1-47.4.12' });
    expect(checkCompatibility([recommended], server).filter(issue => issue.severity === 'error')).toEqual([]);
    const exact = record('sample', kind, { [kind]: '[47.4.12]' });
    expect(checkCompatibility([exact], server).some(issue => issue.code === 'dependency-version')).toBe(true);
    const missing = record('sample', kind, { actual_missing_library: '1.0' });
    expect(checkCompatibility([missing], server).some(issue => issue.code === 'missing-dependency')).toBe(true);
  });
  it('preserves Fabric exact versions and Forge versus Fabric conflict semantics', () => {
    const fabric = { kind: 'fabric' as const, minecraftVersion: '1.20.1', loaderVersion: '0.16.14', javaVersion: 17 };
    expect(checkCompatibility([record('sample', 'fabric', { minecraft: '1.20.2' })], fabric).some(issue => issue.code === 'dependency-version')).toBe(true);
    const forge = { kind: 'forge' as const, minecraftVersion: '1.20.1', loaderVersion: '47.4.20', javaVersion: 17 };
    expect(checkCompatibility([record('sample', 'forge', {}, { other: '2.0.0' }), record('other', 'forge', {}, {}, '1.0.0')], forge).some(issue => issue.code === 'incompatible')).toBe(true);
    expect(checkCompatibility([record('sample', 'fabric', {}, { other: '2.0.0' }), record('other', 'fabric', {}, {}, '1.0.0')], fabric).some(issue => issue.code === 'incompatible')).toBe(false);
  });
});

describe('Maven interval matching', () => {
  it.each<[string, string, boolean]>([
    ['1801.0.3-build.109', '[1801.0.3,)', true],
    ['1801.0.3-beta.1', '[1801.0.3,)', false],
    ['1.20.1-1.5.2-neoforge', '[1.20.1-,)', true],
    ['1.20.1-1.5.2-neoforge', '[1.20.1,]', true],
    ['21.1.268', '[21-beta,)', true],
    ['1.0-final', '[1.0]', true],
    ['1.2', '(,1.0],[1.2,)', true],
    ['1.1', '(,1.0],[1.2,)', false],
    ['2.0', '[1.0,2.0)', false],
    ['2.0', '(1.0,2.0]', true],
    ['1.0', '(1.0,2.0]', false],
    ['47.4.20', '1.20.1-47.4.12', true],
  ])('%s satisfies %s: %s', (version, range, expected) => expect(satisfiesMavenVersion(version, range)).toBe(expected));
  it.each(['[1.0,2.0', '(1.0)', '[1,1]', '[2,1]', '[1,3],[2,4]', '[1,2]garbage', '(,)', '[1,2,3]'])('leaves malformed range %s unverified', range => {
    expect(satisfiesMavenVersion('1.5', range)).toBeUndefined();
  });
  it('bounds hostile metadata and retains uncertainty for unknown versions', () => {
    expect(compareMavenVersions('1-'.repeat(200), '1')).toBeUndefined();
    expect(satisfiesMavenVersion('unknown', '[1,)')).toBeUndefined();
    expect(satisfiesMavenVersion('1', '[1,2]'.repeat(900))).toBeUndefined();
  });
  it('matches the legacy/current Maven list fix and retains uncertainty without a known dialect', () => {
    expect(compareMavenVersions('1-0.1', '1', '3.6')).toBe(0);
    expect(compareMavenVersions('1-0.1', '1', '3.8')).toBe(1);
    expect(compareMavenVersions('1-0.1', '1')).toBeUndefined();
    expect(satisfiesMavenVersion('1-0.1', '[1]', '3.6')).toBe(true);
    expect(satisfiesMavenVersion('1-0.1', '[1]', '3.8')).toBe(false);
    expect(satisfiesMavenVersion('1-0.1', '[1]')).toBeUndefined();
    expect(satisfiesMavenVersion('1-0.1', '[1,)')).toBe(true);
  });
  it('routes Maven brackets before semver normalization and leaves Fabric predicates unchanged', () => {
    expect(satisfiesVersion('1801.0.3-build.109', '[1801.0.3,)')).toBe(true);
    expect(satisfiesVersion('1.0.0-build.1', '>=1.0.0')).toBe(false);
    expect(satisfiesVersion('1.0.0-build.1', '[1.0.0,)')).toBe(true);
    expect(satisfiesVersion('1.20.1', '>=1.20-')).toBe(true);
  });
});
