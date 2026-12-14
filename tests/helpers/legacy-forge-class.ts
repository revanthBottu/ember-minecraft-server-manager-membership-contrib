type Element = string | boolean | number | Element[] | { annotation: string; values: Record<string, Element> } | { enum: string; value: string } | { class: string };
export const u2 = (value: number) => { const output = Buffer.alloc(2); output.writeUInt16BE(value); return output; };
export const u4 = (value: number) => { const output = Buffer.alloc(4); output.writeUInt32BE(value); return output; };
const bytes = (...values: number[]) => Buffer.from(values);
function modifiedUtf8(value: string) {
  const output: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 1 && unit <= 127) output.push(unit);
    else if (unit <= 2047) output.push(0xc0 | unit >> 6, 0x80 | unit & 63);
    else output.push(0xe0 | unit >> 12, 0x80 | unit >> 6 & 63, 0x80 | unit & 63);
  }
  return Buffer.from(output);
}

/** A small real class-file structure. No compiler or bytecode execution is needed. */
export function legacyForgeClass(values: Record<string, Element>, options: { descriptor?: string; className?: string; fieldOnly?: boolean; invisible?: boolean; wideConstants?: boolean; duplicateElement?: boolean; duplicateAttribute?: boolean } = {}) {
  const pool: Buffer[] = []; let next = 1;
  const add = (data: Buffer, wide = false) => { const index = next; next += wide ? 2 : 1; pool.push(data); return index; };
  const utf8 = (value: string) => { const data = modifiedUtf8(value); return add(Buffer.concat([bytes(1), u2(data.length), data])); };
  const clazz = (value: string) => add(Buffer.concat([bytes(7), u2(utf8(value))]));
  const classIndex = clazz(options.className || 'example/RealMod'), parentIndex = clazz('java/lang/Object');
  if (options.wideConstants) { add(Buffer.concat([bytes(5), Buffer.alloc(8)]), true); add(Buffer.concat([bytes(6), Buffer.alloc(8)]), true); }
  const annotation = (descriptor: string, fields: Record<string, Element>): Buffer => {
    const pairs = Object.entries(fields).map(([name, value]) => Buffer.concat([u2(utf8(name)), element(value)]));
    if (options.duplicateElement && pairs.length) pairs.push(pairs[0]);
    return Buffer.concat([u2(utf8(descriptor)), u2(pairs.length), ...pairs]);
  };
  const element = (value: Element): Buffer => {
    if (typeof value === 'string') return Buffer.concat([bytes(115), u2(utf8(value))]);
    if (typeof value === 'boolean' || typeof value === 'number') { const integer = Buffer.alloc(4); integer.writeInt32BE(Number(value)); return Buffer.concat([bytes(typeof value === 'boolean' ? 90 : 73), u2(add(Buffer.concat([bytes(3), integer])))]); }
    if (Array.isArray(value)) return Buffer.concat([bytes(91), u2(value.length), ...value.map(element)]);
    if ('annotation' in value) return Buffer.concat([bytes(64), annotation(value.annotation, value.values)]);
    if ('enum' in value) return Buffer.concat([bytes(101), u2(utf8(value.enum)), u2(utf8(value.value))]);
    return Buffer.concat([bytes(99), u2(utf8(value.class))]);
  };
  const body = Buffer.concat([u2(1), annotation(options.descriptor || 'Lnet/minecraftforge/fml/common/Mod;', values)]);
  const attribute = Buffer.concat([u2(utf8(options.invisible ? 'RuntimeInvisibleAnnotations' : 'RuntimeVisibleAnnotations')), u4(body.length), body]);
  const field = options.fieldOnly ? Buffer.concat([u2(1), u2(utf8('field')), u2(utf8('I')), u2(1), attribute]) : Buffer.alloc(0);
  const attributes = options.fieldOnly ? [] : options.duplicateAttribute ? [attribute, attribute] : [attribute];
  return Buffer.concat([u4(0xcafebabe), u2(0), u2(52), u2(next), ...pool, u2(0x21), u2(classIndex), u2(parentIndex), u2(0), u2(options.fieldOnly ? 1 : 0), field, u2(0), u2(attributes.length), ...attributes]);
}
