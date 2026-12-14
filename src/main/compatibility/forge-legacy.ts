import { createHash } from 'node:crypto';
import type { ModMetadata } from '../../shared/types';

/** Values actually present in the class annotation; omitted Java defaults stay omitted. */
export interface LegacyForgeAnnotation {
  className: string;
  modid: string;
  name?: string;
  version?: string;
  useMetadata?: boolean;
  dependencies?: string;
  acceptedMinecraftVersions?: string;
  clientSideOnly?: boolean;
  serverSideOnly?: boolean;
}
export interface LegacyForgeOptions {
  versionProperties?: Record<string, string>;
  minecraftVersion?: string;
}

const MOD_DESCRIPTOR = 'Lnet/minecraftforge/fml/common/Mod;';
const MAX_CLASS_BYTES = 4 * 1024 * 1024;
const MAX_VALUES = 32768;
const invalid = (message: string): never => { throw new Error(`Invalid legacy Forge class: ${message}`); };

class Reader {
  offset = 0;
  constructor(readonly data: Buffer) {}
  remaining() { return this.data.length - this.offset; }
  take(size: number) {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining()) invalid('truncated class or attribute');
    const start = this.offset; this.offset += size; return this.data.subarray(start, this.offset);
  }
  u1() { return this.take(1).readUInt8(0); }
  u2() { return this.take(2).readUInt16BE(0); }
  u4() { return this.take(4).readUInt32BE(0); }
}

// JVMS CONSTANT_Utf8 uses modified UTF-8: U+0000 is C0 80 and supplementary
// characters are encoded as two UTF-16 surrogates, not four-byte UTF-8.
function modifiedUtf8(data: Buffer): string {
  const units: number[] = [];
  for (let offset = 0; offset < data.length;) {
    const first = data[offset++];
    if (first >= 1 && first <= 0x7f) units.push(first);
    else if ((first & 0xe0) === 0xc0) {
      const second = data[offset++];
      if (second === undefined || (second & 0xc0) !== 0x80) invalid('malformed modified UTF-8');
      const value = ((first & 0x1f) << 6) | (second & 0x3f);
      if (value !== 0 && value < 0x80) invalid('overlong modified UTF-8');
      units.push(value);
    } else if ((first & 0xf0) === 0xe0) {
      const second = data[offset++], third = data[offset++];
      if (second === undefined || third === undefined || (second & 0xc0) !== 0x80 || (third & 0xc0) !== 0x80) invalid('malformed modified UTF-8');
      const value = ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f);
      if (value < 0x800) invalid('overlong modified UTF-8');
      units.push(value);
    } else invalid('malformed modified UTF-8');
  }
  let value = '';
  for (let start = 0; start < units.length; start += 8192) value += String.fromCharCode(...units.slice(start, start + 8192));
  return value;
}

type Constant = { tag: number; value?: string | number; index?: number };
type AnnotationValue = string | number | boolean | null | AnnotationValue[] | { type: string; values: Map<string, AnnotationValue> };

