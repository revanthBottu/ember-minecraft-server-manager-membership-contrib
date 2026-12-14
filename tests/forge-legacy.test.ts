import { describe, expect, it } from 'vitest';
import { parseLegacyForgeClass, resolveLegacyForgeMetadata, type LegacyForgeAnnotation } from '../src/main/compatibility/forge-legacy';
import { legacyForgeClass, u2, u4 } from './helpers/legacy-forge-class';

const annotated = (extra: Partial<LegacyForgeAnnotation> = {}): LegacyForgeAnnotation => ({ className: 'example.RealMod', modid: 'realmod', ...extra });
const resolve = (extra: Partial<LegacyForgeAnnotation> = {}, info: unknown = [], options = {}) => resolveLegacyForgeMetadata([annotated(extra)], info, 'actual.jar', options)[0];

describe('bounded legacy Forge class annotation reader', () => {
  it('reads only actual legacy class-level @Mod values and preserves omitted defaults', () => {
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod', name: 'Actual mod', version: '1.2', useMetadata: false, clientSideOnly: true, dependencies: 'required-after:core@[2,)', acceptedMinecraftVersions: '[1.12.2]' }))).toEqual([{ className: 'example.RealMod', modid: 'realmod', name: 'Actual mod', version: '1.2', useMetadata: false, clientSideOnly: true, dependencies: 'required-after:core@[2,)', acceptedMinecraftVersions: '[1.12.2]' }]);
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod' }))).toEqual([annotated()]);
  });
  it('does not mistake modern value annotations, other annotations, or member annotations for legacy mods', () => {
    expect(parseLegacyForgeClass(legacyForgeClass({ value: 'modern' }))).toEqual([]);
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'unrelated' }, { descriptor: 'Lexample/Annotation;' }))).toEqual([]);
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'field' }, { fieldOnly: true }))).toEqual([]);
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'invisible' }, { invisible: true }))).toEqual([]);
  });
  it('decodes modified UTF-8 nulls, non-ASCII names, and supplementary characters', () => {
    expect(parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod', name: 'Möds \0 🌋' }))[0].name).toBe('Möds \0 🌋');
  });
  it('skips long/double constant-pool slots and unrelated structured annotation elements', () => {
    const result = parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod', unused: [3, { enum: 'Lexample/Side;', value: 'SERVER' }, { class: 'Ljava/lang/Object;' }, { annotation: 'Lexample/Other;', values: { nested: true } }] }, { wideConstants: true }));
    expect(result).toEqual([annotated()]);
  });
  it('rejects truncation at every byte boundary instead of accepting partial annotations', () => {
    const data = legacyForgeClass({ modid: 'realmod', dependencies: 'required:core' });
    for (let end = 0; end < data.length; end++) expect(() => parseLegacyForgeClass(data.subarray(0, end))).toThrow(/Invalid legacy Forge class/);
  });
  it('rejects malformed magic, constants, references, and trailing bytes', () => {
    const source = legacyForgeClass({ modid: 'realmod' });
    const magic = Buffer.from(source); magic[0] = 0; expect(() => parseLegacyForgeClass(magic)).toThrow(/magic/);
    const tag = Buffer.from(source); tag[10] = 255; expect(() => parseLegacyForgeClass(tag)).toThrow(/constant-pool tag/);
    const reference = Buffer.from(source); reference.writeUInt16BE(65535, reference.length - 2); expect(() => parseLegacyForgeClass(reference)).toThrow(/constant-pool reference/);
    expect(() => parseLegacyForgeClass(Buffer.concat([source, Buffer.from([0])]))).toThrow(/trailing class/);
    const wide = Buffer.concat([u4(0xcafebabe), u2(0), u2(52), u2(2), Buffer.from([5]), Buffer.alloc(8)]); expect(() => parseLegacyForgeClass(wide)).toThrow(/wide constant/);
  });
  it('rejects invalid modified UTF-8 and wrong annotation field types', () => {
    const source = legacyForgeClass({ modid: 'realmod' }); source[13] = 0; expect(() => parseLegacyForgeClass(source)).toThrow(/UTF-8/);
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: 7 }))).toThrow(/modid/);
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: '' }))).toThrow(/modid/);
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: 'valid', useMetadata: 'true' }))).toThrow(/useMetadata/);
  });
  it('bounds size, annotation recursion, duplicate values, and attributes', () => {
    expect(() => parseLegacyForgeClass(Buffer.alloc(4 * 1024 * 1024 + 1))).toThrow(/4 MB/);
    let value: any = true; for (let i = 0; i < 20; i++) value = [value];
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod', nested: value }))).toThrow(/nesting/);
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod' }, { duplicateElement: true }))).toThrow(/duplicate annotation element/);
    expect(() => parseLegacyForgeClass(legacyForgeClass({ modid: 'realmod' }, { duplicateAttribute: true }))).toThrow(/duplicate RuntimeVisibleAnnotations/);
  });
});

