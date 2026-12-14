import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { XMLParser } from 'fast-xml-parser';
import type { InstallContext } from '../contracts';
import type { ServerRecord, SoftwareVersion, ServerKind } from '../../shared/types';
import { requestJson, requestText } from '../catalog/http';
import { requiredJava, javaEnvironment, trackJavaHelper } from '../runtime/java';
import { neoforgeMinecraftVersion } from './manifests';

const MANIFEST = 'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json';
const PAPER = 'https://fill.papermc.io/v3';
interface MinecraftManifest { versions: { id: string; type: string; url: string; sha1: string }[] }
interface MinecraftVersion { id: string; javaVersion?: { majorVersion: number }; downloads?: { server?: { url: string; size: number; sha1: string } } }
interface PaperBuild { id: number; channel: string; downloads: Record<string, { name: string; url: string; size: number; checksums: Record<string, string> }> }
function token(value: string): string { if (!/^[\w.+-]{1,120}$/.test(value)) throw new Error('Invalid Minecraft or loader version.'); return encodeURIComponent(value); }
function newest(a: SoftwareVersion, b: SoftwareVersion): number { return b.id.localeCompare(a.id, undefined, { numeric: true }); }

export class SoftwareInstaller {
  constructor(private readonly context: InstallContext) {}
  async versions(kind: ServerKind, minecraftVersion?: string): Promise<SoftwareVersion[]> {
    if (kind === 'custom') return [];
    if (kind === 'vanilla') {
      const manifest = await requestJson<MinecraftManifest>(MANIFEST, {}, 300_000);
      return manifest.versions.filter(v => v.type === 'release').map(v => ({ id: v.id, stable: true }));
    }
    if (['paper', 'folia', 'velocity'].includes(kind)) {
      if (!minecraftVersion) {
        const data = await requestJson<{ versions: Record<string, string[]> }>(`${PAPER}/projects/${kind}`);
        return Object.values(data.versions).flat().map(id => ({ id, stable: !/snapshot|pre|rc/i.test(id) })).sort(newest);
      }
      const builds = await requestJson<PaperBuild[]>(`${PAPER}/projects/${kind}/versions/${token(minecraftVersion)}/builds`);
      return builds.map(b => ({ id: String(b.id), stable: b.channel === 'STABLE' }));
    }
    if (kind === 'purpur') {
      if (!minecraftVersion) { const data = await requestJson<{ versions: string[] }>('https://api.purpurmc.org/v2/purpur'); return data.versions.map(id => ({ id, stable: true })).sort(newest); }
      const data = await requestJson<{ builds: { all: string[] } }>(`https://api.purpurmc.org/v2/purpur/${token(minecraftVersion)}`);
      return data.builds.all.map(id => ({ id, stable: true })).sort(newest);
    }
    if (kind === 'fabric' || kind === 'quilt') {
      const base = kind === 'fabric' ? 'https://meta.fabricmc.net/v2' : 'https://meta.quiltmc.org/v3';
      if (!minecraftVersion) { const data = await requestJson<{ version: string; stable?: boolean }[]>(`${base}/versions/game`); return data.map(v => ({ id: v.version, stable: v.stable !== false })); }
      const data = await requestJson<{ loader: { version: string; stable?: boolean } }[]>(`${base}/versions/loader/${token(minecraftVersion)}`);
      return data.map(v => ({ id: v.loader.version, stable: v.loader.stable ?? !/alpha|beta|rc/i.test(v.loader.version) })).sort(newest);
    }
    if (kind === 'forge') {
      const data = await requestJson<Record<string, string[]>>('https://files.minecraftforge.net/net/minecraftforge/forge/maven-metadata.json', {}, 300_000);
      if (!minecraftVersion) return Object.keys(data).map(id => ({ id, stable: true })).sort(newest);
      return (data[minecraftVersion] ?? []).map(id => ({ id: id.startsWith(`${minecraftVersion}-`) ? id.slice(minecraftVersion.length + 1) : id, stable: true })).sort(newest);
    }
    if (kind === 'neoforge') {
      const parsed = new XMLParser().parse(await requestText('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml'));
      const raw = parsed?.metadata?.versioning?.versions?.version;
      if (!Array.isArray(raw)) throw new Error('NeoForge returned invalid Maven metadata.');
      const ids = raw.map(String);
      if (!minecraftVersion) return [...new Set(ids.map(neoforgeMinecraftVersion).filter((v): v is string => !!v))].map(id => ({ id, stable: true })).sort(newest);
      return ids.filter(id => neoforgeMinecraftVersion(id) === minecraftVersion).map(id => ({ id, stable: !/alpha|beta|rc/i.test(id) })).sort(newest);
    }
    throw new Error(`Automatic installation is not available for ${kind}. Import a trusted custom JAR instead.`);
  }