/** Read class annotations without loading, linking, or executing Java bytecode. */
export function parseLegacyForgeClass(data: Buffer): LegacyForgeAnnotation[] {
  if (data.length > MAX_CLASS_BYTES) invalid('class exceeds the 4 MB inspection limit');
  const reader = new Reader(data);
  if (reader.u4() !== 0xcafebabe) invalid('bad class magic');
  reader.u2(); const major = reader.u2(); if (major < 45) invalid('unsupported class version');
  const count = reader.u2(); if (count < 1) invalid('empty constant pool');
  const pool: (Constant | undefined)[] = new Array(count);
  for (let index = 1; index < count; index++) {
    const tag = reader.u1();
    if (tag === 1) pool[index] = { tag, value: modifiedUtf8(reader.take(reader.u2())) };
    else if (tag === 3) pool[index] = { tag, value: reader.take(4).readInt32BE(0) };
    else if (tag === 4) { reader.take(4); pool[index] = { tag }; }
    else if (tag === 5 || tag === 6) {
      reader.take(8); pool[index] = { tag }; if (++index >= count) invalid('wide constant exceeds the pool');
    } else if ([7, 8, 16, 19, 20].includes(tag)) pool[index] = { tag, index: reader.u2() };
    else if ([9, 10, 11, 12, 17, 18].includes(tag)) { reader.take(4); pool[index] = { tag }; }
    else if (tag === 15) { reader.take(3); pool[index] = { tag }; }
    else invalid(`unknown constant-pool tag ${tag}`);
  }
  const constant = (index: number, tag: number) => {
    const value = pool[index]; if (!value || value.tag !== tag) invalid(`invalid constant-pool reference ${index}`); return value!;
  };
  const utf8 = (index: number) => constant(index, 1).value as string;
  reader.u2(); const classConstant = constant(reader.u2(), 7); const className = utf8(classConstant.index!).replaceAll('/', '.');
  const superClass = reader.u2(); if (superClass) constant(superClass, 7);
  for (let interfaces = reader.u2(); interfaces > 0; interfaces--) constant(reader.u2(), 7);
  const attributes = (source: Reader, visit?: (name: string, data: Buffer) => void) => {
    for (let remaining = source.u2(); remaining > 0; remaining--) {
      const name = utf8(source.u2()); const body = source.take(source.u4()); visit?.(name, body);
    }
  };
  // Fields/methods can have annotations too; only a class-level @Mod defines a mod.
  for (let group = 0; group < 2; group++) for (let members = reader.u2(); members > 0; members--) {
    reader.u2(); utf8(reader.u2()); utf8(reader.u2()); attributes(reader);
  }
  let valuesRead = 0;
  const budget = (depth: number) => { if (depth > 16 || ++valuesRead > MAX_VALUES) invalid('annotation nesting or element limit exceeded'); };
  const readAnnotation = (source: Reader, depth: number): { type: string; values: Map<string, AnnotationValue> } => {
    budget(depth); const type = utf8(source.u2()); const pairs = source.u2(); const values = new Map<string, AnnotationValue>();
    for (let index = 0; index < pairs; index++) {
      const name = utf8(source.u2()); if (values.has(name)) invalid('duplicate annotation element');
      values.set(name, readValue(source, depth + 1));
    }
    return { type, values };
  };
  const readValue = (source: Reader, depth: number): AnnotationValue => {
    budget(depth); const tag = String.fromCharCode(source.u1());
    if (tag === 's') return utf8(source.u2());
    if ('BCISZ'.includes(tag)) { const value = constant(source.u2(), 3).value as number; if (tag === 'Z') { if (value !== 0 && value !== 1) invalid('invalid boolean annotation value'); return value === 1; } return value; }
    if (tag === 'D' || tag === 'F' || tag === 'J') { constant(source.u2(), tag === 'D' ? 6 : tag === 'F' ? 4 : 5); return null; }
    if (tag === 'e') { utf8(source.u2()); utf8(source.u2()); return null; }
    if (tag === 'c') { utf8(source.u2()); return null; }
    if (tag === '@') return readAnnotation(source, depth + 1);
    if (tag === '[') { const size = source.u2(); if (size > MAX_VALUES - valuesRead) invalid('annotation element limit exceeded'); const result: AnnotationValue[] = []; for (let index = 0; index < size; index++) result.push(readValue(source, depth + 1)); return result; }
    return invalid(`unknown annotation tag ${tag}`);
  };
  const result: LegacyForgeAnnotation[] = []; let visible = false;
  attributes(reader, (name, body) => {
    if (name !== 'RuntimeVisibleAnnotations') return;
    if (visible) invalid('duplicate RuntimeVisibleAnnotations attribute'); visible = true;
    const source = new Reader(body); const annotations = source.u2(); if (annotations > 1024) invalid('too many annotations');
    for (let index = 0; index < annotations; index++) {
      const annotation = readAnnotation(source, 0);
      if (annotation.type !== MOD_DESCRIPTOR || !annotation.values.has('modid')) continue;
      const modid = annotation.values.get('modid');
      if (typeof modid !== 'string' || !modid) invalid('invalid legacy modid');
      const output: LegacyForgeAnnotation = { className, modid: modid as string };
      for (const key of ['name', 'version', 'dependencies', 'acceptedMinecraftVersions'] as const) if (annotation.values.has(key)) {
        const value = annotation.values.get(key); if (typeof value !== 'string') invalid(`invalid ${key} annotation value`); output[key] = value as string;
      }
      for (const key of ['useMetadata', 'clientSideOnly', 'serverSideOnly'] as const) if (annotation.values.has(key)) {
        const value = annotation.values.get(key); if (typeof value !== 'boolean') invalid(`invalid ${key} annotation value`); output[key] = value as boolean;
      }
      result.push(output);
    }
    if (source.remaining()) invalid('trailing annotation bytes');
  });
  if (reader.remaining()) invalid('trailing class bytes');
  return result;
}

