import { u2, u4 } from './legacy-forge-class';
const b = (...value: number[]) => Buffer.from(value);
const join = (...value: Buffer[]) => Buffer.concat(value);
interface Pool { clazz(value: string): number; string(value: string): number; method(owner: string, name: string, descriptor: string): number; field(owner: string, name: string, descriptor: string): number; }
interface Method { name: string; descriptor: string; code(pool: Pool): Buffer; handlers?: boolean; }
function classFile(className: string, parent: string, interfaces: string[], methods: Method[]) {
  const constants: Buffer[] = [];
  const add = (value: Buffer) => { constants.push(value); return constants.length; };
  const utf8 = (value: string) => { const data = Buffer.from(value, 'utf8'); return add(join(b(1), u2(data.length), data)); };
  const clazz = (value: string) => add(join(b(7), u2(utf8(value))));
  const reference = (tag: number, owner: string, name: string, descriptor: string) => add(join(b(tag), u2(clazz(owner)), u2(add(join(b(12), u2(utf8(name)), u2(utf8(descriptor)))))));
  const pool: Pool = { clazz, string: value => add(join(b(8), u2(utf8(value)))), method: (owner, name, descriptor) => reference(10, owner, name, descriptor), field: (owner, name, descriptor) => reference(9, owner, name, descriptor) };
  const classIndex = clazz(className), superIndex = clazz(parent), interfaceIndexes = interfaces.map(clazz);
  const definitions = methods.map(method => {
    const code = method.code(pool), handler = method.handlers ? join(u2(1), u2(0), u2(code.length), u2(0), u2(0)) : u2(0);
    const body = join(u2(16), u2(4), u4(code.length), code, handler, u2(0));
    return join(u2(1), u2(utf8(method.name)), u2(utf8(method.descriptor)), u2(1), u2(utf8('Code')), u4(body.length), body);
  });
  return join(u4(0xcafebabe), u2(0), u2(52), u2(constants.length + 1), ...constants, u2(0x21), u2(classIndex), u2(superIndex), u2(interfaceIndexes.length), ...interfaceIndexes.map(u2), u2(0), u2(definitions.length), ...definitions, u2(0));
}

export function corePluginClass(options: { conditional?: boolean; classLiteral?: boolean; dynamic?: boolean; loop?: boolean; wrongInterface?: boolean; handlers?: boolean; noContainer?: boolean; className?: string; container?: string } = {}) {
  return classFile(options.className || 'example/CorePlugin', 'java/lang/Object', options.wrongInterface ? [] : ['net/minecraftforge/fml/relauncher/IFMLLoadingPlugin'], [{ name: 'getModContainerClass', descriptor: '()Ljava/lang/String;', handlers: options.handlers, code(pool) {
    if (options.noContainer) return b(1, 176);
    if (options.loop) return join(b(167), u2(0));
    if (options.dynamic) return join(b(184), u2(pool.method('example/Runtime', 'containerName', '()Ljava/lang/String;')), b(176));
    const name = options.container || 'example.CoreContainer';
    const returned = options.classLiteral ? join(b(19), u2(pool.clazz(name.replaceAll('.', '/'))), b(182), u2(pool.method('java/lang/Class', 'getName', '()Ljava/lang/String;')), b(176)) : join(b(19), u2(pool.string(name)), b(176));
    return options.conditional ? join(b(184), u2(pool.method('example/CorePlugin', 'enabled', '()Z')), b(153), u2(3 + returned.length), returned, b(1, 176)) : returned;
  } }]);
}

export function mixinBridgeClasses() {
  const tweaker = 'org/spongepowered/asm/launch/MixinTweaker';
  const agent = 'org/spongepowered/asm/launch/platform/MixinPlatformAgentFMLLegacy';
  return {
    [tweaker+'.class']: classFile(tweaker, 'java/lang/Object', ['net/minecraft/launchwrapper/ITweaker'], []),
    [agent+'.class']: classFile(agent, 'java/lang/Object', [], [{
      name:'injectCorePlugin', descriptor:'()Lnet/minecraft/launchwrapper/ITweaker;',
      code:pool=>join(b(19),u2(pool.string('FMLCorePlugin')),b(87,19),u2(pool.string('loadCoreMod')),b(87,1,176)),
    }]),
  };
}

export function coreContainerClass(options: { className?: string; id?: string; noId?: boolean; noVersion?: boolean; wrongSuperclass?: boolean; dynamicGetter?: boolean; unknownMutation?: boolean; dependencies?: boolean; branch?: boolean; handlers?: boolean; decoyLiteral?: boolean; overwrite?: boolean; displayFields?:boolean; dynamicRequirements?:boolean } = {}) {
  const owner = 'net/minecraftforge/fml/common/ModMetadata', dummy = 'net/minecraftforge/fml/common/DummyModContainer';
  const methods: Method[] = [{ name: '<init>', descriptor: '()V', handlers: options.handlers, code(pool) {
    const output = [join(b(42, 187), u2(pool.clazz(owner)), b(89, 183), u2(pool.method(owner, '<init>', '()V')), b(183), u2(pool.method(dummy, '<init>', `(L${owner};)V`)), b(42, 182), u2(pool.method(dummy, 'getMetadata', `()L${owner};`)), b(76))];
    const field = (name: string, value: string) => join(b(43, 19), u2(pool.string(value)), b(181), u2(pool.field(owner, name, 'Ljava/lang/String;')));
    if (options.decoyLiteral) output.push(join(b(19), u2(pool.string('fake_modid')), b(87)));
      if (options.displayFields) output.push(join(b(178),u2(pool.field('example/CorePlugin','LOGGER','Lorg/apache/logging/log4j/Logger;')),b(87,43,180),u2(pool.field(owner,'authorList','Ljava/util/List;')),b(87)));
    if (!options.noId) output.push(field('modId', options.id || 'realcore'));
    output.push(field('name', 'Real Core'));
    if (!options.noVersion) output.push(field('version', '0.12.0'));
    if (options.overwrite) output.push(join(b(43, 184), u2(pool.method('example/Dynamic', 'id', '()Ljava/lang/String;')), b(181), u2(pool.field(owner, 'modId', 'Ljava/lang/String;'))));
    if (options.unknownMutation) output.push(join(b(43, 184), u2(pool.method('example/Dynamic', 'mutate', `(L${owner};)V`))));
    if (options.dependencies) output.push(join(b(43, 1, 181), u2(pool.field(owner, 'requiredMods', 'Ljava/util/Set;'))));
    if (options.branch) output.push(join(b(3, 153), u2(3)));
    output.push(b(177)); return Buffer.concat(output);
  } }];
  if (options.dynamicGetter) methods.push({ name: 'getModId', descriptor: '()Ljava/lang/String;', code: pool => join(b(19), u2(pool.string('dynamic')), b(176)) });
    if (options.dynamicRequirements) methods.push({ name:'getRequirements', descriptor:'()Ljava/util/Set;', code:()=>b(1,176) });
  return classFile(options.className || 'example/CoreContainer', options.wrongSuperclass ? 'java/lang/Object' : dummy, [], methods);
}
