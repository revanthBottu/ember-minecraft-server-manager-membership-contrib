import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ZipFile } from 'yazl';
import { Store } from '../../src/main/store';
import type { BackupRecord,ServerRecord } from '../../src/shared/types';

const workspace = path.resolve('.');
const screenshots = path.resolve('.local/qa');
let desktop: ElectronApplication;
let page: Page;

async function launch(root: string) {
  const env: Record<string,string> = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string,string] => typeof entry[1] === 'string')), EMBER_DATA_DIR: root, EMBER_NO_BOOTSTRAP_KEY: '1' };
  delete env.CURSEFORGE_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({ executablePath: path.resolve('node_modules/electron/dist/electron.exe'), args: [workspace], env });
  page = await desktop.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return page;
}
async function noHorizontalOverflow() { expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBeTruthy(); }
async function screenshot(name: string) { await fs.mkdir(screenshots, { recursive: true }); await page.screenshot({ path: path.join(screenshots,name), fullPage: true, animations: 'disabled' }); }
async function syntheticJar(entries: Record<string,string>) {
  const zip = new ZipFile(); const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve,reject) => { zip.outputStream.on('data',chunk => chunks.push(chunk)).on('end',() => resolve(Buffer.concat(chunks))).on('error',reject); });
  for (const [name,content] of Object.entries(entries)) zip.addBuffer(Buffer.from(content),name);
  zip.end(); return result;
}