describe('Forge 1.12 annotation and mcmod.info precedence', () => {
  it('never creates a mod from placeholder/display metadata, including descriptor-only coremods', () => {
    const info = [{ modid: 'examplemod', name: 'Example Mod', version: '99', mcversion: '[1.9.4]' }];
    expect(resolveLegacyForgeMetadata([], info, 'library.jar')).toEqual([]);
    expect(resolve({ modid: 'playerbosses' }, info)).toMatchObject({ id: 'playerbosses', name: 'playerbosses', version: '1.0', depends: {} });
  });
  it('uses matching metadata name, annotation version, and ignores display mcversion', () => {
    const metadata = resolve({ name: 'Annotation', version: '1.5.4', acceptedMinecraftVersions: '[1.12.2]' }, [{ modid: 'realmod', name: 'Authored', version: '1.5.2', mcversion: '[1.9.4]' }]);
    expect(metadata).toMatchObject({ name: 'Authored', version: '1.5.4', depends: { minecraft: '[1.12.2]' } });
    expect(resolve({ name: 'Annotation' }, [{ modid: 'realmod' }]).name).toBe('realmod');
  });
  it('resolves version.properties before matching metadata, then uses Forge fallback 1.0', () => {
    const info = { modList: [{ modid: 'realmod', version: 'metadata' }] };
    expect(resolve({}, info, { versionProperties: { 'realmod.version': 'properties' } }).version).toBe('properties');
    expect(resolve({ version: 'annotation' }, info, { versionProperties: { 'realmod.version': 'properties' } }).version).toBe('annotation');
    expect(resolve({}, info).version).toBe('metadata');
    expect(resolve().version).toBe('1.0');
  });
  it('ignores informational requiredMods unless useDependencyInformation is enabled', () => {
    const info = [{ modid: 'realmod', requiredMods: ['Forge', 'stale'], mcversion: 'stale' }];
    expect(resolve({ dependencies: 'required:forge@[14.23.4.2705,)' }, info).depends).toEqual({ forge: '[14.23.4.2705,)' });
    expect(resolve({ useMetadata: true }, info).depends).toEqual({});
  });
  it('honors metadata dependency information for omitted/true useMetadata but not explicit false', () => {
    const info = [{ modid: 'realmod', useDependencyInformation: true, requiredMods: ['actual@[2,3)'], dependencies: ['optional@[4,)'], dependants: ['other@[1,2]'] }];
    for (const useMetadata of [undefined, true]) expect(resolve({ useMetadata, dependencies: 'required:ignored' }, info)).toMatchObject({ depends: { actual: '[2,3)' }, optionalDependencies: { optional: '[4,)', other: '[1,2]' } });
    expect(resolve({ useMetadata: false, dependencies: 'required:annotation' }, info)).toMatchObject({ depends: { annotation: '*' }, optionalDependencies: {} });
  });
  it('enforces server requirements, retains optional version constraints, and ignores client instructions/order-only wildcards', () => {
    expect(resolve({ dependencies: 'required-client:client; required-after-server:core@[2,); before:optional@[1,3]; after:*; after:other; required:plain' })).toMatchObject({ depends: { core: '[2,)', plain: '*' }, optionalDependencies: { optional: '[1,3]', other: '*' } });
  });
  it('preserves additional distinct constraints as AND instead of broadening them to an OR', () => {
    expect(resolve({ dependencies: 'required:core@[1,);required:core@(,3];required:core@[1,);after:optional@[1,);before:optional@(,5]' })).toMatchObject({ depends: { core: '[1,)' }, optionalDependencies: { optional: '[1,)' }, legacyDependencyConstraints: [{ id: 'core', range: '(,3]', required: true }, { id: 'optional', range: '(,5]', required: false }] });
  });
  it.each(['[1.12]', '[1.12.1]', '[1.12,1.12.1]'])('uses Forge 1.12 patch compatibility for %s only in that family', acceptedMinecraftVersions => {
    expect(resolve({ acceptedMinecraftVersions }, [], { minecraftVersion: '1.12.2' }).depends.minecraft).toBe('[1.12,1.12.2]');
    expect(resolve({ acceptedMinecraftVersions }).depends.minecraft).toBe(acceptedMinecraftVersions);
    expect(resolve({ acceptedMinecraftVersions }, [], { minecraftVersion: '1.11.2' }).depends.minecraft).toBe(acceptedMinecraftVersions);
  });
  it('preserves explicit client/server declarations and rejects impossible dual-only declaration', () => {
    expect(resolve({ clientSideOnly: true }).environment).toBe('client');
    expect(resolve({ serverSideOnly: true }).environment).toBe('server');
    expect(resolve().environment).toBe('both');
    expect(() => resolve({ clientSideOnly: true, serverSideOnly: true })).toThrow(/both client-only and server-only/);
  });
  it('applies lowercase/64-character enforcement only to Forge versions that enforce it', () => {
    for (const modid of ['MixedCase', 'x'.repeat(65)]) {
      expect(parseLegacyForgeClass(legacyForgeClass({ modid }))[0].modid).toBe(modid);
      expect(resolve({ modid }, [], { minecraftVersion: '1.10.2' }).id).toBe(modid);
      expect(() => resolve({ modid }, [], { minecraftVersion: '1.11.2' })).toThrow(/modid/);
      expect(() => resolve({ modid }, [], { minecraftVersion: '1.12.2' })).toThrow(/modid/);
    }
  });
  it.each(['require:mod', 'required:*', 'client:mod', 'after-before:mod', 'required-required:mod', 'required-client-server:mod', 'after:*@[1,)', 'required:mod@x@y', 'required'])('rejects malformed Forge dependency syntax: %s', dependencies => {
    expect(() => resolve({ dependencies })).toThrow(/legacy Forge/);
  });
});