type LegacyDependency = { id: string; range: string; required: boolean };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === 'string' ? value : '';
const split = (value: string, separator: string) => value.split(separator).map(part => part.trim()).filter(Boolean);
function reference(value: string, required: boolean): LegacyDependency {
  const parts = split(value, '@');
  if (!parts.length || parts.length > 2) throw new Error(`Invalid legacy Forge dependency reference: ${value}`);
  return { id: parts[0], range: parts[1] || '*', required };
}
function annotationDependencies(value: string): LegacyDependency[] {
  if (value.length > 65535) throw new Error('Legacy Forge dependency string exceeds inspection limits.');
  const output: LegacyDependency[] = [];
  for (const dependency of split(value, ';')) {
    const parts = split(dependency, ':'); if (parts.length !== 2) throw new Error(`Invalid legacy Forge dependency: ${dependency}`);
    const instructions = split(parts[0], '-'); let side: string | undefined, order: string | undefined, required = false;
    const target = parts[1];
    if (target.startsWith('*') && target !== '*') throw new Error(`Invalid legacy Forge wildcard dependency: ${dependency}`);
    for (const instruction of instructions) {
      if (instruction === 'client' || instruction === 'server') { if (side) throw new Error(`Duplicate legacy Forge dependency side: ${dependency}`); side = instruction; }
      else if (instruction === 'before' || instruction === 'after') { if (order) throw new Error(`Duplicate legacy Forge dependency order: ${dependency}`); order = instruction; }
      else if (instruction === 'required') { if (required || target === '*') throw new Error(`Invalid required legacy Forge dependency: ${dependency}`); required = true; }
      else throw new Error(`Invalid legacy Forge dependency instruction: ${instruction}`);
    }
    if (!required && !order) throw new Error(`Missing legacy Forge dependency instruction: ${dependency}`);
    const parsed = reference(target, required);
    if (side !== 'client' && target !== '*') output.push(parsed);
  }
  return output;
}

/**
 * Match Forge 1.12's FMLModContainer.bindMetadata/DependencyParser. mcmod.info
 * describes an annotated mod; it cannot create a mod, and its mcversion is unused.
 * https://github.com/MinecraftForge/MinecraftForge/blob/1.12.x/src/main/java/net/minecraftforge/fml/common/FMLModContainer.java
 */
