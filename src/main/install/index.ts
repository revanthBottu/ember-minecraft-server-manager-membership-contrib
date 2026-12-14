import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { InstallContext, InstallerService } from '../contracts';
import type { CatalogFile, CatalogVersion, InstallJob, InstallRequest, ModRecord, ServerKind, ServerRecord, SoftwareVersion } from '../../shared/types';
import { safePath, extractZip } from '../files/safety';
import { writeProperties } from '../properties';
import { renameWithRetry } from '../atomic-rename';
import { SoftwareInstaller, exists } from './software';
import { findPackRoot, unwrapServerPack } from './archives';
import { allowedMrpackUrl, loaderFromCurseForge, loaderFromMrpack, parseCurseForgeManifest, parseMrpack, type CurseForgeManifest, type MrpackManifest } from './manifests';

/** Installation always stages files outside the final instance and never starts third-party code as a server. */
export class Installer implements InstallerService {
  private software: SoftwareInstaller;
  constructor(private readonly context: InstallContext) { this.software = new SoftwareInstaller(context); }
  versions(kind: ServerKind, minecraftVersion?: string): Promise<SoftwareVersion[]> { return this.software.versions(kind, minecraftVersion); }

  async install(server: ServerRecord, request: InstallRequest, job: InstallJob): Promise<ServerRecord> {
    // Stage beside the final instance so the atomic rename also works with another storage drive.
    const parent = path.dirname(server.directory);
    await fs.mkdir(parent, { recursive: true });
    await safePath(parent, path.basename(server.directory));
    const work = await safePath(parent, `.ember-install-${server.id}`);
    const stage = path.join(work, 'server');
    const mods: ModRecord[] = [];
    const warnings = job.warnings ?? [];
    const progress = (phase: InstallJob['phase'], percentage: number, message: string) => {
      Object.assign(job, { phase, progress: percentage, message, updatedAt: new Date().toISOString(), warnings });
      this.context.updateJob({ ...job, warnings: [...warnings] });
      this.context.emit({ type: 'job', data: { ...job, warnings: [...warnings] } });
    };
    try {
      if (await exists(server.directory)) {
        const entries = await fs.readdir(server.directory);
        if (entries.length) throw new Error('Installation refuses to overwrite an existing server directory. Create a separate instance to preserve its world and configuration.');
      }
      await fs.rm(work, { recursive: true, force: true });
      await fs.mkdir(stage, { recursive: true });
      server.status = 'installing'; server.runtimeVerified = false; server.eulaAccepted = false; server.error = undefined;
      progress('preparing', 2, 'Preparing an isolated installation directory');
      this.context.updateServer({ ...server });
      let archive = request.localArchive; let selected: CatalogVersion | undefined;
      if (request.provider && request.projectId && request.versionId) {
        progress('resolving', 5, 'Retrieving the exact modpack release and server metadata');
        const [project, version] = await Promise.all([this.context.catalog.project(request.provider, request.projectId), this.context.catalog.version(request.provider, request.projectId, request.versionId)]);
        if (project.projectType !== 'modpack') throw new Error('This project is not a modpack. Use Add Mods to install it into an existing compatible server.');
        if (project.serverSide === 'unsupported') throw new Error(`${project.title} is marked client-only by its author. Choose a server-compatible modpack.`);
        selected = version;
        Object.assign(server, { provider: request.provider, projectId: project.id, versionId: version.id, modpackName: project.title, iconUrl: project.iconUrl, description: project.description });
        const file = this.packFile(version);
        archive = path.join(work, request.provider === 'modrinth' ? 'pack.mrpack' : 'pack.zip');
        await this.download(file, archive, project.websiteUrl);
      }
      if (archive) {
        progress('resolving', 10, 'Reading and validating the modpack manifest');
        const extracted = path.join(work, 'pack');
        await extractZip(archive, extracted, { modpack: true, maxBytes: 12 * 1024 ** 3, maxEntries: 50_000 });
        const packRoot = await findPackRoot(extracted);
        const mrIndex = path.join(packRoot, 'modrinth.index.json'); const cfIndex = path.join(packRoot, 'manifest.json');
        if (await exists(mrIndex)) {
          const manifest = parseMrpack(await readJson(mrIndex)); const loader = loaderFromMrpack(manifest);
          Object.assign(server, { minecraftVersion: manifest.dependencies.minecraft, kind: loader.kind, loaderVersion: loader.version, modpackName: server.modpackName ?? manifest.name });
          progress('mods', 15, 'Installing files permitted for dedicated servers');
          await this.installMrpack(manifest, stage, mods, warnings, (done, total, name) => progress('mods', 15 + (done / Math.max(total, 1)) * 45, name));
          progress('overrides', 62, 'Applying shared overrides, then server overrides');
          await copyIfPresent(path.join(packRoot, 'overrides'), stage);
          await copyIfPresent(path.join(packRoot, 'server-overrides'), stage);
          // Retain validated references (including skipped client-only files) for matching client exports.
          // Never download those client-only artifacts or trust a pack-supplied Ember sidecar.
          await fs.writeFile(path.join(stage, '.ember-client-index.json'), JSON.stringify(manifest, null, 2), { encoding: 'utf8', flag: 'wx' });
        } else if (await exists(cfIndex)) {
          const manifest = parseCurseForgeManifest(await readJson(cfIndex)); const loader = loaderFromCurseForge(manifest);
          Object.assign(server, { minecraftVersion: manifest.minecraft.version, kind: loader.kind, loaderVersion: loader.version, modpackName: server.modpackName ?? manifest.name });
          let officialMods = false;
          if (selected?.serverPackFileId && request.projectId) {
            progress('server', 14, 'Downloading the author’s official server pack');
            const packVersion = await this.context.catalog.version('curseforge', request.projectId, selected.serverPackFileId);
            const packFile = this.packFile(packVersion); const officialArchive = path.join(work, 'official-server.zip');
            await this.download(packFile, officialArchive, `https://www.curseforge.com/minecraft/modpacks/${request.projectId}`);
            const officialRoot = path.join(work, 'official');
            await extractZip(officialArchive, officialRoot, { modpack: true, maxBytes: 16 * 1024 ** 3, maxEntries: 80_000 });
            const content = await unwrapServerPack(officialRoot, { maxBytes: 16 * 1024 ** 3, maxEntries: 80_000 });
            if (content !== await findPackRoot(officialRoot)) warnings.push('Unwrapped the author\'s nested server archive using safe extraction. The official bundled server files take priority over the client manifest.');
            // Keep the author's config and assets. Launch files are independently regenerated from official loader metadata.
            await copyTree(content, stage);
            officialMods = await hasJars(path.join(stage, 'mods'));
            if (!officialMods && manifest.files.length) warnings.push('The official server archive contains no bundled mods. Its configuration was retained and permitted files are being resolved from the exact manifest. Custom bootstrap scripts are not executed.');
            else warnings.push('Using the author’s official server pack. Included startup scripts are retained as files but never executed by Ember.');
          }
          if (!officialMods) {
            progress('mods', 18, 'Resolving exact CurseForge file IDs');
            await this.installCurseForge(manifest, stage, mods, warnings, (done, total, name) => progress('mods', 18 + (done / Math.max(total, 1)) * 42, name));
            await copyIfPresent(await safePath(packRoot, manifest.overrides), stage);
          }
          warnings.push('CurseForge does not consistently publish server environment metadata. JAR metadata checks are required before this server can start.');
        } else throw new Error('This archive has no supported modpack manifest. Import existing server ZIPs through Import Server and select the correct executable JAR.');
      } else if (request.customJar) {
        if (server.kind !== 'custom') throw new Error('A local JAR can only be used with the Custom server type.');
        const info = await fs.stat(request.customJar); if (!info.isFile() || info.size > 2 * 1024 ** 3 || !request.customJar.toLowerCase().endsWith('.jar')) throw new Error('Select a local server JAR smaller than 2 GB.');
        await fs.copyFile(request.customJar, path.join(stage, 'server.jar'));
        warnings.push('This custom JAR is executable third-party code. Ember cannot certify its source or compatibility.');
      }
      progress('java', 68, 'Selecting a runtime from official Minecraft requirements');
      await this.software.install(server, stage, message => progress(/Java/.test(message) ? 'java' : 'loader', 74, message));
      progress('validating', 92, 'Checking launch files and saving installation provenance');
      if (!server.launch?.args.length) throw new Error('Installation did not generate a launch command.');
      if (server.launch.args.includes('-jar')) {
        const jar = server.launch.args[server.launch.args.indexOf('-jar') + 1];
        const jarPath = await safePath(stage, jar); const stat = await fs.stat(jarPath);
        // Fabric's generated launcher is a tiny manifest-only JAR; size alone is not evidence of corruption.
        const handle = await fs.open(jarPath, 'r'); const signature = Buffer.alloc(4);
        try { await handle.read(signature, 0, 4, 0); } finally { await handle.close(); }
        if (stat.size < 22 || signature.readUInt32LE() !== 0x04034b50) throw new Error('The server launch file is not a valid JAR/ZIP archive.');
      }
      for (const arg of server.launch.args.filter(a => a.startsWith('@'))) await fs.access(await safePath(stage, arg.slice(1)));
      // Pack-supplied EULA/authentication/network configuration must never bypass explicit application choices.
      if (server.kind !== 'velocity') await fs.writeFile(path.join(stage, 'eula.txt'), '# Review https://aka.ms/MinecraftEULA before accepting in Ember.\neula=false\n', 'utf8');
      await enforceLocalDefaults(stage, server);
      await fs.mkdir(path.join(stage, 'mods'), { recursive: true });
      await fs.writeFile(path.join(stage, '.ember-mods.json'), JSON.stringify(mods, null, 2), 'utf8');
      await fs.writeFile(path.join(stage, '.ember-install.json'), JSON.stringify({ version: 1, installedAt: new Date().toISOString(), minecraftVersion: server.minecraftVersion, kind: server.kind, loaderVersion: server.loaderVersion, provider: server.provider, projectId: server.projectId, versionId: server.versionId, warnings, runtimeVerified: false }, null, 2), 'utf8');
      await fs.mkdir(path.dirname(server.directory), { recursive: true });
      if (await exists(server.directory)) await fs.rmdir(server.directory); // succeeds only for the empty directory checked above
      await renameWithRetry(stage, server.directory);
      server.status = server.kind === 'velocity' ? 'stopped' : 'awaiting-eula';
      progress(server.kind === 'velocity' ? 'validating' : 'awaiting-eula', 96, server.kind === 'velocity' ? 'Files installed. Start the local proxy to verify runtime compatibility.' : 'Files installed. Review the Minecraft EULA, then start to verify runtime compatibility.');
      this.context.updateServer({ ...server });
      this.context.emit({ type: 'server', data: { ...server } });
      await fs.rm(work, { recursive: true, force: true });
      return server;
    } catch (error) {
      server.status = 'failed'; server.error = error instanceof Error ? error.message : String(error); server.runtimeVerified = false;
      job.error = server.error; progress('failed', job.progress, server.error);
      this.context.updateServer({ ...server }); this.context.emit({ type: 'server', data: { ...server } });
      // Keep staging evidence and verified download cache for retry. No existing world has been touched.
      throw error;
    }
  }

