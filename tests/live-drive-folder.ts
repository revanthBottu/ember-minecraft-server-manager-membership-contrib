/** Explicit Google Drive for desktop connection check. Copies only a generated ~1–2 KiB test ZIP. */
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DriveFolderClient } from '../src/main/cloud/drive-folder';
import { zipDirectory } from '../src/main/files/safety';

async function main() {
  if (!process.argv.includes('--allow-live-copy')) throw new Error('This live check writes one generated test ZIP to Google Drive. Run only after explicit authorization with --allow-live-copy.');
  const runId = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`;
  const root = path.resolve('.local', 'drive-folder-live', runId); await fs.mkdir(root, { recursive: true });
  const client = new DriveFolderClient({ protectedRoots: () => [path.resolve('.'), root] });
  const report: Record<string, any> = { runId, startedAt: new Date().toISOString(), root, passed: false };
  const reportFile = path.join(root, 'results.json');
  try {
    report.discovery = await client.status();
    assert.equal(report.discovery.installed, true, 'The official Drive for desktop client must be installed.');
    assert.equal(report.discovery.running, true, 'Drive for desktop must be running.');
    assert.equal(report.discovery.candidates.length, 1, 'This live check requires exactly one detected mounted My Drive folder.');
    const folder = await client.configure(report.discovery.candidates[0].path); assert.equal(folder.recognized, true);
    const privateFile = path.join(root, '.private-drive-folder.json'); await fs.writeFile(privateFile, JSON.stringify(folder, null, 2), { flag: 'wx', mode: 0o600 });
    report.identityFile = privateFile; report.folder = { path: folder.path, realPath: folder.realPath, recognized: folder.recognized, marker: folder.marker };
    const backupId = randomUUID(), serverId = `connection-check-${randomUUID()}`, content = path.join(root, 'generated'); await fs.mkdir(content);
    await fs.writeFile(path.join(content, 'EMBER-CONNECTION-CHECK.txt'), `Ember Google Drive for desktop connection check\nThis archive contains generated test text only. No server, account, credential or personal files are included.\nCreated: ${new Date().toISOString()}\nBackup ID: ${backupId}\nGenerated correlation payload:\n${randomBytes(1024).toString('hex')}\n`);
    const source = path.join(root, 'Ember-Connection-Check.zip'); await zipDirectory(content, source);
    const bytes = await fs.readFile(source); assert.ok(bytes.length >= 1024 && bytes.length <= 2048, 'Connection check ZIP must stay within 1–2 KiB.');
    report.source = { path: source, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), md5: createHash('md5').update(bytes).digest('hex') };
    report.serverId = serverId; report.backupId = backupId; report.fileName = `${backupId}.zip`;
    const progress: { bytes: number; total: number }[] = [];
    report.copy = await client.copy({ source, serverId, backupId, folder }, (bytes, total) => { progress.push({ bytes, total }); });
    assert.equal(report.copy.sha256, report.source.sha256); assert.equal(report.copy.bytes, bytes.length);
    await client.validate(folder);
    const destinationBytes = await fs.readFile(report.copy.path); assert.deepEqual(destinationBytes, bytes);
    report.destinationMd5 = createHash('md5').update(destinationBytes).digest('hex');
    const before = await fs.stat(report.copy.path, { bigint: true });
    report.deduplicated = await client.copy({ source, serverId, backupId, folder });
    const after = await fs.stat(report.copy.path, { bigint: true }); assert.deepEqual(report.deduplicated, report.copy); assert.equal(after.ino, before.ino); assert.equal(after.mtimeNs, before.mtimeNs);
    const reopened = new DriveFolderClient({ protectedRoots: () => [path.resolve('.'), root] });
    await reopened.validate(JSON.parse(await fs.readFile(privateFile, 'utf8'))); reopened.shutdown();
    report.progress = progress; report.persistedIdentityValidated = true; report.localHandoffVerified = true;
    report.remoteUploadConfirmed = false; report.remoteNote = 'Local handoff and bytes verified. Google Drive for desktop controls syncing; cloud arrival requires independent confirmation.';
    report.passed = true;
  } catch (error) { report.error = (error as Error).message; process.exitCode = 1; }
  finally { client.shutdown(); report.completedAt = new Date().toISOString(); await fs.writeFile(reportFile, JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify({ passed: report.passed, error: report.error, serverId: report.serverId, backupId: report.backupId, fileName: report.fileName, path: report.copy?.path, sha256: report.copy?.sha256, md5: report.destinationMd5, bytes: report.copy?.bytes, reportFile, identityFile: report.identityFile, remoteUploadConfirmed: false }, null, 2));
}
void main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