  async metadata(minecraftVersion: string): Promise<MinecraftVersion> {
    const manifest = await requestJson<MinecraftManifest>(MANIFEST, {}, 300_000);
    const selected = manifest.versions.find(v => v.id === minecraftVersion);
    if (!selected) throw new Error(`Minecraft ${minecraftVersion} is not listed in Mojang’s official version manifest.`);
    return requestJson<MinecraftVersion>(selected.url, {}, 3_600_000);
  }

  async install(server: ServerRecord, stage: string, progress: (text: string) => void): Promise<void> {
    const kind = server.kind; const version = server.minecraftVersion;
    const metadata = kind === 'velocity' || kind === 'custom' ? undefined : await this.metadata(version);
    const minimumJava = requiredJava(version, kind);
    server.javaVersion = Math.max(metadata?.javaVersion?.majorVersion ?? minimumJava, ['paper', 'purpur', 'folia', 'velocity'].includes(kind) ? minimumJava : 0);
    progress(`Preparing Java ${server.javaVersion}`);
    const java = await this.context.java.ensure(server.javaVersion);
    let args: string[];
    const downloadVanilla = async () => {
      const file = metadata?.downloads?.server;
      if (!file) throw new Error(`Mojang does not publish a server JAR for Minecraft ${version}.`);
      await this.context.downloads.download({ url: file.url, destination: path.join(stage, 'server.jar'), name: `Minecraft ${version}`, hashes: { sha1: file.sha1 }, size: file.size });
    };
    if (kind === 'custom') {
      await fs.access(path.join(stage, 'server.jar'));
      args = ['-jar', 'server.jar', 'nogui'];
    } else if (kind === 'vanilla') {
      progress(`Downloading Minecraft ${version}`); await downloadVanilla(); args = ['-jar', 'server.jar', 'nogui'];
    } else if (['paper', 'folia', 'velocity'].includes(kind)) {
      const builds = await requestJson<PaperBuild[]>(`${PAPER}/projects/${kind}/versions/${token(version)}/builds`);
      const build = server.loaderVersion ? builds.find(b => String(b.id) === server.loaderVersion) : builds.find(b => b.channel === 'STABLE');
      if (!build) throw new Error(`No ${server.loaderVersion ? 'matching' : 'stable'} ${kind} build is available for ${version}. Choose an explicitly listed build.`);
      const file = build.downloads['server:default'];
      if (!file?.url || !file.checksums?.sha256) throw new Error('PaperMC did not provide a verified server download.');
      server.loaderVersion = String(build.id); progress(`Downloading ${kind} build ${build.id}`);
      await this.context.downloads.download({ url: file.url, destination: path.join(stage, 'server.jar'), name: file.name, size: file.size, hashes: file.checksums });
      args = ['-jar', 'server.jar', ...(kind === 'velocity' ? [] : ['nogui'])];
      if (kind === 'velocity') await fs.writeFile(path.join(stage, 'velocity.toml'), defaultVelocityConfig(server.port), 'utf8');
    } else if (kind === 'purpur') {
      const build = await requestJson<{ build: string; md5: string; result: string }>(`https://api.purpurmc.org/v2/purpur/${token(version)}/${server.loaderVersion ? token(server.loaderVersion) : 'latest'}`);
      if (build.result !== 'SUCCESS' || !build.md5) throw new Error('Purpur has no successful verified build for this version.');
      server.loaderVersion = build.build; progress(`Downloading Purpur build ${build.build}`);
      await this.context.downloads.download({ url: `https://api.purpurmc.org/v2/purpur/${token(version)}/${token(build.build)}/download`, destination: path.join(stage, 'server.jar'), name: `Purpur ${version}`, hashes: { md5: build.md5 } });
      args = ['-jar', 'server.jar', 'nogui'];
    } else if (kind === 'fabric') {
      const versions = await this.versions(kind, version);
      server.loaderVersion = this.chooseLoader(server.loaderVersion, versions, kind);
      const installers = await requestJson<{ version: string; stable: boolean; url: string }[]>('https://meta.fabricmc.net/v2/versions/installer');
      const installer = installers.find(i => i.stable) ?? installers[0];
      if (!installer) throw new Error('Fabric did not list an installer.');
      const sha = await this.checksum(`${installer.url}.sha256`, 'sha256');
      const installerPath = path.join(stage, '.ember-fabric-installer.jar');
      await this.context.downloads.download({ url: installer.url, destination: installerPath, name: `Fabric installer ${installer.version}`, hashes: sha });
      await downloadVanilla();
      progress(`Installing Fabric Loader ${server.loaderVersion}`);
      await runInstaller(java.path, ['-jar', installerPath, 'server', '-dir', stage, '-mcversion', version, '-loader', server.loaderVersion], stage, progress);
      await fs.access(path.join(stage, 'fabric-server-launch.jar'));
      args = ['-jar', 'fabric-server-launch.jar', 'nogui'];
      await fs.rm(installerPath, { force: true });
    } else if (kind === 'quilt') {
      const versions = await this.versions(kind, version); server.loaderVersion = this.chooseLoader(server.loaderVersion, versions, kind);
      const installers = await requestJson<{ version: string; url: string; hashes: Record<string, string>; file_size: number }[]>('https://meta.quiltmc.org/v3/versions/installer');
      const installer = installers.find(i => !/alpha|beta|rc/i.test(i.version)) ?? installers[0];
      if (!installer) throw new Error('Quilt did not list an installer.');
      const installerPath = path.join(stage, '.ember-quilt-installer.jar');
      await this.context.downloads.download({ url: installer.url, destination: installerPath, name: `Quilt installer ${installer.version}`, hashes: installer.hashes, size: installer.file_size });
      await downloadVanilla();
      progress(`Installing Quilt Loader ${server.loaderVersion}`);
      await runInstaller(java.path, ['-jar', installerPath, 'install', 'server', version, server.loaderVersion, `--install-dir=${stage}`], stage, progress);
      await fs.access(path.join(stage, 'quilt-server-launch.jar'));
      args = ['-jar', 'quilt-server-launch.jar', 'nogui'];
      await fs.rm(installerPath, { force: true });
    } else if (kind === 'forge' || kind === 'neoforge') {
      const versions = await this.versions(kind, version); server.loaderVersion = this.chooseLoader(server.loaderVersion, versions, kind);
      const fullVersion = kind === 'forge' ? `${version}-${server.loaderVersion}` : server.loaderVersion;
      const base = kind === 'forge' ? `https://maven.minecraftforge.net/net/minecraftforge/forge/${token(fullVersion)}/forge-${token(fullVersion)}` : `https://maven.neoforged.net/releases/net/neoforged/neoforge/${token(fullVersion)}/neoforge-${token(fullVersion)}`;
      const url = `${base}-installer.jar`; const installerPath = path.join(stage, `.ember-${kind}-installer.jar`);
      await this.context.downloads.download({ url, destination: installerPath, name: `${kind} installer ${server.loaderVersion}`, hashes: await this.checksum(`${url}.sha1`, 'sha1') });
      progress(`Installing ${kind} ${server.loaderVersion}. Library downloads may take several minutes.`);
      await runInstaller(java.path, ['-jar', installerPath, '--installServer', stage], stage, progress);
      const argName = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
      const argsPath = kind === 'forge' ? path.join('libraries', 'net', 'minecraftforge', 'forge', fullVersion, argName) : path.join('libraries', 'net', 'neoforged', 'neoforge', fullVersion, argName);
      if (await exists(path.join(stage, argsPath))) args = [`@${argsPath.replaceAll('\\', '/')}`, 'nogui'];
      else {
        const names = await fs.readdir(stage);
        const candidates = names.filter(n => n.toLowerCase().startsWith('forge-') && n.endsWith('.jar') && !n.includes('installer'));
        const preferred = candidates.find(n => n === `forge-${fullVersion}.jar`) ?? candidates.find(n => n === `forge-${fullVersion}-universal.jar`);
        if (!preferred) throw new Error('The loader installer finished without producing its expected launch files.');
        args = ['-jar', preferred, 'nogui'];
      }
      await fs.rm(installerPath, { force: true });
    } else throw new Error(`Automatic installation for ${kind} is not supported.`);
    server.launch = { javaPath: java.path, args, cwd: server.directory };
  }
  private chooseLoader(requested: string | undefined, versions: SoftwareVersion[], kind: string): string {
    const selected = requested ? versions.find(v => v.id === requested) : versions.find(v => v.stable) ?? versions[0];
    if (!selected) throw new Error(`The requested ${kind} loader version is unavailable for this Minecraft version.`);
    return selected.id;
  }
  private async checksum(url: string, algorithm: 'sha1' | 'sha256'): Promise<Record<string, string>> {
    const raw = (await requestText(url)).trim().split(/\s+/)[0];
    if (!new RegExp(`^[a-fA-F0-9]{${algorithm === 'sha1' ? 40 : 64}}$`).test(raw)) throw new Error('Official loader checksum is missing or malformed.');
    return { [algorithm]: raw };
  }
}

