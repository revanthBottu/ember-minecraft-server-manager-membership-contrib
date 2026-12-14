import { _electron as electron, expect } from '@playwright/test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { assertCredentialFreeDriveSettings, assertNativeFolderGrant, seedBackupFixture, verifyDesktopCopy, verifyDesktopRotation, assertPendingCopy } from './smoke-drive-folder.mjs';
import { seedCommittedRetryFixture, verifyCommittedRetry, assertRetryPersisted } from './smoke-legacy-retry.mjs';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');
const workspace = path.resolve('.');
const executable = path.resolve(process.argv[2] || 'release/win-unpacked/Ember.exe');
const archive = path.join(path.dirname(executable), 'resources', 'app.asar');
const qa = path.resolve('.local/qa');
await fs.mkdir(qa, { recursive: true });
await fs.mkdir(path.resolve('.local/packaged-smoke'), { recursive: true });
const profile = await fs.mkdtemp(path.resolve('.local/packaged-smoke/profile-'));
const driveDestination = await fs.mkdtemp(path.resolve('.local/packaged-smoke/copy-destination-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string'));
env.EMBER_DATA_DIR = profile;
env.EMBER_NO_BOOTSTRAP_KEY = '1';
delete env.CURSEFORGE_API_KEY;
delete env.ELECTRON_RUN_AS_NODE;
delete env.EMBER_DEV_URL;
let desktop;
let page;
const report = { startedAt: new Date().toISOString(), executable, profile, checks: [], screenshots: [], status: 'running' };
const check = (name, value) => {
  if (!value) throw new Error(`Packaged smoke check failed: ${name}`);
  report.checks.push({ name, passed: true });
};
const screenshot = async name => {
  const file = path.join(qa, name);
  await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
  report.screenshots.push(file);
};
const launch = async () => {
  desktop = await electron.launch({ executablePath: executable, args: [], cwd: workspace, env, timeout: 45000 });
  page = await desktop.firstWindow();
  await page.waitForLoadState('domcontentloaded');
};
const close = async () => {
  if (!desktop) return;
  const instance = desktop;
  const child = instance.process();
  desktop = undefined;
  await instance.close();
  check('Desktop process exited cleanly', child.exitCode !== null || child.signalCode !== null);
};

