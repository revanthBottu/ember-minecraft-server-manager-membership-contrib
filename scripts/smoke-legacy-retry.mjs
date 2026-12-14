// Packaged IPC regression using an inspection-only fixture. No Java is executed.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import initSqlJs from 'sql.js';
import yazl from 'yazl';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const u2 = value => { const result = Buffer.alloc(2); result.writeUInt16BE(value); return result; };
const u4 = value => { const result = Buffer.alloc(4); result.writeUInt32BE(value); return result; };
const join = (...parts) => Buffer.concat(parts);
function legacyAnnotationClass() {
  const pool = [];
  const add = value => { pool.push(value); return pool.length; };
  const utf8 = value => { const data = Buffer.from(value); return add(join(Buffer.from([1]), u2(data.length), data)); };
  const clazz = value => add(join(Buffer.from([7]), u2(utf8(value))));
  const self = clazz('fixture/LegacySmoke'), parent = clazz('java/lang/Object');
  const descriptor = utf8('Lnet/minecraftforge/fml/common/Mod;');
  const fields = { modid: 'legacy_smoke', name: 'Legacy metadata fixture', version: '1.0', acceptedMinecraftVersions: '[1.12]', dependencies: 'required:forge@[14.23.5.0,)' };
  const pairs = Object.entries(fields).map(([name, value]) => join(u2(utf8(name)), Buffer.from([115]), u2(utf8(value))));
  const body = join(u2(1), u2(descriptor), u2(pairs.length), ...pairs);
  const attribute = join(u2(utf8('RuntimeVisibleAnnotations')), u4(body.length), body);
  return join(u4(0xcafebabe), u2(0), u2(52), u2(pool.length + 1), ...pool, u2(0x21), u2(self), u2(parent), u2(0), u2(0), u2(0), u2(1), attribute);
}
function zip(entries) {
  return new Promise((resolve, reject) => {
    const archive = new yazl.ZipFile(), chunks = [];
    archive.outputStream.on('data', chunk => chunks.push(chunk));
    archive.outputStream.on('error', reject); archive.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    for (const [name, data] of Object.entries(entries)) archive.addBuffer(Buffer.isBuffer(data) ? data : Buffer.from(data), name);
    archive.end();
  });
}
async function inventory(directory) {
  const output = {};
  async function walk(relative = '') {
    for (const entry of (await fs.readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) output[child.replaceAll('\\', '/')] = sha256(await fs.readFile(path.join(directory, child)));
      else throw new Error('Unexpected symbolic link in packaged retry fixture.');
    }
  }
  await walk(); return output;
}