export function resolveLegacyForgeMetadata(annotations: LegacyForgeAnnotation[], mcmodInfo: unknown, file: string, options: LegacyForgeOptions = {}): ModMetadata[] {
  if (annotations.length > 4096) throw new Error('Too many legacy Forge mod annotations.');
  const listed = Array.isArray(mcmodInfo) ? mcmodInfo : object(mcmodInfo).modList;
  const metadata = new Map<string, Record<string, unknown>>();
  if (Array.isArray(listed)) for (const value of listed) { const entry = object(value); if (typeof entry.modid === 'string') metadata.set(entry.modid, entry); }
  return annotations.map(annotation => {
    const id = annotation.modid;
    if (!id || /^1\.(?:11|12)(?:\.|$)/.test(options.minecraftVersion || '') && (id.length > 64 || id !== id.toLowerCase())) throw new Error('Invalid legacy Forge modid.');
    if (annotation.clientSideOnly && annotation.serverSideOnly) throw new Error(`${id} claims to be both client-only and server-only.`);
    const info = metadata.get(id);
    const name = string(info ? info.name : annotation.name) || id;
    const version = annotation.version || options.versionProperties?.[`${id}.version`] || string(info?.version) || '1.0';
    const dependencies: LegacyDependency[] = [];
    if (annotation.useMetadata !== false && info?.useDependencyInformation === true) {
      for (const [key, required] of [['requiredMods', true], ['dependencies', false], ['dependants', false]] as const) {
        const values = info[key]; if (values !== undefined && !Array.isArray(values)) throw new Error(`Invalid legacy Forge ${key} in ${file}.`);
        if (Array.isArray(values)) for (const value of values) {
          if (typeof value !== 'string') throw new Error(`Invalid legacy Forge ${key} reference in ${file}.`);
          const parsed = reference(value, required); if (parsed.id !== '*') dependencies.push(parsed);
        }
      }
    } else dependencies.push(...annotationDependencies(annotation.dependencies || ''));
    let minecraft = annotation.acceptedMinecraftVersions;
    if (/^1\.12(?:\.|$)/.test(options.minecraftVersion || '') && ['[1.12]', '[1.12.1]', '[1.12,1.12.1]'].includes(minecraft || '')) minecraft = '[1.12,1.12.2]';
    if (minecraft) dependencies.push({ id: 'minecraft', range: minecraft, required: true });
    const depends: Record<string, string> = Object.create(null), optionalDependencies: Record<string, string> = Object.create(null);
    const legacyDependencyConstraints: LegacyDependency[] = [];
    for (const dependency of dependencies) {
      const target = dependency.required ? depends : optionalDependencies;
      if (target[dependency.id] === undefined) target[dependency.id] = dependency.range;
      else if (target[dependency.id] !== dependency.range && !legacyDependencyConstraints.some(other => other.id === dependency.id && other.range === dependency.range && other.required === dependency.required)) legacyDependencyConstraints.push(dependency);
    }
    return { id, name, version, loader: 'forge', environment: annotation.clientSideOnly ? 'client' : annotation.serverSideOnly ? 'server' : 'both', depends, optionalDependencies, legacyDependencyConstraints, breaks: {}, provides: [], file };
  });
}

