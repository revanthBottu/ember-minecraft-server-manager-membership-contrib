import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { extractZip } from '../src/main/files/safety';
import { unwrapServerPack } from '../src/main/install/archives';

let root: string;
beforeEach(async () => { const base = path.resolve('.local/test-archive-wrappers'); await fs.mkdir(base, { recursive: true }); root = await fs.mkdtemp(path.join(base, 'case-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
async function zip(file: string, entries: Record<string, string | Buffer>) {
  const archive = new yazl.ZipFile(); for (const [name, value] of Object.entries(entries)) archive.addBuffer(typeof value === 'string' ? Buffer.from(value) : value, name);
  const output = createWriteStream(file); archive.outputStream.pipe(output); archive.end(); await new Promise<void>((resolve, reject) => { output.on('close', resolve); output.on('error', reject); archive.outputStream.on('error', reject); });
}
async function wrapper(depth: number, payload = 'author supplied bytes') {
  let file = path.join(root, 'content.zip'); await zip(file, { 'server/mods/mod.jar': payload, 'server/config/settings.txt': 'author config' });
  for (let i = 0; i < depth; i++) { const next = path.join(root, `wrapper-${i}.zip`); await zip(next, { 'readme.txt': 'Unzip the included server pack.', 'server pack.zip': await fs.readFile(file) }); file = next; }
  const output = path.join(root, 'official'); await extractZip(file, output); return output;
}
const limits = { maxBytes: 10 * 1024 ** 2, maxEntries: 100 };
describe('official server pack wrappers', () => {
  it('unwraps two ZIP layers and preserves the authored server content', async () => {
    const content = await unwrapServerPack(await wrapper(2), limits);
    expect(await fs.readFile(path.join(content, 'mods', 'mod.jar'), 'utf8')).toBe('author supplied bytes');
    expect(await fs.readFile(path.join(content, 'config', 'settings.txt'), 'utf8')).toBe('author config');
  });
  it('does not guess which ZIP to use when the archive contains two candidates', async () => {
    const directory = await wrapper(1); await fs.copyFile(path.join(directory, 'server pack.zip'), path.join(directory, 'another.zip'));
    expect(await unwrapServerPack(directory, limits)).toBe(directory);
  });
  it('leaves ZIP data assets alongside actual server content untouched', async () => {
    const directory = await wrapper(1); await fs.mkdir(path.join(directory, 'mods'));
    expect(await unwrapServerPack(directory, limits)).toBe(directory);
  });
  it('rejects excessive wrapper depth', async () => {
    await expect(unwrapServerPack(await wrapper(4), limits)).rejects.toThrow('three nested archive');
  });
  it('enforces an aggregate expanded byte budget across wrapper layers', async () => {
    const directory = await wrapper(1, 'x'.repeat(5000));
    const initialBytes = (await fs.stat(path.join(directory, 'server pack.zip'))).size + (await fs.stat(path.join(directory, 'readme.txt'))).size;
    await expect(unwrapServerPack(directory, { ...limits, maxBytes: initialBytes + 20 })).rejects.toThrow(/size|byte|limit/i);
  });
});