test('filters modpacks by included or excluded mods and opens related packs from a mod page', async () => {
  const root = path.resolve('.local/e2e', randomUUID());
  await launch(root);
  const manifest = { formatVersion: 1, game: 'minecraft', name: 'Fixture', versionId: 'one', dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.17.0' }, files: [] };
  const empty = await syntheticJar({ 'modrinth.index.json': JSON.stringify(manifest) });
  const hash = 'b'.repeat(40);
  const included = await syntheticJar({ 'modrinth.index.json': JSON.stringify({ ...manifest, files: [{ path: 'mods/sodium.jar', hashes: { sha1: hash, sha512: 'c'.repeat(128) }, downloads: ['https://cdn.modrinth.com/test/sodium.jar'], fileSize: 100 }] }) });
  await desktop.evaluate((_electron, data) => {
    const realFetch = globalThis.fetch;
    const projects = [
      { project_id: 'Popular', title: 'Popular Pack', slug: 'popular-pack', downloads: 1000 },
      { project_id: 'Plain', title: 'Plain Pack', slug: 'plain-pack', downloads: 600 },
      { project_id: 'Partial', title: 'Partial Pack', slug: 'partial-pack', downloads: 300 },
    ].map(pack => ({ ...pack, project_type: 'modpack', description: 'Fixture pack', categories: ['fabric'], versions: ['1.21.1'], date_modified: '2026-01-01' }));
    const mod = { project_id: 'SodiumFixture', id: 'SodiumFixture', title: 'Sodium Fixture', slug: 'sodium-fixture', description: 'Fixture mod', downloads: 100, project_type: 'mod' };
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'cdn.modrinth.com' && url.pathname.startsWith('/fixture/')) {
        const bytes = url.pathname.endsWith('Popular.mrpack') ? data.included : data.empty;
        return new Response(new Uint8Array(Buffer.from(bytes, 'base64')));
      }
      if (url.hostname !== 'api.modrinth.com') return realFetch(input, init);
      if (url.pathname === '/v2/search') {
        const isPackSearch = (url.searchParams.get('facets') || '').includes('project_type:modpack');
        const hits = isPackSearch ? projects.slice(Number(url.searchParams.get('offset') || 0)) : [mod];
        return Response.json({ hits, total_hits: isPackSearch ? projects.length + 1 : 1 });
      }
      if (url.pathname === '/v2/version_files') return Response.json({ [data.hash]: { project_id: mod.id } });
      if (url.pathname === `/v2/project/${mod.id}`) return Response.json(mod);
      if (url.pathname.endsWith('/version')) {
        const id = url.pathname.split('/').at(-2);
        if (id === mod.id) return Response.json([]);
        return Response.json([{ id: `${id}One`, project_id: id, name: 'Release', version_number: '1', game_versions: ['1.21.1'], loaders: ['fabric'], date_published: '2026-01-01', version_type: 'release', files: id === 'Partial' ? [] : [{ filename: 'pack.mrpack', primary: true, hashes: {}, url: `https://cdn.modrinth.com/fixture/${id}.mrpack` }] }]);
      }
      return Response.json({}, { status: 404 });
    };
  }, { hash, included: included.toString('base64'), empty: empty.toString('base64') });

  await page.getByRole('button', { name: 'Explore modpacks', exact: true }).last().click();
  await page.getByRole('button', { name: 'Filter by mod', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search for a mod' }).fill('Sodium Fixture');
  await page.getByRole('button', { name: /Sodium Fixture/ }).click();
  await expect(page.locator('.pack-coverage')).toContainText('0 packs checked');
  await page.getByRole('button', { name: 'Check packs', exact: true }).click();
  await expect(page.locator('.pack-coverage')).toContainText('2 verified for exclusions');
  await expect(page.getByRole('button', { name: 'Search more', exact: true })).toBeVisible();
  await expect(page.locator('.project-card h3')).toHaveText(['Popular Pack']);
  await page.getByLabel('Mod membership filter').selectOption('exclude');
  await expect(page.locator('.project-card h3')).toHaveText(['Plain Pack']);
  await page.getByRole('button', { name: 'Discover Mods', exact: true }).click();
  await page.getByRole('heading', { name: 'Sodium Fixture', exact: true }).click();
  const related = page.locator('.related-modpacks');
  await expect(related.getByRole('heading', { name: 'Popular modpacks with this mod' })).toBeVisible();
  await expect(related.getByRole('button', { name: /Popular Pack/ })).toBeVisible();
  await related.getByRole('button', { name: 'Find more modpacks' }).click();
  await expect(page.getByLabel('Mod membership filter')).toHaveValue('include');
  await expect(page.locator('.project-card h3')).toHaveText(['Popular Pack']);
  await noHorizontalOverflow();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const background = page.getByRole('checkbox', { name: 'Refresh the modpack index in the background' });
  await expect(background).not.toBeChecked();
  for (const enabled of [true, false]) {
    await background.setChecked(enabled);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect.poll(() => page.evaluate(async () => (await window.ember.invoke('app.bootstrap', undefined)).settings.backgroundPackIndex)).toBe(enabled);
  }
});

test.afterEach(async () => {
  if (!desktop) return;
  const child = desktop.process();
  await desktop.evaluate(({app}) => {
    const state = globalThis as typeof globalThis & { __emberTestQuitObserver?: (event: {defaultPrevented:boolean;preventDefault():void}) => void };
    if (state.__emberTestQuitObserver) app.removeListener('before-quit',state.__emberTestQuitObserver);
    delete state.__emberTestQuitObserver;
  }).catch(() => {});
  await desktop.close().catch(error => { if (child.exitCode === null && child.signalCode === null) throw error; });
});

test('first launch, catalog, navigation, settings persistence and responsive layouts', async () => {
  test.setTimeout(120000);
  const root = path.resolve('.local/e2e', randomUUID());
  await launch(root);
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Make room for your next world.' })).toBeVisible();
  await screenshot('01-onboarding.png');
  await page.getByRole('button', { name: 'Explore modpacks', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'A whole new way to play.' })).toBeVisible();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('.project-card').first().or(page.locator('.error-box')).first()).toBeVisible({ timeout: 45000 });
  await screenshot('03-discover.png');
  await noHorizontalOverflow();
  if (await page.locator('.project-card').count()) {
    await page.locator('.project-image-button').first().click();
    await expect(page.locator('.project-detail-heading h1')).toBeVisible();
    await expect(page.getByLabel('Release')).toBeEnabled({timeout:30000});
    await screenshot('16-project-details.png');
    await page.getByRole('button',{name:'Versions',exact:false}).first().click();
    await expect(page.locator('.version-row').first()).toBeVisible();
    await screenshot('17-project-releases.png');
    await page.getByRole('button',{name:'Back to modpacks'}).click();
  }
  await page.getByRole('button', { name: 'CurseForge', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connect your CurseForge API key' })).toBeVisible();
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to your workshop.' })).toBeVisible();
  await expect(page.locator('.project-card').first().or(page.locator('.error-box')).first()).toBeVisible({ timeout: 45000 });
  await screenshot('02-home-1440.png');
  await page.getByRole('button',{name:'Create server',exact:true}).click();
  await expect(page.getByRole('heading',{name:'A new world starts here.'})).toBeVisible();
  const creationShare = page.getByRole('dialog').getByRole('switch',{name:'Share publicly with playit.gg'});
  await expect(creationShare).not.toBeChecked();
  await creationShare.check();
  await expect(creationShare).toBeChecked();
  await expect(page.getByRole('dialog').getByRole('button',{name:'Set up playit.gg',exact:true})).toBeEnabled();
  await creationShare.uncheck();
  await expect(page.getByRole('combobox',{name:'Minecraft version',exact:true})).toBeEnabled({timeout:30000});
  await screenshot('18-create-server.png');
  await page.getByRole('button',{name:'Velocity Proxy Connect your Minecraft servers',exact:true}).click();
  const proxyVersion = page.getByRole('combobox',{name:'Proxy software version',exact:true});
  await expect(proxyVersion).toBeEnabled({timeout:30000});
  await expect(proxyVersion).toHaveValue(/^[34]\./);
  await expect(page.getByRole('combobox',{name:'Proxy build',exact:true})).toHaveValue(/^\d+$/,{timeout:30000});
  await expect(page.getByRole('combobox',{name:'Minecraft version',exact:true})).toHaveCount(0);
  await screenshot('19-create-proxy.png');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByRole('button', { name: 'My Servers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your worlds belong here.' })).toBeVisible();
  await page.getByRole('button', { name: 'Downloads', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nothing in transit.' })).toBeVisible();
  await screenshot('04-downloads-empty.png');
  await page.getByRole('button', { name: 'Backups', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Give your world a safety net.' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Google Drive backups' })).toContainText('Set up Google Drive in Settings');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Connected catalogs' })).toBeVisible();
  await expect(page.getByLabel('CurseForge API key')).toHaveAttribute('type','password');
  const driveSettings = page.getByRole('region', { name: 'Google Drive', exact: true });
  await expect(driveSettings).toContainText('Google Drive for desktop');
  await expect(driveSettings.getByRole('button', { name: 'Open Google Drive', exact: true }).or(driveSettings.getByRole('button', { name: 'Get Google Drive', exact: true })).first()).toBeVisible();
  await expect(driveSettings.getByRole('button', { name: 'Choose folder', exact: true })).toBeEnabled();
  await expect(driveSettings.getByRole('button', { name: 'Import Google credentials' })).toHaveCount(0);
  await expect(page.getByLabel('Google OAuth client secret', { exact: true })).toHaveCount(0);
  await expect(driveSettings).toContainText('Live backups keep players connected.');
  await expect(driveSettings.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Automatic Google Drive backups' })).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: 'Google Drive backup interval (minutes)' })).toHaveValue('60');
  await driveSettings.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(screenshots,'22-google-drive-setup-dark.png'), animations: 'disabled' });
  await page.getByRole('spinbutton', { name: 'Google Drive backup interval (minutes)' }).fill('15');
  await page.getByRole('button', { name: 'Save backup preferences', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save backup preferences', exact: true })).toBeEnabled();
  expect(await page.evaluate(async () => (await window.ember.invoke('app.bootstrap', undefined)).settings.googleDriveBackupIntervalMinutes)).toBe(15);
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  expect(await page.evaluate(async () => (await window.ember.invoke('app.bootstrap', undefined)).settings.googleDriveBackupIntervalMinutes)).toBe(15);
  await driveSettings.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(screenshots,'23-google-drive-setup-light.png'), animations: 'disabled' });
  await page.getByRole('heading', { name: 'Settings', exact: true }).scrollIntoViewIfNeeded();
  await screenshot('05-settings-light.png');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await desktop.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1000,720));
  await noHorizontalOverflow();
  await screenshot('06-home-1000.png');
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
  await noHorizontalOverflow();
  await desktop.close();
  await launch(root);
  await expect(page.getByRole('heading', { name: 'Welcome to your workshop.' })).toBeVisible();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await desktop.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1000,720));
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Google Drive backup interval (minutes)' })).toHaveValue('15');
  await expect(page.getByRole('switch', { name: 'Automatic Google Drive backups' })).toBeChecked();
  await page.getByRole('region', { name: 'Google Drive', exact: true }).scrollIntoViewIfNeeded();
  await noHorizontalOverflow();
  await page.screenshot({ path: path.join(screenshots,'24-google-drive-setup-1000.png'), animations: 'disabled' });
});

