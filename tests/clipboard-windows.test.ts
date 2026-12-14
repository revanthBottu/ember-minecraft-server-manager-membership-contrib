import { test, expect } from 'vitest';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Store } from '../src/main/store';
import type { ServerRecord } from '../src/shared/types';

// Real writes belong only on disposable Windows runners. Local Playwright
// tests exercise mismatched readback and manual copying with a memory stub.
const disposableWindows =
  process.platform === 'win32' &&
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.RUNNER_ENVIRONMENT === 'github-hosted';

test.runIf(disposableWindows)(
  'Copy IP writes local and playit.gg join targets to the Windows clipboard',
  async () => {
    const { _electron } = await import('playwright');
    const root = path.resolve('.local', 'clipboard', randomUUID());
    const store = await Store.open(root, path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
    const id = randomUUID(),
      directory = path.join(root, 'servers', id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, 'server.properties'),
      'server-ip=127.0.0.1\nserver-port=25670\nonline-mode=true\n',
    );
    const server: ServerRecord = {
      id,
      directory,
      name: 'Clipboard fixture',
      kind: 'vanilla',
      minecraftVersion: '1.21.1',
      status: 'stopped',
      runtimeVerified: false,
      eulaAccepted: false,
      jvmArgs: [],
      minMemory: 512,
      maxMemory: 1024,
      port: 25670,
      createdAt: new Date().toISOString(),
    };
    store.put('server', id, server);
    store.put('settings', 'app', { onboardingComplete: true });
    store.close();
    const env = Object.fromEntries(
      Object.entries(process.env).filter((v): v is [string, string] => typeof v[1] === 'string'),
    );
    for (const key of [
      'ELECTRON_RUN_AS_NODE',
      'CURSEFORGE_API_KEY',
      'EMBER_DEV_URL',
      'GH_TOKEN',
      'GITHUB_TOKEN',
    ])
      delete env[key];
    const desktop = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron') as string,
      args: [path.resolve('.')],
      env: { ...env, EMBER_DATA_DIR: root, EMBER_NO_BOOTSTRAP_KEY: '1' },
      timeout: 45_000,
    });
    try {
      const page = await desktop.firstWindow();
      page.setDefaultTimeout(15_000);
      await page.getByRole('button', { name: server.name, exact: true }).click();
      const copy = page.getByRole('button', { name: 'Copy address', exact: true });
      await copy.click();
      await expect.poll(async () => (await copy.textContent())?.trim(), { timeout: 5000 }).toBe('Copied');
      const matches = (target: string) =>
        desktop.evaluate(
          async ({ clipboard }, expected) => (await clipboard.readText()) === expected,
          target,
        );
      expect(await matches('127.0.0.1:25670')).toBe(true);
      for (const address of ['friends.example.test', 'friends.example.test:32109', '[2001:db8::1]:65000']) {
        await page.evaluate((text) => window.ember.invoke('app.copy', { kind: 'address', text }), address);
        expect(await matches(address)).toBe(true);
      }
    } finally {
      await desktop.close();
    }
  },
  180_000,
);
