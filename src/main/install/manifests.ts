import { z } from 'zod';
import type { ServerKind } from '../../shared/types';

const sha1 = z.string().regex(/^[a-fA-F0-9]{40}$/);
const sha512 = z.string().regex(/^[a-fA-F0-9]{128}$/);
const safeRelative = z.string().min(1).max(500).refine(value => !value.includes('\\') && !value.startsWith('/') && !value.split('/').some(part => part === '..' || part === '.' || /[:\x00-\x1f]/.test(part)), 'Unsafe modpack path');
const versionToken = z.string().min(1).max(120).regex(/^[a-zA-Z0-9._+\-]+$/);
export const mrpackSchema = z.object({
  formatVersion: z.literal(1), game: z.literal('minecraft'), name: z.string().min(1).max(200), versionId: z.string().max(200), summary: z.string().optional(),
  dependencies: z.record(z.string(), versionToken),
  files: z.array(z.object({ path: safeRelative, hashes: z.object({ sha1, sha512 }), downloads: z.array(z.string().url()).min(1).max(10), fileSize: z.number().int().nonnegative().max(8 * 1024 ** 3), env: z.object({ client: z.enum(['required', 'optional', 'unsupported']), server: z.enum(['required', 'optional', 'unsupported']) }).optional() })).max(10_000),
});
export type MrpackManifest = z.infer<typeof mrpackSchema>;
export const curseforgeManifestSchema = z.object({
  manifestType: z.literal('minecraftModpack'), manifestVersion: z.literal(1), name: z.string().max(200), version: z.string().max(200).optional(),
  minecraft: z.object({ version: versionToken, modLoaders: z.array(z.object({ id: versionToken, primary: z.boolean().optional() })).min(1).max(5) }),
  files: z.array(z.object({ projectID: z.number().int().positive(), fileID: z.number().int().positive(), required: z.boolean().default(true) })).max(10_000),
  overrides: safeRelative.default('overrides'),
});
export type CurseForgeManifest = z.infer<typeof curseforgeManifestSchema>;

export function parseMrpack(value: unknown): MrpackManifest {
  const result = mrpackSchema.safeParse(value);
  if (!result.success) throw new Error(`Invalid MRPACK manifest: ${result.error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  if (!result.data.dependencies.minecraft) throw new Error('MRPACK does not declare a Minecraft version.');
  const seen = new Set<string>();
  for (const file of result.data.files) {
    const normalized = file.path.toLowerCase();
    if (seen.has(normalized)) throw new Error(`Duplicate modpack path: ${file.path}`);
    if (normalized.split('/').some(part => part.startsWith('.ember'))) throw new Error(`The modpack contains a reserved Ember-managed path: ${file.path}`);
    // Validate skipped client files too: their original references are retained for matching client exports.
    file.downloads = file.downloads.filter(allowedMrpackUrl);
    if (!file.downloads.length) throw new Error(`The download host for ${file.path} is not permitted by the MRPACK distribution policy.`);
    seen.add(normalized);
  }
  return result.data;
}
export function parseCurseForgeManifest(value: unknown): CurseForgeManifest {
  const result = curseforgeManifestSchema.safeParse(value);
  if (!result.success) throw new Error(`Invalid CurseForge manifest: ${result.error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const seen = new Set<number>();
  for (const file of result.data.files) { if (seen.has(file.projectID)) throw new Error(`Duplicate CurseForge project ${file.projectID} in modpack manifest.`); seen.add(file.projectID); }
  return result.data;
}
export function loaderFromMrpack(manifest: MrpackManifest): { kind: ServerKind; version?: string } {
  const mapping: Record<string, ServerKind> = { 'fabric-loader': 'fabric', 'quilt-loader': 'quilt', forge: 'forge', neoforge: 'neoforge' };
  const unknown = Object.keys(manifest.dependencies).filter(key => key !== 'minecraft' && !mapping[key]);
  if (unknown.length) throw new Error(`This modpack requires unsupported components: ${unknown.join(', ')}.`);
  const loaders = Object.keys(mapping).filter(key => manifest.dependencies[key]);
  if (loaders.length > 1) throw new Error('The modpack declares multiple incompatible mod loaders.');
  return loaders.length ? { kind: mapping[loaders[0]], version: manifest.dependencies[loaders[0]] } : { kind: 'vanilla' };
}
export function loaderFromCurseForge(manifest: CurseForgeManifest): { kind: ServerKind; version: string } {
  const loaders = manifest.minecraft.modLoaders;
  const primary = loaders.filter(l => l.primary);
  if (primary.length > 1 || (primary.length === 0 && loaders.length !== 1)) throw new Error('The modpack does not declare one unambiguous primary mod loader.');
  const selected = primary[0] ?? loaders[0];
  const match = /^(fabric|quilt|forge|neoforge)-(.+)$/.exec(selected.id);
  if (!match) throw new Error(`Unsupported modpack loader: ${selected.id}.`);
  return { kind: match[1] as ServerKind, version: match[2] };
}
export function allowedMrpackUrl(value: string): boolean {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com'].includes(url.hostname); } catch { return false; }
}

export function neoforgeMinecraftVersion(loader: string): string | undefined {
  const parts = loader.split('.');
  if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1] ?? '')) return undefined;
  const major = Number(parts[0]); const minor = Number(parts[1]);
  if (major >= 26) return `${major}.${minor}${parts[2] && Number(parts[2]) > 0 ? `.${Number(parts[2])}` : ''}`;
  if (major >= 20 && major < 26) return `1.${major}${minor > 0 ? `.${minor}` : ''}`;
  return undefined;
}