  private packFile(version: CatalogVersion): CatalogFile {
    const file = version.files.find(f => f.primary && /\.(mrpack|zip)$/i.test(f.name)) ?? version.files.find(f => /\.(mrpack|zip)$/i.test(f.name));
    if (!file) throw new Error('The selected release does not contain a supported .mrpack or .zip archive.');
    return file;
  }
  private async download(file: CatalogFile, destination: string, website: string): Promise<void> {
    if (!file.url) throw new Error(`The author restricts third-party downloads for ${file.name}. Download the exact file from ${website}, then use Import. Ember does not bypass distribution restrictions.`);
    if (!Object.keys(file.hashes).length) throw new Error(`No checksum is provided for ${file.name}; automatic installation cannot verify this file.`);
    await this.context.downloads.download({ url: file.url, destination, name: file.name, hashes: file.hashes, size: file.size || undefined });
  }
  private async installMrpack(manifest: MrpackManifest, stage: string, mods: ModRecord[], warnings: string[], progress: (done: number, total: number, name: string) => void): Promise<void> {
    const files = manifest.files.filter(file => file.env?.server !== 'unsupported');
    const skipped = manifest.files.length - files.length;
    if (skipped) warnings.push(`Skipped ${skipped} file${skipped === 1 ? '' : 's'} explicitly marked client-only in the MRPACK manifest.`);
    let done = 0;
    await limited(files, 4, async file => {
      if (isReserved(file.path)) throw new Error(`The modpack attempts to replace Ember-managed files: ${file.path}`);
      const destination = await safePath(stage, file.path); const urls = file.downloads.filter(allowedMrpackUrl);
      if (!urls.length) throw new Error(`The download host for ${file.path} is not permitted by the MRPACK distribution policy.`);
      let error: unknown;
      for (const url of urls) {
        try { await this.context.downloads.download({ url, destination, name: path.basename(file.path), hashes: file.hashes, size: file.fileSize }); error = undefined; break; }
        catch (e) {
          if (e instanceof Error && /cancelled|shutting down/i.test(e.message)) throw e;
          error = e;
          // Some author-created MRPACK indexes contain a stale byte count even though
          // both hashes identify the exact published artifact. Reconcile only with
          // authoritative metadata for that same CDN URL and every manifest hash.
          const parsed = new URL(url);
          const identity = parsed.hostname === 'cdn.modrinth.com' ? parsed.pathname.match(/^\/data\/([A-Za-z0-9]+)\/versions\/([A-Za-z0-9]+)\/[^/]+$/) : null;
          if (!(e instanceof Error) || !/Download (?:exceeded its declared size|size mismatch)/i.test(e.message) || !identity) continue;
          try {
            const version = await this.context.catalog.version('modrinth', identity[1], identity[2]);
            const published = version.files.find(candidate => candidate.url === url && Object.entries(file.hashes).every(([algorithm, expected]) => candidate.hashes[algorithm]?.toLowerCase() === expected.toLowerCase()));
            if (version.projectId !== identity[1] || version.id !== identity[2] || !published) throw new Error('Modrinth metadata does not confirm the same project, version, URL, and all manifest hashes. No artifact was substituted.');
            if (!Number.isSafeInteger(published.size) || published.size <= 0 || published.size > 8 * 1024 ** 3 || published.size === file.fileSize) throw new Error('Modrinth metadata does not provide a different valid file size.');
            await this.context.downloads.download({ url, destination, name: path.basename(file.path), hashes: file.hashes, size: published.size });
            warnings.push(`Corrected the MRPACK byte count for ${file.path}: ${file.fileSize} to ${published.size} bytes. Modrinth confirmed the exact same URL and all manifest hashes; the downloaded file passed strict size and checksum verification.`);
            error = undefined; break;
          } catch (recoveryError) {
            if (recoveryError instanceof Error && /cancelled|shutting down/i.test(recoveryError.message)) throw recoveryError;
            error = new Error(`Could not reconcile the MRPACK file size for ${file.path}: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`);
          }
        }
      }
      if (error) throw error;
      if (/^mods\/[^/]+\.jar$/i.test(file.path)) {
        const url = urls[0]; const parts = new URL(url).pathname.split('/'); const hosted = new URL(url).hostname === 'cdn.modrinth.com' && parts[1] === 'data' && parts[3] === 'versions';
        mods.push({ id: hosted ? parts[2] : createHash('sha1').update(file.path).digest('hex'), name: path.basename(file.path, '.jar'), version: hosted ? parts[4] : 'unknown', file: path.basename(file.path), enabled: true,
          provider: hosted ? 'modrinth' : undefined, projectId: hosted ? parts[2] : undefined, versionId: hosted ? parts[4] : undefined, hashes: file.hashes, downloadUrl: url, environment: file.env?.server ?? 'unknown' });
      }
      progress(++done, files.length, `Installed ${done} / ${files.length}: ${path.basename(file.path)}`);
    });
  }
  private async installCurseForge(manifest: CurseForgeManifest, stage: string, mods: ModRecord[], warnings: string[], progress: (done: number, total: number, name: string) => void): Promise<void> {
    const files = manifest.files.filter(f => f.required); let done = 0;
    if (manifest.files.some(f => !f.required)) warnings.push('Optional CurseForge manifest entries were omitted from the server installation.');
    const seenNames = new Set<string>();
    await limited(files, 3, async entry => {
      const version = await this.context.catalog.version('curseforge', String(entry.projectID), String(entry.fileID));
      if (version.gameVersions.length && !version.gameVersions.includes(manifest.minecraft.version)) warnings.push(`${version.name}: the provider labels do not list Minecraft ${manifest.minecraft.version}. Preserving the author's exact manifest file; actual JAR constraints and runtime validation must determine compatibility.`);
      const file = version.files.find(f => f.primary) ?? version.files[0];
      if (!file) throw new Error(`CurseForge file ${entry.fileID} has no downloadable artifact.`);
      if (!file.name.toLowerCase().endsWith('.jar')) { warnings.push(`Omitted non-JAR client asset ${file.name}; server packs should provide server assets in overrides.`); progress(++done, files.length, `Checked ${done} / ${files.length}`); return; }
      if (path.basename(file.name) !== file.name || /[\\/:]/.test(file.name)) throw new Error('CurseForge returned an unsafe file name.');
      const key = file.name.toLowerCase(); if (seenNames.has(key)) throw new Error(`Two CurseForge files use the same filename: ${file.name}`); seenNames.add(key);
      const destination = await safePath(stage, `mods/${file.name}`);
      await this.download(file, destination, `https://www.curseforge.com/minecraft/mc-mods/${entry.projectID}/files/${entry.fileID}`);
      mods.push({ id: String(entry.projectID), name: version.name, version: version.version, file: file.name, enabled: true, provider: 'curseforge', projectId: String(entry.projectID), versionId: String(entry.fileID), hashes: file.hashes, downloadUrl: file.url, environment: 'unknown' });
      progress(++done, files.length, `Installed ${done} / ${files.length}: ${file.name}`);
    });
  }
}