interface CoreConstant extends Constant { second?: number; }
interface CoreMethod { name: string; descriptor: string; code?: Buffer; handlers: number; }
interface MemberReference { owner: string; name: string; descriptor: string; }
interface CoreClass {
  className: string;
  superName: string;
  interfaces: string[];
  methods: CoreMethod[];
  literal(index: number): unknown;
  member(index: number): MemberReference;
  classAt(index: number): string;
}
function coreClass(data: Buffer): CoreClass {
  if (data.length > MAX_CLASS_BYTES) invalid('class exceeds the 4 MB inspection limit');
  const reader = new Reader(data); if (reader.u4() !== 0xcafebabe) invalid('bad class magic'); reader.u2(); if (reader.u2() < 45) invalid('unsupported class version');
  const count = reader.u2(); if (!count) invalid('empty constant pool'); const pool: (CoreConstant | undefined)[] = new Array(count);
  for (let index = 1; index < count; index++) {
    const tag = reader.u1();
    if (tag === 1) pool[index] = { tag, value: modifiedUtf8(reader.take(reader.u2())) };
    else if (tag === 3) pool[index] = { tag, value: reader.take(4).readInt32BE(0) };
    else if (tag === 4) { reader.take(4); pool[index] = { tag }; }
    else if (tag === 5 || tag === 6) { reader.take(8); pool[index] = { tag }; if (++index >= count) invalid('wide constant exceeds the pool'); }
    else if ([7, 8, 16, 19, 20].includes(tag)) pool[index] = { tag, index: reader.u2() };
    else if ([9, 10, 11, 12, 17, 18].includes(tag)) pool[index] = { tag, index: reader.u2(), second: reader.u2() };
    else if (tag === 15) { reader.take(3); pool[index] = { tag }; }
    else invalid(`unknown constant-pool tag ${tag}`);
  }
  const at = (index: number, tags: number[]) => { const value = pool[index]; if (!value || !tags.includes(value.tag)) invalid(`invalid constant-pool reference ${index}`); return value!; };
  const utf8 = (index: number) => at(index, [1]).value as string;
  const classAt = (index: number) => utf8(at(index, [7]).index!);
  reader.u2(); const className = classAt(reader.u2()); const superIndex = reader.u2(), superName = superIndex ? classAt(superIndex) : '';
  const interfaces: string[] = []; for (let n = reader.u2(); n; n--) interfaces.push(classAt(reader.u2()));
  const attributes = (source: Reader, callback?: (name: string, body: Buffer) => void) => { for (let n = source.u2(); n; n--) { const name = utf8(source.u2()), body = source.take(source.u4()); callback?.(name, body); } };
  for (let n = reader.u2(); n; n--) { reader.u2(); utf8(reader.u2()); utf8(reader.u2()); attributes(reader); }
  const methods: CoreMethod[] = [];
  for (let n = reader.u2(); n; n--) {
    reader.u2(); const name = utf8(reader.u2()), descriptor = utf8(reader.u2()); let code: Buffer | undefined, handlers = 0;
    attributes(reader, (attribute, body) => {
      if (attribute !== 'Code') return; if (code) invalid('duplicate Code attribute');
      const source = new Reader(body); source.u2(); source.u2(); const length = source.u4(); if (length > 65535) invalid('method code exceeds JVM limits'); code = source.take(length);
      handlers = source.u2(); source.take(handlers * 8); attributes(source); if (source.remaining()) invalid('trailing Code attribute bytes');
    });
    methods.push({ name, descriptor, code, handlers });
  }
  attributes(reader); if (reader.remaining()) invalid('trailing class bytes');
  return {
    className, superName, interfaces, methods, classAt,
    literal(index) { const constant = at(index, [3, 4, 5, 6, 7, 8]); return constant.tag === 8 ? utf8(constant.index!) : constant.tag === 7 ? { className: classAt(index) } : constant.tag === 3 ? constant.value : undefined; },
    member(index) { const constant = at(index, [9, 10, 11]), nameAndType = at(constant.second!, [12]); return { owner: classAt(constant.index!), name: utf8(nameAndType.index!), descriptor: utf8(nameAndType.second!) }; },
  };
}

