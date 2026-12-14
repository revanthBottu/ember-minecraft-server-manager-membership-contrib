// Opt-in Windows smoke test. Calls the official download and claim endpoints,
// but intercepts the browser hand-off. Never approves an agent or opens a tunnel.
import { _electron as electron, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const base = path.resolve('.local/playit/setup-smoke');
await fs.mkdir(base, { recursive: true });
const root = await fs.mkdtemp(path.join(base, 'run-'));
const env = { ...process.env, EMBER_DATA_DIR: root, EMBER_NO_BOOTSTRAP_KEY: '1' };
delete env.CURSEFORGE_API_KEY;
delete env.ELECTRON_RUN_AS_NODE;
delete env.EMBER_DEV_URL;
const dev = process.argv.includes('--dev');
const app = await electron.launch({
  executablePath: path.resolve(
    dev ? 'node_modules/electron/dist/electron.exe' : 'release/win-unpacked/Ember.exe',
  ),
  args: dev ? [path.resolve('.')] : [],
  env,
  timeout: 45000,
});
try {
  await app.evaluate(({ shell }) => {
    const state = { claims: 0, invalid: false };
    globalThis.emberSmoke = state;
    shell.openExternal = async (url) => {
      if (/^https:\/\/playit\.gg\/claim\/[a-f0-9]{16}$/.test(url)) state.claims++;
      else state.invalid = true;
    };
  });
  const page = await app.firstWindow();
  const button = (name) => page.getByRole('button', { name, exact: true });
  await button('Explore modpacks').last().click();
  await button('Settings').click();
  const settings = page.getByRole('region', { name: 'playit.gg', exact: true });
  await expect(settings).toContainText('Not linked');
  await settings.scrollIntoViewIfNeeded();
  await settings.screenshot({ path: path.join(root, 'setup.png'), animations: 'disabled' });
  await button('Set up playit.gg').click();
  await expect(button('Reopen browser')).toBeEnabled({ timeout: 150000 });
  assert.deepEqual(await app.evaluate(() => globalThis.emberSmoke), { claims: 1, invalid: false });
  const installed = await fs.readFile(path.join(root, 'playit', 'playitd-2.1.0.exe'));
  assert.equal(
    createHash('sha256').update(installed).digest('hex'),
    '0d41b44091894fa9f4648264bf6a5dd3e11d17ba2ebcb9ebf7f5f5e0d7613fd6',
  );
  const pending = await page.evaluate(() => window.ember.invoke('playit.status', undefined));
  assert.deepEqual(
    Object.keys(pending)
      .filter((k) => pending[k] !== undefined)
      .sort(),
    ['agent', 'autoShareNew', 'importable', 'linked', 'otherPorts', 'poolBusy', 'servers', 'slots', 'state'],
  );
  assert.equal(pending.state, 'claiming');
  assert.equal(pending.linked, false);
  await button('Reopen browser').click();
  await expect.poll(() => app.evaluate(() => globalThis.emberSmoke)).toEqual({ claims: 2, invalid: false });
  await button('Cancel setup').click();
  await expect(settings).toContainText('Not linked');
  await expect(button('Set up playit.gg')).toBeEnabled();
  const result = await page.evaluate(() => window.ember.invoke('playit.status', undefined));
  assert.equal(result.state, 'disconnected');
  assert.equal(result.linked, false);
  assert.equal(result.autoShareNew, false);
  assert.equal(result.agent, 'offline');
  assert.deepEqual(result.servers, []);
  await assert.rejects(fs.stat(path.join(root, 'playit.enc')), { code: 'ENOENT' });
  console.log(
    'Verified agent download, real claim setup, redacted browser hand-off, reopen and cancellation. No agent was approved.',
  );
} finally {
  await app.close();
}
