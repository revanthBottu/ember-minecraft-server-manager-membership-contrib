/*!
 * Maven version ordering adapted from Apache Maven 3.6.3/3.8.5 ComparableVersion/VersionRange.
 * Copyright The Apache Software Foundation. Licensed under the Apache License, Version 2.0.
 * https://www.apache.org/licenses/LICENSE-2.0
 * https://github.com/apache/maven/tree/maven-3.6.3/maven-artifact/src/main/java/org/apache/maven/artifact/versioning
 * Distributed on an AS IS BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.
 * TypeScript adaptation: bounded inputs, immutable public API, BigInt numeric storage.
 */

type Item = { type: 'number'; value: bigint; width: number } | { type: 'qualifier'; value: string } | List;
interface List { type: 'list'; values: Item[]; }
export type MavenDialect = '3.6' | '3.8';
const qualifiers = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
const aliases: Record<string, string> = { ga: '', final: '', release: '', cr: 'rc' };
const cache = new Map<string, List>();
const sign = (a: bigint | number | string, b: bigint | number | string) => a === b ? 0 : a < b ? -1 : 1;
const qualifierKey = (value: string) => { const index = qualifiers.indexOf(value); return index < 0 ? `${qualifiers.length}-${value}` : String(index); };
const zero: Item = { type: 'number', value: 0n, width: 0 };
function qualifier(value: string, followedByDigit = false): Item {
  if (followedByDigit && value.length === 1) value = ({ a: 'alpha', b: 'beta', m: 'milestone' } as Record<string, string>)[value] ?? value;
  return { type: 'qualifier', value: Object.hasOwn(aliases, value) ? aliases[value] : value };
}
function numeric(value: string): Item {
  const significant = /^0+$/.test(value) ? value : value.replace(/^0+/, '');
  return { type: 'number', value: BigInt(significant || '0'), width: significant.length <= 9 ? 0 : significant.length <= 18 ? 1 : 2 };
}
function isNull(item: Item): boolean { return item.type === 'number' ? item.value === 0n : item.type === 'qualifier' ? item.value === '' : item.values.length === 0; }
function parse(input: string): List | undefined {
  // Refuse pathological or nonportable metadata rather than infer compatibility.
  if (!input || input.length > 256 || !/^[a-zA-Z0-9._+\-]+$/.test(input) || input === 'unknown') return undefined;
  const text = input.toLowerCase(); const cached = cache.get(text); if (cached) return cached;
  const root: List = { type: 'list', values: [] }; let current = root; const stack = [root]; let digit = false; let start = 0;
  const descend = () => { const next: List = { type: 'list', values: [] }; current.values.push(next); current = next; stack.push(next); };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '.' || char === '-') {
      current.values.push(i === start ? zero : digit ? numeric(text.slice(start, i)) : qualifier(text.slice(start, i)));
      start = i + 1; if (char === '-') descend();
    } else if (char >= '0' && char <= '9') {
      if (!digit && i > start) { current.values.push(qualifier(text.slice(start, i), true)); start = i; descend(); }
      digit = true;
    } else {
      if (digit && i > start) { current.values.push(numeric(text.slice(start, i))); start = i; descend(); }
      digit = false;
    }
  }
  if (text.length > start) current.values.push(digit ? numeric(text.slice(start)) : qualifier(text.slice(start)));
  for (const list of stack.reverse()) for (let i = list.values.length - 1; i >= 0; i--) {
    if (isNull(list.values[i])) list.values.splice(i, 1);
    else if (list.values[i].type !== 'list') break;
  }
  if (cache.size >= 512) cache.delete(cache.keys().next().value!); cache.set(text, root); return root;
}
function compare(left: Item | undefined, right: Item | undefined, dialect: MavenDialect): number {
  if (!left) return right ? -compare(right, undefined, dialect) : 0;
  if (!right) {
    if (left.type === 'number') return sign(left.value, 0n);
    if (left.type === 'qualifier') return sign(qualifierKey(left.value), qualifierKey(''));
    // MNG-6964 changed this in Maven 3.8: old Forge examined only the first list item.
    if (dialect === '3.6') return left.values.length ? compare(left.values[0], undefined, dialect) : 0;
    for (const item of left.values) { const result = compare(item, undefined, dialect); if (result) return result; }
    return 0;
  }
  if (left.type === 'number') return right.type === 'number' ? sign(left.width, right.width) || sign(left.value, right.value) : 1;
  if (left.type === 'qualifier') return right.type === 'qualifier' ? sign(qualifierKey(left.value), qualifierKey(right.value)) : -1;
  if (right.type !== 'list') return right.type === 'number' ? -1 : 1;
  for (let i = 0; i < Math.max(left.values.length, right.values.length); i++) { const result = compare(left.values[i], right.values[i], dialect); if (result) return result; }
  return 0;
}

