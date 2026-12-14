import { describe, expect, it } from 'vitest';
import { parseLegacyCoreContainerClass, parseLegacyCorePluginClass } from '../src/main/compatibility/forge-legacy';
import { coreContainerClass, corePluginClass } from './helpers/legacy-core-class';

describe('manifest-reachable legacy Forge coremod declarations', () => {
  it('reads an IFMLLoadingPlugin constant container return without executing code', () => {
    expect(parseLegacyCorePluginClass(corePluginClass())).toEqual({ className: 'example.CorePlugin', containers: [{ className: 'example.CoreContainer', conditional: false }] });
    expect(parseLegacyCorePluginClass(corePluginClass({ noContainer: true }))).toEqual({ className: 'example.CorePlugin', containers: [] });
  });
  it('retains conditional registration when a class-literal getter branches to null', () => {
    expect(parseLegacyCorePluginClass(corePluginClass({ conditional: true, classLiteral: true }))).toEqual({ className: 'example.CorePlugin', containers: [{ className: 'example.CoreContainer', conditional: true }] });
  });
  it.each([{ wrongInterface: true }, { dynamic: true }, { loop: true }, { handlers: true }])('keeps unsupported plugin behavior unknown: %j', options => {
    expect(parseLegacyCorePluginClass(corePluginClass(options))).toBeUndefined();
  });
  it('extracts only literal metadata fields written to the actual DummyModContainer metadata', () => {
    expect(parseLegacyCoreContainerClass(coreContainerClass({ decoyLiteral: true }), 'core.jar', 'example.CoreContainer')).toMatchObject({ id: 'realcore', name: 'Real Core', version: '0.12.0', loader: 'forge', environment: 'unknown', file: 'core.jar' });
  });
  it('binds the internal class name to the exact manifest-reachable container', () => {
    expect(parseLegacyCoreContainerClass(coreContainerClass(), 'core.jar', 'example.OtherContainer')).toBeUndefined();
  });
  it('does not manufacture a version when the container never sets it', () => {
    expect(parseLegacyCoreContainerClass(coreContainerClass({ noVersion: true }), 'core.jar')).toMatchObject({ id: 'realcore', version: 'unknown' });
  });
  it.each([{ wrongSuperclass: true }, { dynamicGetter: true }, { unknownMutation: true }, { dependencies: true }, { branch: true }, { handlers: true }, { noId: true }, { overwrite: true }])('keeps dynamic or unproven container metadata unknown: %j', options => {
    expect(parseLegacyCoreContainerClass(coreContainerClass(options), 'core.jar')).toBeUndefined();
  });
  it('rejects class/attribute truncation at every boundary', () => {
    for (const data of [corePluginClass(), coreContainerClass()]) for (let end = 0; end < data.length; end++) expect(() => parseLegacyCorePluginClass(data.subarray(0, end))).toThrow(/Invalid legacy Forge class/);
  });
  it('bounds class size for both entry points', () => {
    const huge = Buffer.alloc(4 * 1024 * 1024 + 1);
    expect(() => parseLegacyCorePluginClass(huge)).toThrow(/4 MB/);
    expect(() => parseLegacyCoreContainerClass(huge, 'huge.jar')).toThrow(/4 MB/);
  });
});