// The application must be closed while its isolated SQLite fixture is seeded.
export async function seedCommittedRetryFixture(profile) {
  const relative = path.relative(path.resolve('.local'), path.resolve(profile));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Retry smoke profile must remain inside .local.');
  const id = randomUUID(), directory = path.join(profile, 'servers', id), javaPath = path.join(profile, 'inspection-only-java-placeholder.exe');
  await fs.mkdir(path.join(directory, 'mods'), { recursive: true });
  await fs.mkdir(path.join(directory, 'config')); await fs.mkdir(path.join(directory, 'world'));
  await fs.writeFile(javaPath, 'Inspection-only smoke fixture. This file must never be executed.');
  const rawInfo = JSON.stringify([{ modid: 'legacy_smoke', name: 'Legacy metadata fixture', version: '9.9-stale', mcversion: '[1.9.4]', description: 'raw control\ninside a Gson-compatible string' }]).replace('raw control\\ninside', 'raw control\ninside');
  await fs.writeFile(path.join(directory, 'mods', 'legacy-fixture.jar'), await zip({ 'mcmod.info': rawInfo, 'fixture/LegacySmoke.class': legacyAnnotationClass() }));
  await fs.writeFile(path.join(directory, 'server.jar'), await zip({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n\n' }));
  await fs.writeFile(path.join(directory, 'world', 'original-world-canary.dat'), 'Original opaque world data must survive metadata retry.');
  await fs.writeFile(path.join(directory, 'config', 'preserved.cfg'), 'existing-setting=keep\n');
  await fs.writeFile(path.join(directory, 'server.properties'), 'server-ip=127.0.0.1\nserver-port=28992\nmax-players=7\n');
  await fs.writeFile(path.join(directory, 'eula.txt'), '# Preserve this comment\neula=false\n');
  const server = { id, name: 'Legacy retry inspection fixture', kind: 'forge', minecraftVersion: '1.12.2', loaderVersion: '14.23.5.2860', javaVersion: 8, directory, status: 'failed', port: 28992, minMemory: 256, maxMemory: 1024, eulaAccepted: false, runtimeVerified: false, createdAt: new Date().toISOString(), jvmArgs: [], error: 'Metadata inspection failed before recovery.', launch: { javaPath, args: ['-jar', 'server.jar', 'nogui'], cwd: directory } };
  await fs.writeFile(path.join(directory, '.ember-install.json'), JSON.stringify({ version: 1, kind: server.kind, minecraftVersion: server.minecraftVersion, loaderVersion: server.loaderVersion, installedAt: new Date().toISOString() }));
  const databaseFile = path.join(profile, 'state.sqlite'), SQL = await initSqlJs({ locateFile: () => path.resolve('node_modules/sql.js/dist/sql-wasm.wasm') }), database = new SQL.Database(await fs.readFile(databaseFile));
  try { database.run('INSERT INTO records(kind,id,value) VALUES (?,?,?)', ['server', id, JSON.stringify(server)]); database.run('INSERT INTO records(kind,id,value) VALUES (?,?,?)', ['mods', id, '[]']); await fs.writeFile(databaseFile, database.export()); }
  finally { database.close(); }
  return { server, inventory: await inventory(directory) };
}

export async function verifyCommittedRetry(page, fixture, check) {
  const result = await page.evaluate(async id => {
    const before = await window.ember.invoke('app.bootstrap', undefined);
    const recovered = await window.ember.invoke('server.action', { id, action: 'retry' });
    const detail = await window.ember.invoke('server.get', { id });
    const after = await window.ember.invoke('app.bootstrap', undefined);
    let startError = '';
    try { await window.ember.invoke('server.action', { id, action: 'start' }); }
    catch (error) { startError = error instanceof Error ? error.message : String(error); }
    return { recovered, detail, beforeIds: before.servers.map(server => server.id), afterIds: after.servers.map(server => server.id), startError };
  }, fixture.server.id);
  check('Packaged retry revalidates the committed instance without creating a duplicate', result.recovered.id === fixture.server.id && result.recovered.directory === fixture.server.directory && JSON.stringify(result.beforeIds.sort()) === JSON.stringify(result.afterIds.sort()));
  const mod = result.detail.mods.find(item => item.id === 'legacy_smoke');
  check('Packaged legacy parser accepts Gson controls and honors actual annotation constraints', mod?.version === '1.0' && mod.metadata.depends.minecraft === '[1.12,1.12.2]' && mod.metadata.depends.forge === '[14.23.5.0,)' && result.detail.issues.every(issue => issue.severity !== 'error'));
  check('Recovered installation remains unverified with EULA unaccepted', result.recovered.status === 'awaiting-eula' && result.recovered.runtimeVerified === false && result.recovered.eulaAccepted === false && !result.recovered.error);
  check('Packaged EULA gate prevents launching the inspection-only fixture', /EULA/i.test(result.startError));
  check('Metadata retry preserves every existing world, config, EULA and launch file byte', JSON.stringify(await inventory(fixture.server.directory)) === JSON.stringify(fixture.inventory));
  return { serverId: fixture.server.id, status: result.recovered.status, runtimeVerified: false, eulaAccepted: false, sourceFiles: Object.keys(fixture.inventory).length, syntheticFixture: true, javaExecuted: false };
}
export function assertRetryPersisted(state, fixture, check) {
  const server = state.servers.find(item => item.id === fixture.server.id);
  check('Committed-instance metadata recovery persists across packaged restart', server?.status === 'awaiting-eula' && server.eulaAccepted === false && server.runtimeVerified === false && !server.error);
}