export async function exists(file: string): Promise<boolean> { try { await fs.access(file); return true; } catch { return false; } }
export function defaultVelocityConfig(port: number): string {
  const backendPort = port === 25566 ? 25565 : 25566;
  return `config-version = "2.7"
bind = "127.0.0.1:${port}"
motd = "Ember local proxy"
show-max-players = 20
online-mode = true
force-key-authentication = true
player-info-forwarding-mode = "none"
forwarding-secret-file = "forwarding.secret"
[servers]
lobby = "127.0.0.1:${backendPort}"
try = ["lobby"]
[forced-hosts]
[query]
enabled = false
`;
}
export async function runInstaller(java: string, args: string[], cwd: string, progress: (text: string) => void): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(java, args, { cwd, windowsHide: true, shell: false, env: javaEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    const untrack = trackJavaHelper(child);
    let tail = ''; let lastUpdate = 0; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 15 * 60_000);
    const onData = (data: Buffer) => {
      const text = data.toString('utf8'); tail = (tail + text).slice(-8000);
      const line = text.trim().split(/\r?\n/).at(-1);
      if (line && Date.now() - lastUpdate > 300) { progress(line.slice(0, 300)); lastUpdate = Date.now(); }
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.once('error', error => { clearTimeout(timer); untrack(); reject(new Error(`Could not launch the official loader installer: ${error.message}`)); });
    child.once('close', code => { clearTimeout(timer); untrack(); if (timedOut) reject(new Error('The loader installer timed out after 15 minutes. Check the installation log and retry.')); else if (code !== 0) reject(new Error(`Official loader installer exited with code ${code}: ${tail.slice(-2500)}`)); else resolve(); });
  });
}
