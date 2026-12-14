import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DriveFolderClient, driveFolderReceipt, type DriveFolderIdentity, type DriveFolderReceipt } from '../src/main/cloud/drive-folder';

let root: string, local: string, destination: string, folder: DriveFolderIdentity, client: DriveFolderClient;
const digest = (data: string) => createHash('sha256').update(data).digest('hex');
const createdAt = (n: number) => new Date(Date.UTC(2026, 4, n)).toISOString();
const serverFolder = (id = 'server-a') => path.join(destination, 'Ember Backups', id);
const list = async (id = 'server-a') => (await fs.readdir(serverFolder(id))).sort();
const prune = (receipts: DriveFolderReceipt[], signal?: AbortSignal) => client.prune(folder, 'server-a', receipts, signal);

beforeEach(async () => {
  await fs.mkdir('.local/tests', { recursive: true });
  root = await fs.mkdtemp(path.resolve('.local/tests/drive-folder-retain-'));
  local = path.join(root, 'local'); destination = path.join(root, 'Drive');
  await fs.mkdir(local); await fs.mkdir(destination);
  client = new DriveFolderClient({ protectedRoots: () => [local] });
  vi.spyOn(client, 'status').mockResolvedValue({ installed: true, running: true, candidates: [{ path: destination, label: 'Test mount', recognized: true }] });
  folder = await client.configure(destination);
});
afterEach(async () => { client.shutdown(); vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

// Reconstruct the records v0.1.1 left in the profile. File order and mtimes
// deliberately disagree with the real snapshot creation order.
async function historical(count: number, serverId = 'server-a') {
  await fs.mkdir(serverFolder(serverId), { recursive: true });
  const receipts: DriveFolderReceipt[] = [];
  for (let n = count; n > 0; n--) {
    const id = `old-${n}`, file = path.join(serverFolder(serverId), id + '.zip');
    const contents = 'snapshot ' + n;
    await fs.writeFile(file, contents);
    receipts.push(driveFolderReceipt({ id, serverId, reason: 'cloud', path: path.join(local, id + '.zip'),
      createdAt: createdAt(n), size: Buffer.byteLength(contents), name: 'Auto',
      driveSync: { path: file, sha256: digest(contents), copiedAt: createdAt(count + 1 - n) } })!);
  }
  return receipts.reverse();
}

describe('rolling verified Google Drive desktop backups', () => {
  it('limits marker reads during streaming but blocks an account switch at the next timed check', async () => {
    const source = path.join(local, 'stream.zip');
    await fs.writeFile(source, Buffer.alloc(4 * 1024 * 1024));
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10);
    const validate = vi.spyOn(client, 'validate');
    const calls: number[] = [];
    try {
      await expect(client.copy({ source, folder, serverId: 'server-a', backupId: 'stream' }, bytes => {
        if (!bytes) return;
        calls.push(validate.mock.calls.length);
        if (calls.length === 2) {
          writeFileSync(path.join(destination, folder.marker), '{}');
          clock.mockReturnValue(1_011);
        }
      })).rejects.toThrow('marker changed');
    } finally { clock.mockRestore(); }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(calls[1]);
    expect(await list()).toEqual([]);
  });

  it('retains five per server across upgrades, verified retries and a restart, leaving unrelated files alone', async () => {
    const prior = await historical(7), other = await historical(6, 'server-b');
    const source = path.join(local, 'new.zip');
    await fs.writeFile(source, 'newest archive');
    const unknown = ['other.zip', 'ac7ce748-22db-4f31-a51d-37d66fcba46d.zip', 'manual.zip.partial'];
    for (const name of unknown) await fs.writeFile(path.join(serverFolder(), name), 'unknown file');
    const input = { source, serverId: 'server-a', backupId: 'new', folder };
    const current = { ...await client.copy(input), serverId: input.serverId, backupId: input.backupId, createdAt: createdAt(8) };
    expect(await client.copy(input)).toMatchObject({ path: current.path, sha256: current.sha256 });
    const receipts = [current, ...prior, ...other, current, prior[6], prior[6]];
    const removed = await prune(receipts);
    expect(removed.sort()).toEqual(['old-1', 'old-2', 'old-3']);
    expect(await list()).toEqual([...unknown, 'new.zip', 'old-4.zip', 'old-5.zip', 'old-6.zip', 'old-7.zip'].sort());
    expect(await list('server-b')).toHaveLength(6);
    expect(await fs.readFile(source, 'utf8')).toBe('newest archive');
    client.shutdown();
    client = new DriveFolderClient({ protectedRoots: () => [local] });
    expect((await prune(receipts)).sort()).toEqual(removed);
    expect(await prune(receipts.filter(r => !removed.includes(r.backupId)))).toEqual([]);
    for (const name of unknown) expect(await fs.readFile(path.join(serverFolder(), name), 'utf8')).toBe('unknown file');
  });

  it('never counts an altered or missing survivor, including changes with the same byte count', async () => {
    const history = await historical(8);
    await fs.writeFile(history[7].path, 'snapshot X');
    await fs.rm(history[6].path);
    await fs.writeFile(history[5].path, 'truncated');
    expect(await prune(history)).toEqual(['old-7']);
    expect(await list()).toHaveLength(7);
    expect(await fs.readFile(history[0].path, 'utf8')).toBe('snapshot 1');
    expect(await fs.readFile(history[7].path, 'utf8')).toBe('snapshot X');
  });

  it('protects the just-verified ZIP if a clock correction dates it before previous snapshots', async () => {
    const history = await historical(6);
    expect(await client.prune(folder, 'server-a', history, undefined, history[0].backupId)).toEqual(['old-2']);
    expect(await fs.readFile(history[0].path, 'utf8')).toBe('snapshot 1');
  });

  it('preserves all older copies if the most recent handoff has since changed or disappeared', async () => {
    const history = await historical(7), latest = history[6];
    await fs.writeFile(latest.path, 'snapshot X');
    await expect(client.prune(folder, 'server-a', history, undefined, latest.backupId)).rejects.toThrow('latest Google Drive backup changed');
    expect(await list()).toHaveLength(7);
    await fs.unlink(latest.path);
    await expect(client.prune(folder, 'server-a', history, undefined, latest.backupId)).rejects.toThrow('missing or changed');
    expect(await list()).toHaveLength(6);
  });

  it('never deletes modified older files, unknown copies or a path from another account', async () => {
    const history = await historical(8);
    await fs.writeFile(history[0].path, 'snapshot X');
    const remote = path.join(root, 'other-drive.zip'); await fs.writeFile(remote, 'snapshot 2');
    history[1].path = remote;
    expect(await prune(history)).toEqual(['old-3']);
    expect(await fs.readFile(history[0].path, 'utf8')).toBe('snapshot X');
    expect(await fs.readFile(path.join(serverFolder(), 'old-2.zip'), 'utf8')).toBe('snapshot 2');
    expect(await fs.readFile(remote, 'utf8')).toBe('snapshot 2');
  });

  it('leaves five existing copies intact when a new handoff fails', async () => {
    const history = await historical(5);
    const source = path.join(local, 'missing.zip');
    await expect(client.copy({ source, backupId: 'new', serverId: 'server-a', folder })).rejects.toThrow();
    expect(await prune(history)).toEqual([]);
    expect(await list()).toHaveLength(5);
  });

  it('rejects conflicting receipts and unsafe identities before any unlink', async () => {
    const history = await historical(6);
    await expect(prune([...history, { ...history[0], sha256: digest('wrong') }])).rejects.toThrow('Conflicting');
    await expect(client.prune(folder, '../server-a', history)).rejects.toThrow('Invalid backup identity');
    const invalid = { ...history[5], backupId: '../never' };
    expect(await prune([...history.slice(0, 5), invalid])).toEqual([]);
    expect(await list()).toHaveLength(6);
  });

  it('does not follow a replaced server folder junction or unlink through it', async () => {
    const history = await historical(6);
    const other = path.join(root, 'other');
    await fs.rename(serverFolder(), other);
    await fs.symlink(other, serverFolder(), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(prune(history)).rejects.toThrow(/link|junction/);
    expect(await fs.readdir(other)).toHaveLength(6);
  });

  it('does not remove a linked file or let aliases increase the survivor count', async () => {
    const history = await historical(7);
    await fs.link(history[0].path, path.join(local, 'keep-me.zip'));
    await fs.link(history[6].path, path.join(local, 'another.zip'));
    expect(await prune(history)).toEqual([]);
    expect(await list()).toHaveLength(7);
  });

  it('protects the next oldest valid copy when a cached survivor changes between successful rounds', async () => {
    const history = await historical(7);
    expect(await prune(history.slice(0, 6))).toEqual(['old-1']);
    await fs.writeFile(history[5].path, 'modified with a different length');
    expect(await prune(history.slice(1))).toEqual([]);
    expect(await fs.readFile(history[1].path, 'utf8')).toBe('snapshot 2');
  });

  it('serializes cleanup against new copies for the same server and releases the lock after an error', async () => {
    const history = await historical(6);
    const validate = client.validate.bind(client);
    let rejected = false;
    vi.spyOn(client, 'validate').mockImplementationOnce(async identity => {
      await expect(client.copy({ source: path.join(local, 'unused.zip'), serverId: 'server-a', backupId: 'new', folder: identity }))
        .rejects.toThrow('already in progress');
      await expect(prune(history)).rejects.toThrow('already in progress');
      await validate(identity);
      rejected = true;
      throw new Error('Busy destination');
    });
    await expect(prune(history)).rejects.toThrow('Busy destination');
    expect(rejected).toBe(true);
    expect(await prune(history)).toEqual(['old-1']);
  });

  it.each(['disconnect', 'shutdown', 'account switch', 'changed survivor', 'changed target', 'replaced folder'] as const)(
    'abandons deletion on %s during verification', async action => {
      const history = await historical(6);
      const controller = new AbortController();
      const validate = client.validate.bind(client);
      let calls = 0;
      vi.spyOn(client, 'validate').mockImplementation(async identity => {
        if (++calls === 2) {
          if (action === 'disconnect') controller.abort();
          if (action === 'shutdown') client.shutdown();
          if (action === 'account switch') await fs.writeFile(path.join(destination, folder.marker), '{}');
          if (action === 'changed survivor') await fs.writeFile(history[5].path, 'changed');
          if (action === 'changed target') await fs.writeFile(history[0].path, 'changed target');
          if (action === 'replaced folder') {
            await fs.rename(serverFolder(), path.join(root, 'before'));
            await fs.mkdir(serverFolder());
            await fs.writeFile(history[0].path, 'other archive');
          }
        }
        return validate(identity);
      });
      await expect(prune(history, controller.signal)).rejects.toThrow(/cancelled|changed/);
      const expected = action === 'replaced folder' ? 'other archive' : action === 'changed target' ? 'changed target' : 'snapshot 1';
      expect(await fs.readFile(history[0].path, 'utf8')).toBe(expected);
      if (action === 'replaced folder') expect(await fs.readdir(path.join(root, 'before'))).toHaveLength(6);
    });
});