test('playit.gg stays opt-in across startup, navigation and existing-server changes',async()=>{
  const root=path.resolve('.local/e2e',randomUUID());
  const store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const id=randomUUID(),directory=path.join(root,'servers',id);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'server.properties'),'server-ip=127.0.0.1\nserver-port=25565\nonline-mode=true\n');
  const server:ServerRecord={id,name:'Lantern Valley',kind:'vanilla',minecraftVersion:'1.21.1',directory,
    status:'stopped',port:25565,minMemory:512,maxMemory:1024,eulaAccepted:false,createdAt:new Date().toISOString(),
    runtimeVerified:false,jvmArgs:[]};
  store.put('server',id,server);store.put('settings','app',{onboardingComplete:true});store.close();
  await launch(root);
  const visit=()=>page.getByRole('button',{name:server.name,exact:true}).click();
  const share=()=>page.getByRole('region',{name:'Public access with playit.gg'});
  const toggle=()=>share().getByRole('switch',{name:'Share publicly with playit.gg'});
  await visit();
  await expect(toggle()).not.toBeChecked();
  await toggle().check();
  await expect(share()).toContainText('Finish setup');
  await expect(share().getByRole('button',{name:'Copy public address'})).toHaveCount(0);
  await noHorizontalOverflow();
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  const settings=page.getByRole('region',{name:'playit.gg',exact:true});
  await expect(settings).toContainText('1 server is set to share');
  await expect(settings.getByRole('button',{name:'Set up playit.gg',exact:true})).toBeEnabled();
  await expect(settings.getByRole('switch',{name:'Automatically share new servers'})).toBeDisabled();
  await desktop.close();
  await launch(root);
  await visit();await expect(toggle()).toBeChecked();
  await toggle().uncheck();
  await expect(toggle()).not.toBeChecked();
  const current=await page.evaluate(()=>window.ember.invoke('playit.status',undefined));
  expect(current).toMatchObject({linked:false,autoShareNew:false,servers:[{serverId:id,enabled:false,state:'private'}]});
  await expect(fs.stat(path.join(root,'playit.enc'))).rejects.toThrow(/ENOENT/);
  await expect(fs.stat(path.join(root,'playit'))).rejects.toThrow(/ENOENT/);
  await expect(page.getByRole('region',{name:'Your connection'})).toContainText('Local only');
});