/** Without a known library dialect, differing legacy/current results stay unverified. */
export function compareMavenVersions(left: string, right: string, dialect?: MavenDialect): number | undefined {
  const a = parse(left), b = parse(right); if (!a || !b) return undefined;
  if (dialect) return compare(a, b, dialect);
  const old = compare(a, b, '3.6'), current = compare(a, b, '3.8'); return old === current ? current : undefined;
}

interface Restriction { lower?: string; upper?: string; lowerInclusive: boolean; upperInclusive: boolean; }
/** Maven interval unions and exact [version] constraints; undefined means malformed/unsupported metadata. */
export function satisfiesMavenVersion(version: string, specification: string, dialect?: MavenDialect): boolean | undefined {
  if (dialect) return satisfiesForDialect(version, specification, dialect);
  const old = satisfiesForDialect(version, specification, '3.6'), current = satisfiesForDialect(version, specification, '3.8');
  return old === current ? current : undefined;
}
function satisfiesForDialect(version: string, specification: string, dialect: MavenDialect): boolean | undefined {
  if (!parse(version) || specification.length > 4096) return undefined;
  let remaining = specification.trim(); const restrictions: Restriction[] = []; let previousUpper: string | undefined;
  while (/^[\[(]/.test(remaining)) {
    const end = remaining.search(/[\])]/); if (end < 0) return undefined;
    const lowerInclusive = remaining[0] === '[', upperInclusive = remaining[end] === ']';
    const inner = remaining.slice(1, end).trim(); const comma = inner.indexOf(','); let lower: string | undefined; let upper: string | undefined;
    if (comma < 0) { if (!lowerInclusive || !upperInclusive || !parse(inner)) return undefined; lower = upper = inner; }
    else {
      const low = inner.slice(0, comma).trim(), high = inner.slice(comma + 1).trim();
      if (low === high || (low && !parse(low)) || (high && !parse(high))) return undefined;
      lower = low || undefined; upper = high || undefined;
      if (lower && upper && compareMavenVersions(lower, upper, dialect)! > 0) return undefined;
    }
    if (previousUpper && (!lower || compareMavenVersions(lower, previousUpper, dialect)! < 0)) return undefined;
    restrictions.push({ lower, upper, lowerInclusive, upperInclusive }); previousUpper = upper;
    remaining = remaining.slice(end + 1).trim(); if (remaining.startsWith(',')) remaining = remaining.slice(1).trim();
  }
  // Maven's bare version is a recommendation, not the exact interval [version].
  if (remaining) return restrictions.length || !parse(remaining) ? undefined : true;
  if (!restrictions.length) return undefined;
  return restrictions.some(({ lower, upper, lowerInclusive, upperInclusive }) => {
    const lo = lower ? compareMavenVersions(version, lower, dialect)! : undefined, hi = upper ? compareMavenVersions(version, upper, dialect)! : undefined;
    return (lo === undefined || (lowerInclusive ? lo >= 0 : lo > 0)) && (hi === undefined || (upperInclusive ? hi <= 0 : hi < 0));
  });
}