try {
  await fs.access(executable);
  await fs.access(archive);
  const archiveBytes = await fs.readFile(archive);
  report.archiveSha256 = createHash('sha256').update(archiveBytes).digest('hex');
  const entries = asar.listPackage(archive).map(file => file.replaceAll('\\', '/').replace(/^\//, ''));
  report.archiveEntryCount = entries.length;
  const forbidden = entries.filter(file => /^(?:\.local|\.env(?:\.|$)|\.git|tests|test-results|playwright-report|attachments)(?:\/|$)/i.test(file) || /(?:curseforge\.dpapi|credentials\.enc|google-drive\.enc)$/i.test(file));
  check('ASAR excludes development profiles, secrets, tests and attachments', forbidden.length === 0);
  check('Adapted Apache Maven code ships with its LICENSE and NOTICE', ['LICENSE-3.6.3.txt','LICENSE-3.8.5.txt','NOTICE-3.6.3.txt','NOTICE-3.8.5.txt'].every(file=>entries.includes('docs/third-party/maven/'+file)));
  const sourceFiles = entries.filter(file => /^(?:dist-electron|dist)\//.test(file) && /\.(?:cjs|mjs|js|map|json|html|css)$/.test(file));
  let credentialLiterals = 0;
  for (const file of sourceFiles) {
    const content = asar.extractFile(archive, path.normalize(file)).toString('utf8');
    credentialLiterals += (content.match(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g) || []).length;
    if(!Buffer.from(content).equals(await fs.readFile(path.join(workspace,file))))throw new Error(`Packaged output differs from the current build: ${file}`);
  }
  check('Packaged application exactly matches the current production build', true);
  check('Packaged application code contains no CurseForge key-shaped literal', credentialLiterals === 0);
  await fs.access(path.join(path.dirname(executable), 'resources', 'sql-wasm.wasm'));
  check('Production SQLite WASM resource exists', true);
  await launch();
  const native = await desktop.evaluate(({ app, BrowserWindow }) => ({
    packaged: app.isPackaged,
    version: app.getVersion(),
    userData: app.getPath('userData'),
    preferences: BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences(),
  }));
  report.appVersion = native.version;
  check('Electron reports app.isPackaged', native.packaged);
  check('Isolated test profile selected', path.resolve(native.userData) === profile);
  check('Renderer context isolation enabled', native.preferences.contextIsolation === true);
  check('Renderer Node integration disabled', native.preferences.nodeIntegration === false);
  check('Renderer sandbox enabled', native.preferences.sandbox === true);
  check('Web security enabled', native.preferences.webSecurity === true);
  const renderer = await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process, bridge: typeof window.ember?.invoke }));
  check('Renderer has no Node require or process globals', renderer.require === 'undefined' && renderer.process === 'undefined');
  check('Allowlisted application IPC bridge is present', renderer.bridge === 'function');
  await expect(page.getByRole('heading', { name: 'Make room for your next world.' })).toBeVisible({ timeout: 30000 });
  check('Packaged onboarding renders', true);
  await page.getByRole('button', { name: 'Explore modpacks', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'A whole new way to play.' })).toBeVisible();
  await page.getByLabel('Search catalog').fill('adrenaline');
  await expect(page.locator('.project-card').first()).toBeVisible({ timeout: 45000 });
  await expect(page.locator('.results-header')).toContainText('adrenaline', { timeout: 45000 });
  await expect.poll(async () => page.locator('.project-card-title h3').allTextContents(), { timeout: 45000 }).toEqual(expect.arrayContaining([expect.stringMatching(/adrenaline/i)]));
  report.catalogTitles = await page.locator('.project-card-title h3').allTextContents();
  check('Real Modrinth search returns project cards', report.catalogTitles.some(title => /adrenaline/i.test(title)));
  await screenshot('packaged-discover.png');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to your workshop.' })).toBeVisible();
  await expect(page.locator('.project-card').first()).toBeVisible({ timeout: 45000 });
  check('Packaged home and live featured catalog render', true);
  await screenshot('packaged.png');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connected catalogs' })).toBeVisible();
  await expect(page.getByLabel('CurseForge API key')).toHaveValue('');
  const initialConnections=await assertCredentialFreeDriveSettings(page,check);
  await assertNativeFolderGrant(page,driveDestination,check);
  check('Packaged build has no bundled CurseForge or Google credential', initialConnections.settings.curseforgeConfigured===false && initialConnections.drive.configured===false);
  const dummyCredential = `ember-packaged-smoke-${randomUUID()}`;
  const credentialResult = await page.evaluate(async token => {
    const settings = await window.ember.invoke('app.settings', { curseforgeApiKey: token });
    const bootstrap = await window.ember.invoke('app.bootstrap', undefined);
    return { settings, bootstrap };
  }, dummyCredential);
  check('Credential write returns configured flag without returning the credential', credentialResult.settings.curseforgeConfigured === true && credentialResult.bootstrap.settings.curseforgeConfigured === true && !JSON.stringify(credentialResult).includes(dummyCredential) && !('curseforgeApiKey' in credentialResult.settings));
  const encryptedCredential = await fs.readFile(path.join(profile, 'credentials.enc'));
  check('Credential file exists without plaintext dummy token', encryptedCredential.length > 0 && !encryptedCredential.includes(Buffer.from(dummyCredential)));
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  check('Packaged settings save via secure IPC', true);
  // Exercise the real native-picker permission grant without displaying or steering a user's dialog.
  await desktop.evaluate(({dialog},folder)=>{globalThis.__emberSmokeOriginalDialog=dialog.showOpenDialog;dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},driveDestination);
  let googleResult;
  try {
    googleResult=await page.evaluate(async()=>{
      const folder=await window.ember.invoke('app.pickFile',{type:'directory'});
      if(!folder)throw new Error('Diagnostic folder selection cancelled.');
      const configured=await window.ember.invoke('drive.desktop.connect',{folder});
      await window.ember.invoke('app.settings',{googleDriveMode:'desktop',googleDriveBackupEnabled:false,googleDriveBackupIntervalMinutes:17});
      return configured;
    });
  } finally {
    await desktop.evaluate(({dialog})=>{dialog.showOpenDialog=globalThis.__emberSmokeOriginalDialog;delete globalThis.__emberSmokeOriginalDialog;});
  }
  check('Native folder selection configures credential-free local handoff',googleResult.mode==='desktop' && googleResult.configured===true && googleResult.connected===true && path.resolve(googleResult.desktop.folder)===driveDestination);
  check('Ordinary diagnostic folder is not claimed to be a detected Google mount',googleResult.desktop.recognized===false && typeof googleResult.desktop.warning==='string' && googleResult.desktop.warning.length>0);
  check('Folder setup creates no Google OAuth credential file',await fs.access(path.join(profile,'google-drive.enc')).then(()=>false,()=>true));
  await close();
  const fixture=await seedBackupFixture(profile);
  const retryFixture=await seedCommittedRetryFixture(profile);
  await launch();
  await expect(page.getByRole('heading', { name: 'Welcome to your workshop.' })).toBeVisible({ timeout: 30000 });
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  check('Onboarding and theme persist across packaged restart', true);
  const restartedState = await page.evaluate(() => window.ember.invoke('app.bootstrap', undefined));
  check('Encrypted credential decrypts after restart without exposing token', restartedState.settings.curseforgeConfigured === true && !JSON.stringify(restartedState).includes(dummyCredential) && !('curseforgeApiKey' in restartedState.settings));
  check('Desktop destination and backup interval persist across restart',restartedState.drive.mode==='desktop' && restartedState.drive.connected===true && path.resolve(restartedState.drive.desktop.folder)===driveDestination && restartedState.settings.googleDriveBackupIntervalMinutes===17 && restartedState.settings.googleDriveBackupEnabled===false);
  report.committedRetry=await verifyCommittedRetry(page,retryFixture,check);
  await screenshot('packaged-restarted-light.png');
  report.driveHandoff=await verifyDesktopCopy(page,fixture,driveDestination,check);
  await screenshot('packaged-drive-pending-sync.png');
  await close();
  await launch();
  const afterCopyRestart=await page.evaluate(()=>window.ember.invoke('app.bootstrap',undefined));
  assertRetryPersisted(afterCopyRestart,retryFixture,check);
  assertPendingCopy(afterCopyRestart,fixture,driveDestination,check);
  check('Pending local handoff persists across a packaged restart',afterCopyRestart.drive.backups.some(item=>item.backupId===report.driveHandoff.backupId && item.status==='sync-pending'));
  await verifyDesktopRotation(page,fixture,driveDestination,report.driveHandoff,check);
  await close();
  const archiveAfter = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  check('Packaged ASAR remained unchanged during testing', archiveAfter === report.archiveSha256);
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = error instanceof Error ? error.message : String(error);
  if (page && !page.isClosed()) await screenshot('packaged-error.png').catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) {
    try { await close(); } catch (error) { report.shutdownError = error instanceof Error ? error.message : String(error); process.exitCode = 1; }
  }
  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(qa, 'packaged-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