test('linked startup shows eligible tunnels, copies the public address and submits the selected local port',async()=>{
  const root=path.resolve('.local/e2e',randomUUID());
  const store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const id=randomUUID(),directory=path.join(root,'servers',id);
  await fs.mkdir(directory,{recursive:true});
  const server:ServerRecord={id,name:'Valley',kind:'vanilla',minecraftVersion:'1.21.1',directory,
    status:'stopped',port:25565,minMemory:512,maxMemory:1024,eulaAccepted:true,createdAt:new Date().toISOString(),
    runtimeVerified:false,jvmArgs:[]};
  store.put('server',id,server);store.put('settings','app',{onboardingComplete:true});store.close();
  await launch(root);
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  const app=await page.evaluate(()=>window.ember.invoke('app.bootstrap',undefined));
  const slotId=randomUUID(),candidateId=randomUUID(),address='friends.example.test:31234';
  app.playit={...app.playit,linked:true,agent:'online',state:'linked',otherPorts:1,
    servers:[{serverId:id,enabled:true,state:'waiting',slotId,address}],
    importable:[{id:candidateId,address:'existing.example.test'}],
    slots:[{id:slotId,number:1,state:'available',address},
      {id:randomUUID(),number:2,state:'in-use',serverId:randomUUID(),port:25566},
      {id:randomUUID(),number:3,state:'pending'}]};
  // Stub just the linked account in this isolated Electron process. No game, network or clipboard.
  await desktop.evaluate(({ipcMain,BrowserWindow},state)=>{
    const calls:unknown[]=[];
    Object.assign(globalThis,{poolCalls:calls});
    ipcMain.removeHandler('ember:invoke');
    ipcMain.handle('ember:invoke',(_event,{method,input})=>{
      if(method==='app.bootstrap') return {ok:true,value:state};
      calls.push({method,input});
      if(method==='playit.importSlot') {
        state.playit.slots.push({id:input.candidateId,number:4,state:'available',imported:true,address:state.playit.importable[0].address});
        state.playit.importable=[];state.playit.otherPorts=0;
      }
      return {ok:true,value:method==='server.launch'?state.servers[0]:undefined};
    });
    BrowserWindow.getAllWindows()[0].webContents.send('ember:event',{type:'playit',data:state.playit});
  },app);
  await page.locator('.server-card').filter({hasText:server.name}).getByRole('button',{name:'Start',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Start server',exact:true});
  const radio=(name:string)=>dialog.getByRole('radio',{name,exact:true});
  await expect(radio('Tunnel 1')).toBeChecked();
  await expect(radio('Tunnel 2')).toBeDisabled();
  await expect(radio('Tunnel 3')).toBeDisabled();
  await dialog.getByRole('button',{name:'Copy address for tunnel 1'}).click();
  await dialog.getByRole('button',{name:'Use in Ember'}).click();
  await page.getByRole('dialog',{name:'Use this tunnel in Ember?'}).getByRole('button',{name:'Confirm'}).click();
  await expect(radio('Tunnel 4')).toBeEnabled();
  await radio('Private').check();
  await radio('Automatic').check();
  await radio('Tunnel 1').check();
  const start=dialog.getByRole('button',{name:'Start server',exact:true});
  const port=dialog.getByRole('spinbutton',{name:'Local port'});
  await port.fill('1023');
  await expect(start).toBeDisabled();
  await port.fill('31000');
  await start.click();
  await expect(dialog).toHaveCount(0);
  const calls=await desktop.evaluate(()=> (globalThis as typeof globalThis & {poolCalls:unknown[]}).poolCalls);
  expect(calls).toEqual(expect.arrayContaining([
    {method:'app.copy',input:{kind:'address',text:address}},
    {method:'playit.importSlot',input:{candidateId}},
    {method:'server.launch',input:{id,port:31000,tunnel:slotId}},
  ]));
});

test('repeated quit remains intercepted until graceful shutdown completes', async () => {
  const root = path.resolve('.local/e2e',randomUUID());
  await launch(root);
  await expect(page.getByRole('heading',{name:'Make room for your next world.'})).toBeVisible();
  const intercepted = await desktop.evaluate(({app}) => {
    const observed:boolean[] = [];
    const state = globalThis as typeof globalThis & { __emberTestQuitObserver?: (event: {defaultPrevented:boolean;preventDefault():void}) => void };
    state.__emberTestQuitObserver = event => {
      observed.push(event.defaultPrevented);
      // Keep this isolated test application alive long enough to inspect both events.
      event.preventDefault();
    };
    app.on('before-quit',state.__emberTestQuitObserver);
    app.quit();
    app.quit();
    return observed.slice(0,2);
  });
  expect(intercepted).toEqual([true,true]);
});

test('Drive folder UI copies an isolated backup and reports sync pending without account claims',async()=>{
  test.setTimeout(90000);
  const root=path.resolve('.local/e2e',randomUUID()),destination=path.resolve('.local/e2e-drive-destinations',randomUUID());
  const id=randomUUID(),directory=path.join(root,'servers',id);
  await fs.mkdir(destination,{recursive:true});await fs.mkdir(path.join(directory,'world'),{recursive:true});
  await fs.writeFile(path.join(directory,'world','level.dat'),'Synthetic Drive UI fixture; not a Minecraft world');
  await fs.writeFile(path.join(directory,'server.properties'),'server-ip=127.0.0.1\nserver-port=25679\nlevel-name=world\n');
  const store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const server:ServerRecord={id,name:'Drive UI Fixture',kind:'vanilla',minecraftVersion:'1.21.1',directory,status:'stopped',port:25679,minMemory:1024,maxMemory:2048,eulaAccepted:false,createdAt:new Date().toISOString(),runtimeVerified:false,jvmArgs:[]};
  store.put('server',id,server);store.put('settings','app',{onboardingComplete:true,googleDriveBackupEnabled:false});store.close();
  await launch(root);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  const settings=page.getByRole('region',{name:'Google Drive',exact:true});
  await expect(settings.getByRole('button',{name:'Choose folder',exact:true})).toBeEnabled();
  await desktop.evaluate(({dialog},folder)=>{
    const state=globalThis as typeof globalThis & {__emberTestDialog?:typeof dialog.showOpenDialog};
    state.__emberTestDialog=dialog.showOpenDialog;
    dialog.showOpenDialog=(async()=>({canceled:false,filePaths:[folder]})) as typeof dialog.showOpenDialog;
  },destination);
  try{
    await settings.getByRole('button',{name:'Choose folder',exact:true}).click();
    await expect(settings).toContainText('Folder ready');
  }finally{
    await desktop.evaluate(({dialog})=>{
      const state=globalThis as typeof globalThis & {__emberTestDialog?:typeof dialog.showOpenDialog};
      if(state.__emberTestDialog)dialog.showOpenDialog=state.__emberTestDialog;delete state.__emberTestDialog;
    });
  }
  await expect(settings.locator('.drive-linked-folder')).toContainText(destination);
  await expect(settings).toContainText('latest 5 backups per server');
  await expect(settings.locator('.drive-folder-warning')).toContainText('only verifies the local copy');
  await settings.scrollIntoViewIfNeeded();await page.screenshot({path:path.join(screenshots,'29-drive-folder-linked.png'),animations:'disabled'});
  await page.getByRole('button',{name:'Backups',exact:true}).click();
  const backups=page.getByRole('region',{name:'Google Drive backups',exact:true});
  await expect(backups).toContainText('latest 5 backups per server');
  const row=backups.locator('.drive-backup-row').filter({hasText:server.name});
  await row.getByRole('button',{name:'Back up',exact:true}).click();
  await expect(row).toContainText('Copied / sync pending',{timeout:30000});
  await expect(page.locator('.backup-list .backup-row').filter({hasText:'Google Drive backup'}).first()).toContainText('Drive copy');
  await expect(row).toContainText('Last copied');await expect(row).not.toContainText('Last uploaded');
  await expect(backups).toContainText('Automatic backups paused');
  await expect(row).not.toContainText('Next:');
  await expect(row).toContainText('Cloud completion is not confirmed by Ember.');
  const status=await page.evaluate(()=>window.ember.invoke('drive.status',undefined));
  expect(status.mode).toBe('desktop');expect(status.email).toBeUndefined();
  const copied=status.backups.find(item=>item.serverId===id)!;
  expect(copied.status).toBe('sync-pending');expect(copied.lastUploadedAt).toBeUndefined();expect(copied.webViewLink).toBeUndefined();
  const relative=path.relative(destination,copied.copyPath!);expect(relative.startsWith('..')||path.isAbsolute(relative)).toBe(false);
  const original=await page.evaluate(async backupId=>(await window.ember.invoke('app.bootstrap',undefined)).backups.find(item=>item.id===backupId)!,copied.backupId!);
  const archive=await fs.readFile(copied.copyPath!);expect(archive).toEqual(await fs.readFile(original.path));
  await screenshot('30-drive-copy-pending.png');
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1000,720));
  await backups.scrollIntoViewIfNeeded();await noHorizontalOverflow();await page.screenshot({path:path.join(screenshots,'31-drive-copy-pending-1000.png'),animations:'disabled'});
  await desktop.close();await launch(root);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('region',{name:'Google Drive',exact:true})).toContainText('Folder ready');
  await page.getByRole('region',{name:'Google Drive',exact:true}).getByRole('button',{name:'Disconnect',exact:true}).click();
  await expect(page.getByRole('region',{name:'Google Drive',exact:true})).not.toContainText('Folder ready');
  expect((await page.evaluate(()=>window.ember.invoke('drive.status',undefined))).connected).toBe(false);
  expect(await fs.readFile(copied.copyPath!)).toEqual(archive);expect(await fs.readFile(original.path)).toEqual(archive);
  expect(await page.evaluate(async serverId=>(await window.ember.invoke('server.get',{id:serverId})).server.eulaAccepted,id)).toBe(false);
});

