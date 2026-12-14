// Shared packaged diagnostics. All files are isolated test fixtures, never a user's Drive folder.
import { expect } from '@playwright/test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import initSqlJs from 'sql.js';
import yauzl from 'yauzl';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const within = (root, file) => {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export async function assertCredentialFreeDriveSettings(page, check) {
  const settings = page.getByRole('region', { name: 'Google Drive', exact: true });
  await expect(settings).toBeVisible();
  await expect(settings).not.toContainText(/Google Cloud|OAuth|client secret|client ID|Import Google credentials/i);
  await expect(settings.getByRole('button', { name: /choose.*folder|select.*folder/i })).toBeVisible();
  const state = await page.evaluate(() => window.ember.invoke('app.bootstrap', undefined));
  check('Normal Google Drive setup uses desktop folders without Cloud app credentials', state.drive.mode === 'desktop' && state.settings.googleDriveMode === 'desktop');
  return state;
}

export async function assertNativeFolderGrant(page, destination, check) {
  if (!within(path.resolve('.local'), destination)) throw new Error('Diagnostic folder must remain inside .local.');
  await fs.mkdir(destination, { recursive: true });
  const denied = await page.evaluate(async folder => {
    try { await window.ember.invoke('drive.desktop.connect', { folder }); return ''; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }, destination);
  check('Renderer cannot choose a destination without a native-picker grant', /native file picker/i.test(denied));
  check('Rejected destination selection creates no marker or backup directory', (await fs.readdir(destination)).length === 0);
}

// Call only after closing the app; never edit a SQLite profile while its owner is running.
export async function seedBackupFixture(profile) {
  if (!within(path.resolve('.local'), profile)) throw new Error('Smoke fixtures must remain inside .local.');
  const id = randomUUID();
  const directory = path.join(profile, 'servers', id);
  await fs.mkdir(path.join(directory, 'world'), { recursive: true });
  const canary = `Isolated backup handoff fixture ${id}; no Minecraft server was started.`;
  await fs.writeFile(path.join(directory, 'world', 'ember-backup-smoke.txt'), canary);
  await fs.writeFile(path.join(directory, 'world', 'level.dat'), 'Diagnostic fixture only; not Minecraft world data.');
  await fs.writeFile(path.join(directory, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=28991\nlevel-name=world\n');
  await fs.writeFile(path.join(directory, 'eula.txt'), 'eula=false\n');
  const server = { id, name: 'Backup handoff test fixture', kind: 'custom', minecraftVersion: '1.21.1', directory, status: 'awaiting-eula', port: 28991, minMemory: 256, maxMemory: 1024, eulaAccepted: false, runtimeVerified: false, createdAt: new Date().toISOString(), jvmArgs: [] };
  const file = path.join(profile, 'state.sqlite');
  const SQL = await initSqlJs({ locateFile: () => path.resolve('node_modules/sql.js/dist/sql-wasm.wasm') });
  const database = new SQL.Database(await fs.readFile(file));
  try {
    database.run('INSERT INTO records(kind,id,value) VALUES (?,?,?)', ['server', id, JSON.stringify(server)]);
    database.run('INSERT INTO records(kind,id,value) VALUES (?,?,?)', ['mods', id, '[]']);
    await fs.writeFile(file, database.export());
  } finally { database.close(); }
  return { server, canary };
}

function zipEntry(file, expected) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error || new Error('ZIP not opened.'));
      let found = false;
      zip.on('error', reject);
      zip.on('end', () => { if (!found) reject(new Error(`Missing backup fixture entry: ${expected}`)); });
      zip.on('entry', entry => {
        if (entry.fileName !== expected) return zip.readEntry();
        found = true;
        if (entry.uncompressedSize > 1024 * 1024) { zip.close(); return reject(new Error('Diagnostic ZIP entry unexpectedly large.')); }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) { zip.close(); return reject(streamError || new Error('ZIP entry unavailable.')); }
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', failure => { zip.close(); reject(failure); });
          stream.on('end', () => { zip.close(); resolve(Buffer.concat(chunks)); });
        });
      });
      zip.readEntry();
    });
  });
}

export function assertPendingCopy(state, fixture, destination, check) {
  const copied = state.drive.backups.find(item => item.serverId === fixture.server.id);
  const backup = state.backups.find(item => item.id === copied?.backupId);
  check('Desktop copy remains Pending sync with no remote completion claim', copied?.status === 'sync-pending' && copied.destination === 'desktop' && typeof copied.lastCopiedAt === 'string' && typeof copied.copyPath === 'string' && !copied.lastUploadedAt && !copied.fileId && !copied.webViewLink);
  check('Copy and backup records retain only a verified local destination', !!backup?.driveSync && !backup.drive && within(destination, copied.copyPath) && backup.driveSync.path === copied.copyPath && /^[a-f0-9]{64}$/.test(backup.driveSync.sha256));
  const server = state.servers.find(item => item.id === fixture.server.id);
  check('Backup fixture remains unstarted with EULA unaccepted', server?.eulaAccepted === false && server.runtimeVerified === false && server.status === 'awaiting-eula');
  return { copied, backup };
}