interface Instruction { offset: number; next: number; opcode: number; operand?: number; target?: number; }
/** Only the bounded, non-branching constructor subset and small getter branches are supported. */
function coreInstructions(code: Buffer): Instruction[] | undefined {
  const output: Instruction[] = []; const reader = new Reader(code);
  while (reader.remaining()) {
    if (output.length >= 4096) return undefined;
    const offset = reader.offset, opcode = reader.u1(); let operand: number | undefined, target: number | undefined;
    if ([16, 18, 21, 25, 54, 58, 188].includes(opcode)) operand = reader.u1();
    else if ([17, 19, 20, 178, 179, 180, 181, 182, 183, 184, 187, 189, 192, 193].includes(opcode)) operand = reader.u2();
    else if ([153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 198, 199].includes(opcode)) { const relative = reader.take(2).readInt16BE(0); target = offset + relative; }
    else if (opcode === 185) { operand = reader.u2(); reader.take(2); }
    else if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 26, 27, 28, 29, 42, 43, 44, 45, 59, 60, 61, 62, 75, 76, 77, 78, 83, 87, 89, 172, 176, 177].includes(opcode)) return undefined;
    output.push({ offset, opcode, operand, target, next: reader.offset });
  }
  const offsets = new Set(output.map(item => item.offset)); if (output.some(item => item.target !== undefined && !offsets.has(item.target))) invalid('branch target outside method instructions');
  return output;
}
const UNKNOWN = Symbol('unknown JVM value');
const THIS = Symbol('container instance');
type CoreValue = unknown;
function signature(descriptor: string): { arguments: number; returns: string } | undefined {
  const match = /^\(((?:\[*(?:[BCDFIJSZ]|L[^;]+;))*)\)(V|\[*(?:[BCDFIJSZ]|L[^;]+;))$/.exec(descriptor);
  if (!match) return undefined; const arguments_ = match[1].match(/\[*(?:[BCDFIJSZ]|L[^;]+;)/g) || [];
  if (arguments_.some(value => value === 'J' || value === 'D')) return undefined;
  return { arguments: arguments_.length, returns: match[2] };
}

export interface LegacyCorePluginDeclaration { className: string; containers: { className: string; conditional: boolean }[]; }
/** Only manifest-selected IFMLLoadingPlugin classes may supply these container candidates. */
export function parseLegacyCorePluginClass(data: Buffer): LegacyCorePluginDeclaration | undefined {
  const parsed = coreClass(data);
  if (!parsed.interfaces.includes('net/minecraftforge/fml/relauncher/IFMLLoadingPlugin')) return undefined;
  const method = parsed.methods.find(item => item.name === 'getModContainerClass' && item.descriptor === '()Ljava/lang/String;'); if (!method?.code || method.handlers) return undefined;
  const instructions = coreInstructions(method.code); if (!instructions?.length) return undefined;
  const byOffset = new Map(instructions.map(item => [item.offset, item]));
  const pending = [{ offset: 0, stack: [] as CoreValue[], seen: new Set<number>(), conditional: false }];
  const returns: { value: string | null; conditional: boolean }[] = []; let steps = 0;
  while (pending.length) {
    const state = pending.pop()!;
    while (true) {
      if (++steps > 1024 || state.seen.has(state.offset)) return undefined; state.seen.add(state.offset);
      const instruction = byOffset.get(state.offset); if (!instruction) return undefined; const { opcode, operand, next } = instruction; state.offset = next;
      if (opcode === 0) continue;
      if (opcode === 1) state.stack.push(null);
      else if (opcode === 18 || opcode === 19) state.stack.push(parsed.literal(operand!));
      else if (opcode === 184) {
        const member = parsed.member(operand!), shape = signature(member.descriptor);
        if (!shape || shape.returns !== 'Z' || state.stack.length < shape.arguments) return undefined;
        state.stack.splice(state.stack.length - shape.arguments); state.stack.push(UNKNOWN);
      } else if (opcode === 182) {
        const member = parsed.member(operand!), receiver = state.stack.pop();
        if (member.owner !== 'java/lang/Class' || member.name !== 'getName' || member.descriptor !== '()Ljava/lang/String;' || !receiver || typeof receiver !== 'object' || !('className' in receiver)) return undefined;
        state.stack.push(String(receiver.className).replaceAll('/', '.'));
      } else if ([153, 154, 198, 199].includes(opcode)) {
        if (!state.stack.length) return undefined; state.stack.pop(); state.conditional = true;
        if (pending.length >= 32) return undefined; pending.push({ offset: instruction.target!, stack: [...state.stack], seen: new Set(state.seen), conditional: true });
      } else if (opcode === 167) state.offset = instruction.target!;
      else if (opcode === 176) {
        if (state.stack.length !== 1) return undefined; const value = state.stack.pop();
        if (value !== null && (typeof value !== 'string' || !/^[\w$]+(?:\.[\w$]+)+$/.test(value))) return undefined;
        returns.push({ value: value as string | null, conditional: state.conditional }); break;
      } else return undefined;
    }
  }
  const containers = new Map<string, boolean>();
  for (const item of returns) if (item.value) containers.set(item.value, (containers.get(item.value) || false) || item.conditional);
  return { className: parsed.className.replaceAll('/', '.'), containers: [...containers].map(([className, conditional]) => ({ className, conditional })) };
}

interface MetadataValue { metadata: true; fields: Map<string, CoreValue>; tainted: boolean; }
const isMetadata = (value: CoreValue): value is MetadataValue => !!value && typeof value === 'object' && 'metadata' in value && value.metadata === true;
/**
 * Extract literal fields only from a manifest-reachable DummyModContainer constructor.
 * Dynamic getters, branches, unknown metadata mutations, and unsupported code stay unknown.
 * This describes a candidate container; only an actual runtime proves registration.
 */
export function legacyMixinBridge(classes: Map<string, Buffer>): boolean {
  const tweaker = 'org/spongepowered/asm/launch/MixinTweaker';
  const agent = 'org/spongepowered/asm/launch/platform/MixinPlatformAgentFMLLegacy';
  const launcher = classes.get(tweaker+'.class'), platform = classes.get(agent+'.class');
  if (!launcher || !platform) return false;
  const entry = coreClass(launcher), bridge = coreClass(platform);
  return entry.className === tweaker && entry.interfaces.includes('net/minecraft/launchwrapper/ITweaker') &&
    bridge.className === agent && bridge.methods.some(method => method.name === 'injectCorePlugin' &&
      method.descriptor === '()Lnet/minecraft/launchwrapper/ITweaker;' && method.code) &&
    platform.includes('FMLCorePlugin') && platform.includes('loadCoreMod');
}

export function parseLegacyCoreContainerClass(data: Buffer, file: string, expectedClassName?: string, spongeArtifact?: Buffer): ModMetadata | undefined {
  const parsed = coreClass(data), owner = 'net/minecraftforge/fml/common/ModMetadata', dummy = 'net/minecraftforge/fml/common/DummyModContainer';
  if (expectedClassName && parsed.className.replaceAll('/', '.') !== expectedClassName) return undefined;
  if (parsed.superName !== dummy || parsed.methods.some(method => ['getMetadata', 'getModId', 'getName', 'getVersion', 'getDependencies', 'getDependants', 'acceptableMinecraftVersionRange', 'bindMetadata'].includes(method.name))) return undefined;
  // Only the inspected 9.4 container and companion implement the known optional
  // SpongeForge version guard. Do not guess dynamic requirements in other builds.
  // CleanroomMC/MixinBooter tag 9.4, MixinBooterPlugin.java lines 133–167.
  const dynamic = parsed.methods.some(method => method.name === 'getRequirements');
  if (dynamic && (!spongeArtifact || parsed.className !== 'zone/rong/mixinbooter/MixinBooterPlugin$Container' ||
    createHash('sha256').update(data).digest('hex') !== '96a2a74da6e6dcc9a90dbd012b44a2377802015d850effea0c73c6633e899365' ||
    createHash('sha256').update(spongeArtifact).digest('hex') !== '99ba9fd04b8897379e8dad516abdf4c0afe0af46782b72ea4e7d603276de2a62')) return undefined;
  const method = parsed.methods.find(item => item.name === '<init>' && item.descriptor === '()V'); if (!method?.code || method.handlers) return undefined;
  const instructions = coreInstructions(method.code); if (!instructions?.length || instructions.some(item => item.target !== undefined)) return undefined;
  const stack: CoreValue[] = [], locals = new Map<number, CoreValue>([[0, THIS]]); let metadata: MetadataValue | undefined, returned = false;
  const pop = () => { if (!stack.length) invalid('operand stack underflow in coremod constructor'); return stack.pop(); };
  for (const instruction of instructions) {
    const { opcode, operand } = instruction; if (returned) return undefined;
    if (opcode === 0) continue;
    if (opcode === 1) stack.push(null);
    else if (opcode >= 2 && opcode <= 8) stack.push(opcode - 3);
    else if (opcode === 16 || opcode === 17) stack.push(operand);
    else if (opcode === 18 || opcode === 19) stack.push(parsed.literal(operand!));
    else if (opcode === 25 || opcode >= 42 && opcode <= 45) stack.push(locals.get(opcode === 25 ? operand! : opcode - 42) ?? UNKNOWN);
    else if (opcode === 58 || opcode >= 75 && opcode <= 78) locals.set(opcode === 58 ? operand! : opcode - 75, pop());
    else if (opcode === 87) pop();
    else if (opcode === 89) { const value = pop(); stack.push(value, value); }
    else if (opcode === 187) { const type = parsed.classAt(operand!); stack.push(type === owner ? { metadata: true, fields: new Map(), tainted: false } satisfies MetadataValue : UNKNOWN); }
    else if (opcode === 189) { pop(); parsed.classAt(operand!); stack.push(UNKNOWN); }
    else if (opcode === 83) { const value = pop(); pop(); pop(); if (isMetadata(value)) value.tainted = true; }
    else if (opcode === 178) {
      const member = parsed.member(operand!);
      if (member.descriptor !== 'Lorg/apache/logging/log4j/Logger;') return undefined;
      stack.push(UNKNOWN);
    } else if (opcode === 180) {
      const member = parsed.member(operand!);
      if (!isMetadata(pop()) || member.owner !== owner || member.name !== 'authorList' || member.descriptor !== 'Ljava/util/List;') return undefined;
      stack.push(UNKNOWN);
    } else if (opcode === 181) {
      const member = parsed.member(operand!), value = pop(), target = pop();
      if (isMetadata(value)) value.tainted = true;
      if (isMetadata(target)) {
        if (member.owner !== owner || ['requiredMods', 'dependencies', 'dependants', 'useDependencyInformation'].includes(member.name)) target.tainted = true;
        if (member.owner === owner && ['modId', 'name', 'version'].includes(member.name)) target.fields.set(member.name, member.descriptor === 'Ljava/lang/String;' ? value : UNKNOWN);
      }
    } else if ([182, 183, 184, 185].includes(opcode)) {
      const member = parsed.member(operand!), shape = signature(member.descriptor); if (!shape || stack.length < shape.arguments + (opcode === 184 ? 0 : 1)) return undefined;
      const args = stack.splice(stack.length - shape.arguments), receiver = opcode === 184 ? undefined : pop();
      if (member.owner === owner && member.name === '<init>' && member.descriptor === '()V' && isMetadata(receiver)) continue;
      if (member.owner === dummy && member.name === '<init>' && member.descriptor === `(L${owner};)V` && receiver === THIS && isMetadata(args[0])) { if (metadata) return undefined; metadata = args[0]; continue; }
      if ([parsed.className, dummy].includes(member.owner) && member.name === 'getMetadata' && member.descriptor === `()L${owner};` && receiver === THIS && metadata) { stack.push(metadata); continue; }
      if (receiver === THIS || isMetadata(receiver) || args.some(isMetadata)) return undefined;
      if (shape.returns !== 'V') stack.push(UNKNOWN);
    } else if (opcode === 177) { if (stack.length) return undefined; returned = true; }
    else return undefined;
    if (stack.length > 256 || locals.size > 256) return undefined;
  }
  if (!returned || !metadata || metadata.tainted) return undefined;
  const id = metadata.fields.get('modId'), name = metadata.fields.get('name'), version = metadata.fields.get('version');
  if (typeof id !== 'string' || !id || id.length > 64 || (name !== undefined && typeof name !== 'string') || (version !== undefined && typeof version !== 'string')) return undefined;
  return { id, name: typeof name === 'string' && name ? name : id, version: typeof version === 'string' && version ? version : 'unknown', loader: 'forge', environment: 'unknown', depends: {}, ...(dynamic ? {optionalDependencies:{spongeforge:'[7.4.8,)'}} : {}), breaks: {}, provides: [], file };
}