test('server deletion needs an exact name and keeps restorable backups across a rename', async () => {
  test.setTimeout(90000);
  const root = path.resolve('.local/e2e', randomUUID());
  const id = randomUUID(), failedId = randomUUID();
  const directory = path.join(root, 'servers', id);
  const world = path.join(directory, 'world', 'level.dat');
  await fs.mkdir(path.dirname(world), { recursive: true });
  await fs.writeFile(world, 'world before rename');
  await fs.writeFile(path.join(directory, 'server.properties'), 'server-port=25685\nserver-ip=127.0.0.1\nlevel-name=world\n');
  const store = await Store.open(root, path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const server: ServerRecord = {
    id, name: 'Pine Valley', directory, kind: 'vanilla', minecraftVersion: '1.21.1',
    status: 'stopped', port: 25685, minMemory: 1024, maxMemory: 2048,
    eulaAccepted: false, createdAt: new Date().toISOString(), runtimeVerified: false, jvmArgs: []
  };
  const failed: ServerRecord = { ...server, id: failedId, name: 'Interrupted install', status: 'failed',
    port: 25686, directory: path.join(root, 'servers', failedId), error: 'Synthetic interrupted download' };
  store.put('server',id,server);
  store.put('server',failedId,failed);
  store.put('settings','app',{onboardingComplete:true,googleDriveBackupEnabled:false});
  store.close();
  await launch(root);
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1000,720));
  const dialog = page.getByRole('dialog', {name:'Delete server?',exact:true});
  const confirmation = dialog.getByRole('textbox',{name:'Type the server name to confirm'});
  const remove = dialog.getByRole('button',{name:'Delete server',exact:true});
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await expect(page.getByRole('button',{name:'Delete Interrupted install',exact:true})).toBeVisible();
  await noHorizontalOverflow();
  await screenshot('32-delete-server-cards.png');
  await page.getByRole('button',{name:'Delete Pine Valley',exact:true}).click();
  await expect(dialog).toContainText('Pine Valley');
  await expect(dialog).toContainText('Google Drive copies are kept');
  await expect(remove).toBeDisabled();
  await confirmation.fill('pine valley');
  await expect(remove).toBeDisabled();
  await expect(dialog).toContainText('must match exactly');
  await confirmation.fill(server.name);
  await expect(remove).toBeEnabled();
  await screenshot('33-delete-server-confirm.png');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  expect(await fs.readFile(world,'utf8')).toBe('world before rename');
  // Simulate lifecycle events arriving while confirmation is open. Never start a JVM here.
  await page.getByRole('button',{name:'Delete Pine Valley',exact:true}).click();
  await confirmation.fill(server.name);
  const emitStatus = (status: ServerRecord['status']) => desktop.evaluate(({BrowserWindow}, data) => {
    BrowserWindow.getAllWindows()[0].webContents.send('ember:event', { type: 'server', data });
  }, { ...server, status });
  await emitStatus('running');
  await expect(dialog.getByRole('button',{name:'Stop server',exact:true})).toBeVisible();
  await expect(remove).toHaveCount(0);
  await emitStatus('installing');
  await expect(dialog).toContainText('Wait for the installation to finish');
  await expect(remove).toBeDisabled();
  await emitStatus('stopped');
  await expect(confirmation).toHaveValue('');
  await expect(remove).toBeDisabled();
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  const old = await page.evaluate(async serverId => window.ember.invoke('backup.create',{serverId,name:'Before rename'}), id);
  const originalArchive = await fs.readFile(old.path);
  await fs.writeFile(world,'world after rename');
  await page.getByRole('button',{name:server.name,exact:true}).click();
  await expect(page.locator('.server-header').getByRole('button',{name:'Delete server',exact:true})).toBeVisible();
  await screenshot('34-delete-server-header.png');
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await page.getByLabel('Server name',{exact:true}).fill('Pine Valley II');
  await page.getByRole('button',{name:'Save server settings',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Pine Valley II',exact:true})).toBeVisible();
  await page.locator('.danger-zone').getByRole('button',{name:'Delete server',exact:true}).click();
  await expect(confirmation).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await page.locator('.server-header').getByRole('button',{name:'Delete server',exact:true}).click();
  await confirmation.fill('Pine Valley II');
  // A file occupying the isolated backup directory simulates a failed safety snapshot.
  const backupFolder = path.dirname(old.path);
  const aside = path.join(root,'backups',randomUUID());
  await fs.rename(backupFolder,aside);
  try {
    await fs.writeFile(backupFolder,'isolated test blocker',{flag:'wx'});
    await remove.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(remove).toBeEnabled();
    expect(await fs.readFile(world,'utf8')).toBe('world after rename');
  } finally {
    await fs.unlink(backupFolder);
    await fs.rename(aside,backupFolder);
  }
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'My servers',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Delete Pine Valley II',exact:true})).toHaveCount(0);
  await expect(fs.stat(directory)).rejects.toMatchObject({code:'ENOENT'});
  expect(await fs.readFile(old.path)).toEqual(originalArchive);
  const preserved = await page.evaluate(async serverId => (await window.ember.invoke('app.bootstrap',undefined)).backups.filter(b => b.serverId === serverId),id);
  expect(preserved.some(b=>b.reason==='pre-modification')).toBe(true);
  expect(preserved.some(b=>b.id===old.id)).toBe(true);
  await page.getByRole('button',{name:'Backups',exact:true}).click();
  const row = page.locator('.backup-row').filter({hasText:'Before rename'});
  await expect(row).toContainText('Deleted server');
  const filter = page.getByRole('combobox',{name:'Filter backups by server'});
  await filter.selectOption({label:'Pine Valley II (deleted)'});
  await expect(page.getByRole('button',{name:'Create backup',exact:true})).toBeDisabled();
  await expect(page.getByText('Restore a backup to bring this deleted server back to My Servers.')).toBeVisible();
  await row.getByRole('button',{name:'Restore',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('Pine Valley II');
  await page.getByRole('button',{name:'Confirm',exact:true}).click();
  await expect(page.getByText('Backup restored.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Create backup',exact:true})).toBeEnabled();
  await expect(filter.locator('option:checked')).toHaveText('Pine Valley II');
  expect(await fs.readFile(world,'utf8')).toBe('world before rename');
  const restored = await page.evaluate(async serverId => (await window.ember.invoke('server.get',{id:serverId})).server,id);
  expect(restored).toMatchObject({name:'Pine Valley II',eulaAccepted:false,runtimeVerified:false});
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await page.getByRole('button',{name:'Delete Interrupted install',exact:true}).click();
  await confirmation.fill(failed.name);
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Delete Interrupted install',exact:true})).toHaveCount(0);
  expect(await fs.readFile(world,'utf8')).toBe('world before rename');
});

test('server automation persists independently and connections respect configured binds',async()=>{
  test.setTimeout(90000);
  const root=path.resolve('.local/e2e',randomUUID());
  const store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const cases=[{name:'Local Connection Fixture',bind:'127.0.0.1',port:25670},{name:'LAN Connection Fixture',bind:'',port:25671},{name:'IPv6 Connection Fixture',bind:'2001:db8::42',port:25672}];
  const fixtures:ServerRecord[]=[];
  for(const entry of cases){
    const id=randomUUID(),directory=path.join(root,'servers',id);await fs.mkdir(directory,{recursive:true});
    await fs.writeFile(path.join(directory,'server.properties'),`server-ip=${entry.bind}\nserver-port=${entry.port}\nmotd=Connection UI fixture\nlevel-name=world\n`);
    const server:ServerRecord={id,name:entry.name,kind:'vanilla',minecraftVersion:'1.21.1',directory,status:'stopped',port:entry.port,minMemory:1024,maxMemory:2048,eulaAccepted:false,createdAt:new Date().toISOString(),runtimeVerified:false,jvmArgs:[]};
    store.put('server',id,server);fixtures.push(server);
  }
  store.put('settings','app',{onboardingComplete:true});store.close();
  await launch(root);
  await page.getByRole('button',{name:cases[0].name,exact:true}).click();
  let connection=page.getByRole('region',{name:'Your connection',exact:true});
  await expect(connection).toContainText('Local only');
  await expect(connection.locator('.server-address strong')).toHaveText('127.0.0.1:25670');
  await expect(connection.getByRole('button',{name:'Copy LAN address',exact:true})).toBeDisabled();
  await screenshot('25-connection-local.png');
  // Exercise the real validated IPC handler without touching the user's clipboard.
  await desktop.evaluate(({clipboard})=>{
    let saved = '';
    clipboard.writeText = async text=>{ saved=text; };
    clipboard.readText = async ()=>saved;
  });
  const copy=connection.getByRole('button',{name:'Copy address',exact:true});
  await copy.click();
  await expect(copy).toHaveText('Copied');
  expect(await desktop.evaluate(({clipboard})=>clipboard.readText())).toBe('127.0.0.1:25670');
  await page.evaluate(()=>window.ember.invoke('app.copy',{kind:'address',text:'join.example.org:31876'}));
  expect(await desktop.evaluate(({clipboard})=>clipboard.readText())).toBe('join.example.org:31876');
  await desktop.evaluate(({clipboard})=>{clipboard.readText=async()=>'different';});
  await copy.click();
  const manual=page.getByRole('dialog',{name:'Copy address manually'});
  await expect(manual.getByRole('textbox')).toHaveValue('127.0.0.1:25670');
  await manual.getByRole('button',{name:'Done'}).click();
  await page.locator('.automation-overview>summary').click();
  await expect(page.getByRole('switch',{name:'Start when Ember opens'})).not.toBeChecked();
  await expect(page.getByRole('switch',{name:'Restart after a crash'})).not.toBeChecked();
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await page.getByLabel('Server name',{exact:true}).fill('Unsaved configuration name');
  await page.getByRole('switch',{name:'Start when Ember opens'}).check();
  await page.getByRole('switch',{name:'Restart after a crash'}).check();
  await page.getByRole('button',{name:'Save automation',exact:true}).click();
  await expect(page.getByRole('button',{name:'Save automation',exact:true})).toBeEnabled();
  const saved=await page.evaluate(async id=>(await window.ember.invoke('server.get',{id})).server,fixtures[0].id);
  expect(saved.autoStart).toBe(true);expect(saved.autoRestart).toBe(true);expect(saved.name).toBe(cases[0].name);expect(saved.eulaAccepted).toBe(false);
  await expect(page.getByRole('region',{name:'Start and recovery'})).toContainText('Manual stops and closing Ember never trigger a restart.');
  await screenshot('28-server-automation.png');
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await page.getByRole('button',{name:cases[1].name,exact:true}).click();
  connection=page.getByRole('region',{name:'Your connection',exact:true});
  await expect(connection).toContainText('Network enabled');
  await expect(connection.locator('.server-address strong')).toHaveText('localhost:25671');
  const addresses=await page.evaluate(async()=>(await window.ember.invoke('app.bootstrap',undefined)).host.lanAddresses);
  for(const address of [...new Set(addresses)].filter(value=>!value.includes(':'))){
    await expect(connection.getByText(`${address}:25671`,{exact:true})).toBeVisible();
  }
  if(addresses.some(value=>!value.includes(':')))await expect(connection.getByRole('button',{name:'Copy LAN address',exact:true}).first()).toBeEnabled();
  await screenshot('26-connection-network.png');
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await page.getByRole('button',{name:cases[2].name,exact:true}).click();
  connection=page.getByRole('region',{name:'Your connection',exact:true});
  await expect(connection).toContainText('Specific interface');
  await expect(connection.locator('.server-address strong')).toHaveText('[2001:db8::42]:25672');
  await expect(connection).not.toContainText('127.0.0.1');
  await expect(connection.getByRole('button',{name:'Copy LAN address',exact:true})).toHaveCount(0);
  await noHorizontalOverflow();await screenshot('27-connection-ipv6.png');
  await desktop.close();await launch(root);
  await page.getByRole('button',{name:cases[0].name,exact:true}).click();
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('switch',{name:'Start when Ember opens'})).toBeChecked();
  await expect(page.getByRole('switch',{name:'Restart after a crash'})).toBeChecked();
  expect(await page.evaluate(async id=>(await window.ember.invoke('server.get',{id})).server.eulaAccepted,fixtures[0].id)).toBe(false);
  await page.getByRole('switch',{name:'Start when Ember opens'}).uncheck();
  await page.getByRole('switch',{name:'Restart after a crash'}).uncheck();
  await page.getByRole('button',{name:'Save automation',exact:true}).click();
  await expect(page.getByRole('button',{name:'Save automation',exact:true})).toBeEnabled();
});

test('synthetic stopped server UI: EULA gate, console, files, worlds, settings, backups', async () => {
  test.setTimeout(120000);
  const root = path.resolve('.local/e2e', randomUUID()); const id = randomUUID(); const directory = path.join(root,'servers',id);
  const proxyId = randomUUID(); const proxyDirectory = path.join(root,'servers',proxyId);
  await fs.mkdir(directory,{recursive:true});
  await fs.writeFile(path.join(directory,'server.properties'),'motd=UI fixture\nserver-ip=127.0.0.1\nserver-port=25565\nlevel-name=world\nonline-mode=true\nmax-players=20\n');
  await fs.mkdir(path.join(directory,'mods')); await fs.mkdir(path.join(directory,'world')); await fs.writeFile(path.join(directory,'world','level.dat'),'synthetic test file; not a Minecraft world');
  const store = await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
  const server:ServerRecord = {id,name:'UI Test Workshop',kind:'fabric',minecraftVersion:'1.20.1',loaderVersion:'0.16.14',directory,status:'stopped',port:25565,minMemory:1024,maxMemory:4096,eulaAccepted:false,createdAt:new Date().toISOString(),runtimeVerified:false,jvmArgs:[]};
  const fixtureBackupPath=path.join(root,'backups','live-snapshot-ui-fixture.zip');
  await fs.mkdir(path.dirname(fixtureBackupPath),{recursive:true});
  const fixtureArchive=await syntheticJar({'world/level.dat':'Synthetic backup UI fixture; not a Minecraft world'});
  await fs.writeFile(fixtureBackupPath,fixtureArchive);
  const fixtureBackup:BackupRecord={id:randomUUID(),serverId:id,serverName:server.name,name:'Live snapshot UI fixture',createdAt:new Date().toISOString(),size:fixtureArchive.length,path:fixtureBackupPath,reason:'scheduled',snapshot:{mode:'live-files',warnings:['Fixture warning: mod-managed files changed during capture.']}};
  store.put('backup',fixtureBackup.id,fixtureBackup);
  await fs.mkdir(proxyDirectory,{recursive:true});
  await fs.writeFile(path.join(proxyDirectory,'velocity.toml'),'config-version = "2.7"\nbind = "127.0.0.1:25566"\nmotd = "Proxy UI fixture"\nshow-max-players = 50\nonline-mode = true\n[servers]\nlobby = "127.0.0.1:25565"\ntry = ["lobby"]\n');
  store.put('server',id,server);store.put('server',proxyId,{...server,id:proxyId,directory:proxyDirectory,name:'Proxy UI Fixture',kind:'velocity',minecraftVersion:'3.4.0',loaderVersion:'500',port:25566});store.put('settings','app',{onboardingComplete:true});store.close();
  await launch(root);
  await page.getByRole('button',{name:'UI Test Workshop',exact:true}).click();
  await expect(page.getByRole('heading',{name:'UI Test Workshop',exact:true})).toBeVisible();
  await expect(page.getByText('Awaiting runtime validation',{exact:true})).toBeVisible();
  await screenshot('07-server-overview.png');
  await page.getByRole('button',{name:'Start server',exact:true}).click();
  await expect(page.getByRole('heading',{name:'One last thing before you play.'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Accept & start server'})).toBeDisabled();
  await screenshot('08-eula-gate.png');
  await page.getByRole('button',{name:'Not now'}).click();
  expect(await page.evaluate(async id => (await window.ember.invoke('server.get',{id})).server.eulaAccepted,id)).toBe(false);
  await page.getByRole('tab',{name:'Console',exact:true}).click();
  await expect(page.getByLabel('Server command')).toBeDisabled();
  await screenshot('09-console.png');
  await page.getByRole('tab',{name:'Mods',exact:false}).click();
  await expect(page.getByRole('heading',{name:'A blank canvas for your pack.'})).toBeVisible();
  await page.getByRole('tab',{name:'Files',exact:true}).click();
  await page.getByRole('button',{name:'server.properties',exact:true}).click();
  await expect(page.getByLabel('File contents')).toHaveValue(/motd=UI fixture/);
  await page.getByLabel('File contents').fill('motd=Edited by UI test\nserver-ip=127.0.0.1\nserver-port=25565\nlevel-name=world\nonline-mode=true\nmax-players=20\n');
  await page.getByRole('button',{name:'Save file',exact:true}).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  expect(await fs.readFile(path.join(directory,'server.properties'),'utf8')).toContain('Edited by UI test');
  await page.getByRole('button',{name:'New folder',exact:true}).click();
  await page.getByLabel('Folder name').fill('configuration-notes');
  await page.getByRole('button',{name:'Continue',exact:true}).click();
  await expect(page.getByRole('button',{name:'configuration-notes',exact:true})).toBeVisible();
  await screenshot('10-files.png');
  await page.getByRole('tab',{name:'Worlds',exact:true}).click();
  await expect(page.getByRole('heading',{name:'world',exact:true})).toBeVisible();
  await screenshot('11-worlds.png');
  await page.getByRole('tab',{name:'Backups',exact:true}).click();
  const fixtureBackupRow=page.locator('.backup-row').filter({hasText:'Live snapshot UI fixture'});
  await expect(fixtureBackupRow).toContainText('Live backup');
  await expect(fixtureBackupRow).toContainText('Files copied while running');
  await fixtureBackupRow.locator('summary').click();
  await expect(fixtureBackupRow.getByText('Fixture warning: mod-managed files changed during capture.',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Create backup',exact:true}).click();
  await expect(page.locator('.backup-row').filter({hasText:'Manual'})).toHaveCount(1,{timeout:30000});
  await screenshot('12-backups.png');
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await page.getByLabel('Server name',{exact:true}).fill('Renamed UI Workshop');
  await page.getByRole('button',{name:'Save server settings',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Renamed UI Workshop',exact:true})).toBeVisible();
  await screenshot('13-server-settings.png');
  await page.getByRole('tab',{name:'Performance',exact:true}).click();
  await expect(page.getByText('Measured, never guessed.',{exact:true})).toBeVisible();
  await noHorizontalOverflow();
  await screenshot('14-performance.png');
  await desktop.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1000,720));
  await noHorizontalOverflow();
  await screenshot('15-server-1000.png');
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await page.getByRole('button',{name:'Proxy UI Fixture',exact:true}).click();
  await expect(page.getByRole('tab',{name:'Plugins',exact:true})).toBeVisible();
  await expect(page.getByRole('tab',{name:'Worlds',exact:true})).toHaveCount(0);
  await expect(page.getByRole('tab',{name:'Players',exact:true})).toHaveCount(0);
  await expect(page.locator('.server-header')).toContainText('Proxy version 3.4.0');
  await page.getByRole('button',{name:'Start server',exact:true}).click();
  await expect(page.locator('.toast-error')).toBeVisible();
  await expect(page.getByRole('heading',{name:'One last thing before you play.'})).toHaveCount(0);
  expect(await page.evaluate(async id => (await window.ember.invoke('server.get',{id})).server.eulaAccepted,proxyId)).toBe(false);
  await page.getByRole('button',{name:'Dismiss notification'}).click();
  await page.getByRole('tab',{name:'Settings',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Difficulty',exact:true})).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'World seed',exact:false})).toHaveCount(0);
  await expect(page.getByRole('spinbutton',{name:'Server port',exact:true})).toBeVisible();
  const proxyPortBox = await page.getByRole('spinbutton',{name:'Server port',exact:true}).boundingBox();
  const proxyPlayersBox = await page.getByRole('spinbutton',{name:'Maximum players',exact:true}).boundingBox();
  expect(proxyPortBox!.x).toBeGreaterThan(proxyPlayersBox!.x + proxyPlayersBox!.width);
  await screenshot('20-proxy-settings.png');
  await page.getByRole('tab',{name:'Plugins',exact:true}).click();
  await page.getByRole('button',{name:'Find plugins',exact:true}).first().click();
  await expect(page.getByRole('combobox',{name:'Minecraft version filter'})).toHaveValue('');
  await expect(page.getByRole('combobox',{name:'Mod loader filter'})).toHaveValue('velocity');
  const unknownJar = await syntheticJar({'META-INF/MANIFEST.MF':'Manifest-Version: 1.0\n'});
  await Promise.all(Array.from({length:100},(_,index) => fs.writeFile(path.join(directory,'mods',`unknown-fixture-${index}.jar`),unknownJar)));
  await fs.writeFile(path.join(directory,'mods','client-only-fixture.jar'),await syntheticJar({'fabric.mod.json':JSON.stringify({schemaVersion:1,id:'client_only_fixture',name:'Client-only UI fixture',version:'1.0.0',environment:'client',depends:{minecraft:'1.20.1'}})}));
  await page.getByRole('button',{name:'My Servers',exact:true}).click();
  await page.getByRole('button',{name:'Renamed UI Workshop',exact:true}).click();
  await expect(page.locator('.compatibility-errors')).toContainText('client_only_fixture');
  const notices = page.locator('.compatibility-details');
  await expect(notices).toHaveJSProperty('open',false);
  expect(await notices.locator('article').count()).toBeGreaterThanOrEqual(100);
  expect((await notices.boundingBox())!.height).toBeLessThan(130);
  await expect(notices.locator('article').first()).not.toBeVisible();
  await screenshot('21-compatibility-collapsed.png');
  await notices.locator('summary').click();
  await expect(notices.locator('article').first()).toBeVisible();
  await page.getByRole('tab',{name:'Mods',exact:false}).click();
  await expect(page.locator('.compatibility-errors')).toContainText('client_only_fixture');
  await expect(page.locator('.compatibility-details')).toHaveJSProperty('open',false);
});