export async function verifyDesktopRotation(page,fixture,destination,initial,check) {
  const directory=path.dirname(initial.copyPath);
  if(!within(destination,directory))throw new Error('Expected a private smoke-test destination.');
  const canary=path.join(directory,'unmanaged.zip');
  await fs.writeFile(canary,fixture.canary,{flag:'wx'});
  const ids=[initial.backupId];
  const hashes=new Map();
  for(let i=0;i<5;i++) {
    await page.evaluate(serverId=>window.ember.invoke('drive.backupNow',{serverId}),fixture.server.id);
    let last;
    await expect.poll(async()=>{
      const drive=await page.evaluate(()=>window.ember.invoke('drive.status',undefined));
      last=drive.backups.find(r=>r.serverId===fixture.server.id);
      if(last?.status==='failed'||last?.retentionWarning)throw new Error(last.error||last.retentionWarning);
      return last?.status==='sync-pending' && !!last.backupId && !ids.includes(last.backupId);
    },{timeout:45000,intervals:[100,250,500]}).toBe(true);
    if(!within(directory,last.copyPath))throw new Error('The test backup changed folders.');
    ids.push(last.backupId);
    hashes.set(last.backupId,sha256(await fs.readFile(last.copyPath)));
  }
  const expected=[...ids.slice(-5).map(id=>id+'.zip'),'unmanaged.zip'].sort();
  check('Six packaged backups retain the latest five across an app restart',
    JSON.stringify((await fs.readdir(directory)).sort())===JSON.stringify(expected));
  check('The unmanaged archive is preserved',await fs.readFile(canary,'utf8')===fixture.canary);
  const records=(await page.evaluate(()=>window.ember.invoke('app.bootstrap',undefined))).backups;
  for(const id of ids.slice(-5)){
    const record=records.find(r=>r.id===id);
    const file=path.join(directory,id+'.zip');
    if(record?.driveSync?.sha256!==hashes.get(id)||sha256(await fs.readFile(file))!==hashes.get(id))
      throw new Error('An expected copy changed after rotation.');
  }
  check('Each retained packaged backup has its recorded SHA-256',true);
}

export async function verifyDesktopCopy(page, fixture, destination, check) {
  await page.evaluate(serverId => window.ember.invoke('drive.backupNow', { serverId }), fixture.server.id);
  await expect.poll(async () => {
    const drive = await page.evaluate(() => window.ember.invoke('drive.status', undefined));
    const state = drive.backups.find(item => item.serverId === fixture.server.id);
    if (state?.status === 'failed') throw new Error(state.error || 'Folder copy failed.');
    return state?.status;
  }, { timeout: 45000, intervals: [100, 250, 500] }).toBe('sync-pending');
  const state = await page.evaluate(() => window.ember.invoke('app.bootstrap', undefined));
  const { copied, backup } = assertPendingCopy(state, fixture, destination, check);
  const local = await fs.readFile(backup.path), handedOff = await fs.readFile(copied.copyPath);
  check('Actual backup ZIP and handed-off ZIP are byte-identical and SHA-256 verified', local.equals(handedOff) && sha256(local) === backup.driveSync.sha256 && local.length === backup.size);
  check('Copied archive contains the original fixture canary', (await zipEntry(copied.copyPath, 'world/ember-backup-smoke.txt')).toString('utf8') === fixture.canary);
  check('Original fixture file remains unchanged', await fs.readFile(path.join(fixture.server.directory, 'world', 'ember-backup-smoke.txt'), 'utf8') === fixture.canary);
  await page.getByRole('button', { name: 'Backups', exact: true }).click();
  const region = page.getByRole('region', { name: 'Google Drive backups' });
  await expect(region).toContainText(/sync pending|pending sync/i);
  await expect(region).not.toContainText(/Upload verified|Backup verified in Google Drive|Last uploaded|Synced to Google Drive/i);
  await expect(page.locator('.backup-summary strong').first()).toHaveText('1', { timeout: 20000 });
  await expect(page.locator('.backup-list')).toContainText('Google Drive backup');
  check('Automatic UI refresh exposes the real local recovery point', true);
  return { serverId: fixture.server.id, backupId: backup.id, sourceZip: backup.path, copyPath: copied.copyPath, sha256: backup.driveSync.sha256, bytes: backup.size, status: copied.status, remoteVerified: false, testDestination: 'Isolated local fixture; not a real Google Drive sync folder' };
}
