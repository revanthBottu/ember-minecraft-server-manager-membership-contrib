// Exercises the portable bootstrap itself; it never runs the NSIS setup installer.
// CDP attachment follows https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp.
import { chromium, expect } from '@playwright/test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertCredentialFreeDriveSettings, assertNativeFolderGrant } from './smoke-drive-folder.mjs';

const packageVersion=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
const executable = path.resolve(process.argv[2] || `release/Ember-Portable-${packageVersion}-x64.exe`);
if (!/portable/i.test(path.basename(executable))) throw new Error('This runner accepts only the portable executable, never the setup installer.');
const qa = path.resolve('.local/qa');
const testRoot = path.resolve('.local/portable-smoke');
await fs.mkdir(qa, { recursive: true });
await fs.mkdir(testRoot, { recursive: true });
const runRoot = await fs.mkdtemp(path.join(testRoot, 'run-'));
const profile = path.join(runRoot, 'profile');
await fs.mkdir(profile);
const execFileAsync = promisify(execFile);
let active;
let browser;
let page;
const report = { startedAt: new Date().toISOString(), executable, profile, status: 'running', checks: [], launches: [], screenshots: [] };
const check = (name, value) => {
  if (!value) throw new Error(`Portable smoke check failed: ${name}`);
  report.checks.push({ name, passed: true });
};
const within = (root, file) => { const relative = path.relative(path.resolve(root), path.resolve(file)); return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };
const exists = async file => { try { await fs.access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(error => error ? reject(error) : resolve(port)); });
});
const deadline = async (promise, milliseconds, message) => {
  let timer;
  try { return await Promise.race([promise, new Promise((_,reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]); }
  finally { clearTimeout(timer); }
};
const takeScreenshot = async name => {
  const output = path.join(qa,name);
  await page.screenshot({ path: output, fullPage: true, animations: 'disabled' });
  report.screenshots.push(output);
};
async function extractedProcesses(temporary) {
  const script = "$root = [IO.Path]::GetFullPath($env:EMBER_PORTABLE_SMOKE_TEMP).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar; @(Get-CimInstance Win32_Process -Filter \"Name = 'Ember.exe'\" | Where-Object { $_.ExecutablePath -and ([IO.Path]::GetFullPath($_.ExecutablePath)).StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } | Select-Object ProcessId, ExecutablePath) | ConvertTo-Json -Compress";
  const {stdout} = await execFileAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:10000,env:{...process.env,EMBER_PORTABLE_SMOKE_TEMP:temporary}});
  const parsed = stdout.trim() ? JSON.parse(stdout) : [];
  return Array.isArray(parsed) ? parsed : [parsed];
}
async function launch(number) {
  const temporary = path.join(runRoot, `temporary-${number}`);
  await fs.mkdir(temporary);
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([,value]) => typeof value === 'string'));
  Object.assign(env, { EMBER_DATA_DIR: profile, EMBER_NO_BOOTSTRAP_KEY: '1', TEMP: temporary, TMP: temporary });
  delete env.CURSEFORGE_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.EMBER_DEV_URL;
  const child = spawn(executable, [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'], { cwd: path.dirname(executable), env, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
  const launchReport = { number, bootstrapPid: child.pid, temporary, endpoint, method: 'portable bootstrap + Playwright Chromium CDP' };
  report.launches.push(launchReport);
  let launchError;
  const exit = new Promise(resolve => { child.once('exit', (code,signal) => resolve({code,signal})); child.once('error', error => { launchError = error; resolve({code:null,signal:null}); }); });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-8000); });
  child.stderr.on('data', chunk => { output = (output + chunk.toString()).slice(-8000); });
  active = { child, exit, launchReport, temporary };
  const started = Date.now();
  let available = false;
  while (Date.now() - started < 90000) {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Portable bootstrap exited before the app opened (code ${child.exitCode}). ${output}`);
    try { const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(500) }); if (response.ok && (await response.json()).webSocketDebuggerUrl) { available = true; break; } } catch {}
    await delay(200);
  }
  check(`Launch ${number}: loopback CDP endpoint becomes available`, available);
  browser = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
  const context = browser.contexts()[0];
  page = context.pages().find(candidate => candidate.url().startsWith('file:')) || context.pages()[0] || await context.waitForEvent('page', { timeout: 30000 });
  await page.waitForURL(/^file:/, { timeout: 30000 });
  await page.waitForLoadState('domcontentloaded');
  const location = fileURLToPath(page.url());
  const boundary = `${path.sep}app.asar${path.sep}`;
  const marker = location.indexOf(boundary);
  check(`Launch ${number}: UI is loaded from the portable ASAR`, marker >= 0 && within(temporary, location));
  const archive = location.slice(0,marker) + `${path.sep}app.asar`;
  check(`Launch ${number}: extracted production payload exists`, await exists(archive));
  launchReport.extractedArchive = archive;
  launchReport.archiveSha256=createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  const expectedArchive=path.resolve('release/win-unpacked/resources/app.asar');
  check(`Launch ${number}: portable payload matches the current unpacked build`,launchReport.archiveSha256===createHash('sha256').update(await fs.readFile(expectedArchive)).digest('hex'));
  launchReport.loadedUrl = page.url();
  launchReport.startupMilliseconds = Date.now() - started;
  const cdp = await browser.newBrowserCDPSession();
  launchReport.appProcessIds = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(process => ({id:process.id,type:process.type}));
  await cdp.detach();
  const security = await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process, bridge: typeof window.ember?.invoke }));
  check(`Launch ${number}: secure desktop bridge is present without Node globals`, security.require === 'undefined' && security.process === 'undefined' && security.bridge === 'function');
  const state = await page.evaluate(() => window.ember.invoke('app.bootstrap', undefined));
  check(`Launch ${number}: portable profile stays isolated`, path.resolve(state.settings.storagePath) === profile);
  check(`Launch ${number}: no temporary CurseForge credential was imported`, state.settings.curseforgeConfigured === false);
  return state;
}
async function closeNormally() {
  if (!active) return;
  const current = active;
  // This uses Electron's normal window close / before-quit path, not process termination.
  if (page && !page.isClosed()) await page.evaluate(() => window.close()).catch(() => {});
  const exit = await deadline(current.exit, 30000, 'Portable application did not exit gracefully within 30 seconds.');
  current.launchReport.exitCode = exit.code;
  current.launchReport.exitSignal = exit.signal;
  check(`Launch ${current.launchReport.number}: portable bootstrap exits cleanly`, exit.code === 0 && exit.signal === null);
  if (browser) await browser.close().catch(() => {});
  browser = undefined; page = undefined;
  check(`Launch ${current.launchReport.number}: bootstrap removes the extracted application payload`, !await exists(current.launchReport.extractedArchive));
  const knownPids = current.launchReport.appProcessIds || [];
  let remaining = [];
  for (let attempt=0; attempt<15; attempt++) {
    remaining = knownPids.filter(({id}) => { try { process.kill(id,0); return true; } catch(error) { if(error.code==='ESRCH')return false; throw error; } });
    if (!remaining.length) break;
    await delay(200);
  }
  check(`Launch ${current.launchReport.number}: recorded Electron processes have exited`, remaining.length === 0);
  const residualProcesses = await extractedProcesses(current.temporary);
  check(`Launch ${current.launchReport.number}: no extracted Ember or crash-handler process remains`, residualProcesses.length === 0);
  current.launchReport.remainingTemporaryEntries = await fs.readdir(current.temporary);
  active = undefined;
}
try {
  check('Portable executable exists', await exists(executable));
  const initial = await fs.readFile(executable);
  report.executableBytes = initial.length;
  report.executableSha256 = createHash('sha256').update(initial).digest('hex');
  await launch(1);
  await expect(page.getByRole('heading',{name:'Make room for your next world.'})).toBeVisible({timeout:30000});
  check('Portable first-launch onboarding renders',true);
  await page.getByRole('button',{name:'Explore modpacks',exact:true}).last().click();
  await expect(page.getByRole('heading',{name:'A whole new way to play.'})).toBeVisible();
  await page.getByLabel('Search catalog').fill('adrenaline');
  await expect.poll(async () => page.locator('.project-card-title h3').allTextContents(),{timeout:45000}).toEqual(expect.arrayContaining([expect.stringMatching(/adrenaline/i)]));
  check('Portable live Modrinth discovery works',true);
  await takeScreenshot('portable-discover.png');
  await page.getByRole('button',{name:'Home',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Welcome to your workshop.'})).toBeVisible();
  await expect(page.locator('.project-card').first()).toBeVisible({timeout:45000});
  await takeScreenshot('portable.png');
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  const driveState=await assertCredentialFreeDriveSettings(page,check);
  await assertNativeFolderGrant(page,path.join(runRoot,'unpicked-folder'),check);
  check('Portable Drive setup starts without configured folder or OAuth account',driveState.drive.configured===false && driveState.drive.connected===false);
  await page.getByRole('button',{name:'Light',exact:true}).click();
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  check('Portable settings save succeeds',true);
  await page.evaluate(()=>window.ember.invoke('app.settings',{googleDriveMode:'desktop',googleDriveBackupEnabled:false,googleDriveBackupIntervalMinutes:17}));
  await closeNormally();
  check('Profile database remains after portable payload cleanup',await exists(path.join(profile,'state.sqlite')));
  const restarted = await launch(2);
  await expect(page.getByRole('heading',{name:'Welcome to your workshop.'})).toBeVisible({timeout:30000});
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  check('Portable settings and onboarding persist across actual bootstrap restarts',restarted.settings.theme==='light' && restarted.settings.onboardingComplete===true);
  check('Portable desktop mode and interval persist without cloud authorization',restarted.drive.mode==='desktop' && restarted.drive.configured===false && restarted.drive.connected===false && restarted.settings.googleDriveMode==='desktop' && restarted.settings.googleDriveBackupIntervalMinutes===17 && restarted.settings.googleDriveBackupEnabled===false);
  check('Portable folder setup requires no Google OAuth credential file',!await exists(path.join(profile,'google-drive.enc')));
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await assertCredentialFreeDriveSettings(page,check);
  await takeScreenshot('portable-restarted-light.png');
  await closeNormally();
  check('Portable executable is unchanged by testing',createHash('sha256').update(await fs.readFile(executable)).digest('hex')===report.executableSha256);
  report.status='passed';
} catch(error) {
  report.status='failed'; report.error=error instanceof Error?error.message:String(error); process.exitCode=1;
  if(page&&!page.isClosed())await takeScreenshot('portable-error.png').catch(()=>{});
} finally {
  if(active) {
    try { await closeNormally(); }
    catch(error) {
      report.cleanupError=error instanceof Error?error.message:String(error); process.exitCode=1;
      // Emergency cleanup is limited to this script's still-running bootstrap and its children.
      const child=active?.child;
      if(child&&child.pid&&child.exitCode===null&&child.signalCode===null) {
        await execFileAsync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}).catch(()=>{});
        report.forcedCleanup=true;
      }
      if(active?.temporary) for(const process of await extractedProcesses(active.temporary).catch(()=>[])) {
        if(within(active.temporary,process.ExecutablePath)) {
          await execFileAsync('taskkill.exe',['/PID',String(process.ProcessId),'/T','/F'],{windowsHide:true}).catch(()=>{});
          report.forcedCleanup=true;
        }
      }
      if(browser)await browser.close().catch(()=>{});
    }
  }
  report.finishedAt=new Date().toISOString();
  await fs.writeFile(path.join(qa,'portable-report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
}
