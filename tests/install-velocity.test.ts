import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import { SoftwareInstaller, defaultVelocityConfig } from '../src/main/install/software';
import type { InstallContext } from '../src/main/contracts';
import type { ServerRecord } from '../src/shared/types';

afterEach(() => vi.unstubAllGlobals());
describe('Velocity installation requirements', () => {
  it.each([25565, 25566, 25900])('keeps proxy %s local without a default backend self-loop', port => {
    const config = TOML.parse(defaultVelocityConfig(port));
    expect(config.bind).toBe(`127.0.0.1:${port}`); expect(config['online-mode']).toBe(true);
    expect((config.servers as Record<string, unknown>).lobby).not.toBe(config.bind);
    expect((config.servers as Record<string, unknown>).lobby).toMatch(/^127\.0\.0\.1:/);
    expect(config['forced-hosts']).toEqual({});
    expect(config['forwarding-secret-file']).toBe('forwarding.secret');
    expect((config.query as Record<string, unknown>).enabled).toBe(false);
  });
  it('uses the version-specific Java requirement and does not append Minecraft-only nogui', async () => {
    const base = path.resolve('.local/test-velocity'); await fs.mkdir(base, { recursive: true }); const stage = await fs.mkdtemp(path.join(base, 'case-'));
    const ensure = vi.fn(async (major: number) => ({ major, path: 'java.exe', version: String(major), managed: true }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ id: 999999, channel: 'STABLE', downloads: { 'server:default': { name: 'velocity-test.jar', url: 'https://fill-data.papermc.io/velocity-test.jar', size: 1000, checksums: { sha256: 'a'.repeat(64) } } } }]))));
    const context: InstallContext = { root: stage, java: { ensure, list: async () => [] }, downloads: { download: vi.fn(async () => 'server.jar'), list: () => [], action() {} }, catalog: { search: vi.fn(), project: vi.fn(), versions: vi.fn(), version: vi.fn() }, emit() {}, updateJob() {}, updateServer() {} };
    const server: ServerRecord = { id: 'velocity-test', name: 'Proxy', kind: 'velocity', minecraftVersion: '4.4.0', directory: stage, status: 'installing', port: 25566, minMemory: 256, maxMemory: 512, eulaAccepted: false, createdAt: '', runtimeVerified: false, jvmArgs: [] };
    try { await new SoftwareInstaller(context).install(server, stage, () => {}); expect(ensure).toHaveBeenCalledWith(25); expect(server.javaVersion).toBe(25); expect(server.launch?.args).toEqual(['-jar', 'server.jar']); expect(server.eulaAccepted).toBe(false); }
    finally { await fs.rm(stage, { recursive: true, force: true }); }
  });
});
