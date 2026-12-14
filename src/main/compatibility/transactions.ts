import {
  mkdir,
  cp,
  rename,
  rm,
  readFile,
  writeFile,
  readdir,
  access,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import type {
  BackupService,
  CatalogService,
  DownloadService,
} from "../contracts";
import type { ModRecord, ServerRecord } from "../../shared/types";
import { safePath } from "../files/safety";
import { scanMods } from "./metadata";
import { checkInstalledCompatibility } from "./loader-libraries";
import { resolveDependencies } from "./resolver";

interface TransactionOptions {
  catalog: CatalogService;
  downloads: DownloadService;
  backups: BackupService;
  saveMods(id: string, mods: ModRecord[], server?: ServerRecord): void;
  prepareServer?(server: ServerRecord, mods: ModRecord[]): Promise<ServerRecord>;
  saveBackup(backup: Awaited<ReturnType<BackupService["create"]>>): void;
  validateStage?(server: ServerRecord, stage: string): Promise<void>;
}
interface Journal {
  state: "prepared" | "swapping" | "committed";
  prior: ModRecord[];
  hadLive?: boolean;
  priorRuntime?: Pick<ServerRecord, 'javaVersion' | 'launch'>;
}
export function contentFolder(server: Pick<ServerRecord, "kind">) {
  return ["paper", "purpur", "folia", "velocity"].includes(server.kind)
    ? "plugins"
    : "mods";
}
const exists = async (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );
export class ModTransactions {
  constructor(private options: TransactionOptions) {}
  async mutate(
    server: ServerRecord,
    prior: ModRecord[],
    change: (stage: string, records: ModRecord[]) => Promise<void>,
  ) {
    const tx = await safePath(
      server.directory,
      `.ember-transactions/${randomUUID()}`,
    );
    const stage = path.join(tx, "stage");
    const folder = contentFolder(server);
    const live = path.join(server.directory, folder);
    const old = path.join(tx, "previous");
    const hadLive = await exists(live);
    const records = structuredClone(prior);
    let moved = false;
    let installedNew = false;
    let committed = false;
    const journal = (state: Journal["state"]) =>
      writeFile(
        path.join(tx, "journal.json"),
        JSON.stringify({ state, prior, hadLive, priorRuntime: {javaVersion:server.javaVersion,launch:server.launch} } satisfies Journal),
      );
    try {
      await mkdir(path.join(stage, folder), { recursive: true });
      if (hadLive)
        await cp(live, path.join(stage, folder), {
          recursive: true,
          errorOnExist: false,
          force: true,
          filter: async (p) => {
            await safePath(
              server.directory,
              path.relative(server.directory, p).split(path.sep).join("/"),
            );
            return true;
          },
        });
      await change(stage, records);
      const next = await scanMods(stage, records, server.kind, server.minecraftVersion);
      for(const file of new Set(next.filter(mod=>mod.enabled&&mod.metadata?.legacyForge&&mod.metadata.environment==='client'&&!prior.some(old=>old.file===mod.file&&old.enabled&&old.metadata?.legacyForge&&old.metadata.environment==='client')).map(mod=>mod.file))){
        if(next.filter(mod=>mod.enabled&&mod.file===file).every(mod=>mod.metadata?.environment==='client'))throw new Error(`Change blocked: ${file} contains only client-side mods and cannot add server functionality.`);
      }
      const candidate = await this.options.prepareServer?.(server, next) ?? server;
      const errors = (await checkInstalledCompatibility(next, candidate)).filter(
        (x) => x.severity === "error",
      );
      if (errors.length)
        throw new Error(
          `Change blocked: ${errors.map((e) => e.message).join("\n")}`,
        );
      const backup = await this.options.backups.create(
        server,
        "Before mod changes",
        "pre-modification",
      );
      this.options.saveBackup(backup);
      await this.options.validateStage?.(candidate, stage);
      await journal("prepared");
      await journal("swapping");
      if (await exists(live)) {
        await rename(live, old);
        moved = true;
      }
      await rename(path.join(stage, folder), live);
      installedNew = true;
      await writeFile(
        path.join(server.directory, ".ember-mods.json"),
        JSON.stringify(next, null, 2),
      );
      this.options.saveMods(server.id, next, candidate);
      await journal("committed");
      committed = true;
      return next;
    } catch (error) {
      if (moved && (await exists(old))) {
        if (await exists(live))
          await rm(live, { recursive: true, force: true });
        await rename(old, live);
        await writeFile(
          path.join(server.directory, ".ember-mods.json"),
          JSON.stringify(prior, null, 2),
        );
        this.options.saveMods(server.id, prior, server);
      } else if (installedNew && !hadLive) {
        await rm(live, { recursive: true, force: true });
        await writeFile(
          path.join(server.directory, ".ember-mods.json"),
          JSON.stringify(prior),
        );
        this.options.saveMods(server.id, prior, server);
      }
      throw error;
    } finally {
      if (committed || !moved) await rm(tx, { recursive: true, force: true });
    }
  }
  async add(
    server: ServerRecord,
    prior: ModRecord[],
    provider: "modrinth" | "curseforge",
    projectId: string,
    versionId: string,
  ) {
    const initial = await this.options.catalog.version(
      provider,
      projectId,
      versionId,
    );
    const existing = [];
    for (const record of prior.filter(
      (r) =>
        r.enabled &&
        r.provider &&
        r.projectId &&
        r.versionId &&
        !(r.provider === provider && r.projectId === projectId),
    ))
      existing.push(
        await this.options.catalog.version(
          record.provider!,
          record.projectId!,
          record.versionId!,
        ),
      );
    const plan = await resolveDependencies(
      this.options.catalog,
      initial,
      server,
      existing,
    );
    return this.mutate(server, prior, async (stage, records) => {
      for (const version of plan) {
        const file = version.files.find((f) => f.primary) || version.files[0];
        if (!file?.url)
          throw new Error(
            `${version.name}: third-party downloads are restricted or unavailable. Download the file from the official project page and use Import JAR.`,
          );
        if (
          !/\.jar$/i.test(file.name) ||
          file.name !== path.basename(file.name)
        )
          throw new Error("Provider returned an invalid mod filename.");
        const old = records.filter(
          (r) => r.provider === provider && r.projectId === version.projectId,
        );
        for (const previous of old) {
          await rm(
            await safePath(
              path.join(stage, contentFolder(server)),
              previous.file,
            ),
            {
              force: true,
            },
          );
          records.splice(records.indexOf(previous), 1);
        }
        const target = await safePath(
          path.join(stage, contentFolder(server)),
          file.name,
        );
        if (await exists(target))
          throw new Error(
            `File collision: ${file.name}. Remove its existing copy first.`,
          );
        await this.options.downloads.download({
          url: file.url,
          destination: target,
          name: file.name,
          hashes: file.hashes,
          size: file.size,
        });
        records.push({
          id: version.projectId,
          name: version.name,
          version: version.version,
          file: file.name,
          enabled: true,
          provider,
          projectId: version.projectId,
          versionId: version.id,
          downloadUrl: file.url,
          hashes: file.hashes,
        });
      }
    });
  }
  async local(server: ServerRecord, prior: ModRecord[], source: string) {
    return this.mutate(server, prior, async (stage) => {
      if (!/\.jar$/i.test(source)) throw new Error("Select a JAR file.");
      const target = await safePath(
        path.join(stage, contentFolder(server)),
        path.basename(source),
      );
      if (await exists(target))
        throw new Error("A mod with this filename already exists.");
      await cp(source, target, { errorOnExist: true, force: false });
    });
  }
  async toggle(
    server: ServerRecord,
    prior: ModRecord[],
    file: string,
    enabled: boolean,
  ) {
    return this.mutate(server, prior, async (stage, records) => {
      const record = records.find((r) => r.file === file);
      if (!record) throw new Error("Mod not found.");
      const dest = enabled
        ? file.replace(/\.disabled$/, "")
        : file.replace(/\.disabled$/, "") + ".disabled";
      if (dest === file) return;
      const source = await safePath(
        path.join(stage, contentFolder(server)),
        file,
      );
      const target = await safePath(
        path.join(stage, contentFolder(server)),
        dest,
      );
      if (await exists(target))
        throw new Error("Destination mod already exists.");
      await rename(source, target);
      for (const r of records.filter((r) => r.file === file)) {
        r.file = dest;
        r.enabled = enabled;
      }
    });
  }
  async remove(server: ServerRecord, prior: ModRecord[], file: string) {
    return this.mutate(server, prior, async (stage, records) => {
      if (!records.some((r) => r.file === file))
        throw new Error("Mod not found.");
      await rm(await safePath(path.join(stage, contentFolder(server)), file));
      for (let i = records.length - 1; i >= 0; i--)
        if (records[i].file === file) records.splice(i, 1);
    });
  }
}
export async function recoverTransactions(
  server: ServerRecord,
  save: (mods: ModRecord[], runtime?: Pick<ServerRecord, 'javaVersion' | 'launch'>) => void,
) {
  const root = path.join(server.directory, ".ember-transactions");
  let dirs: string[];
  try {
    dirs = await readdir(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const dir of dirs) {
    const tx = await safePath(root, dir);
    let journal: Journal;
    try {
      journal = JSON.parse(
        await readFile(path.join(tx, "journal.json"), "utf8"),
      );
    } catch {
      continue;
    }
    if (
      journal.state === "swapping" &&
      (await exists(path.join(tx, "previous")))
    ) {
      const live = await safePath(server.directory, contentFolder(server));
      if (await exists(live)) await rm(live, { recursive: true, force: true });
      await rename(path.join(tx, "previous"), live);
      save(journal.prior, journal.priorRuntime);
      await writeFile(
        path.join(server.directory, ".ember-mods.json"),
        JSON.stringify(journal.prior),
      );
    } else if (journal.state === "swapping" && journal.hadLive === false) {
      const live = await safePath(server.directory, contentFolder(server));
      await rm(live, { recursive: true, force: true });
      save(journal.prior, journal.priorRuntime);
      await writeFile(
        path.join(server.directory, ".ember-mods.json"),
        JSON.stringify(journal.prior),
      );
    }
    await rm(tx, { recursive: true, force: true });
  }
}
export async function fileHashes(file: string) {
  const data = await readFile(file);
  return {
    sha1: createHash("sha1").update(data).digest("hex"),
    sha512: createHash("sha512").update(data).digest("hex"),
  };
}