function isReserved(relative: string): boolean { return relative.split('/').some(p => p.toLowerCase().startsWith('.ember')); }
async function readJson(file: string): Promise<unknown> { const stat = await fs.stat(file); if (stat.size > 16 * 1024 * 1024) throw new Error('Modpack manifest exceeds the size limit.'); try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new Error(`Invalid JSON in ${path.basename(file)}.`); } }
async function hasJars(directory: string): Promise<boolean> { if (!await exists(directory)) return false; return (await fs.readdir(directory)).some(f => f.toLowerCase().endsWith('.jar')); }
async function copyIfPresent(source: string, destination: string): Promise<void> { if (await exists(source)) await copyTree(source, destination); }
async function copyTree(source: string, destination: string, relative = ''): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Symbolic links are not allowed in modpack overrides.');
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (isReserved(next)) throw new Error(`The pack contains reserved Ember-managed files: ${next}`);
    if (next === 'eula.txt') continue;
    const target = await safePath(destination, entry.name);
    if (entry.isDirectory()) await copyTree(path.join(source, entry.name), target, next);
    else if (entry.isFile()) await fs.copyFile(path.join(source, entry.name), target);
    else throw new Error('Modpack overrides contain an unsupported filesystem entry.');
  }
}
async function limited<T>(items: T[], concurrency: number, operation: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0; let failure: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length && !failure) { const index = cursor++; try { await operation(items[index]); } catch (error) { failure = error; } }
  }));
  if (failure) throw failure;
}
async function enforceLocalDefaults(stage: string, server: ServerRecord): Promise<void> {
  await writeProperties(stage, { 'server-ip': '127.0.0.1', 'server-port': String(server.port), 'online-mode': 'true', 'enable-rcon': 'false', 'enable-query': 'false' });
}
