/** Explicit live validation after real baseline startup. Requires the coordinator's isolated-test EULA consent. */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AppService, type DesktopActions } from "../src/main/service";
import { Store } from "../src/main/store";
import { readProperties, writeProperties } from "../src/main/properties";
import { portAvailable, queryStatus } from "../src/main/runtime/status";
import { startupIndicator } from "../src/main/runtime/process";
import { verifyFile } from "../src/main/runtime/downloads";
import { scanMods } from "../src/main/compatibility/metadata";
import { extractZip, safePath } from "../src/main/files/safety";
import {
  cloneRuntimeInstallation,
  readRuntimeConsent,
} from "./live-server-runtimes";
import type { AppEvent, ModRecord, ServerRecord } from "../src/shared/types";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = async (file: string) =>
  createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");
async function tree(directory: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(relative = "") {
    for (const entry of await fs.readdir(path.join(directory, relative), {
      withFileTypes: true,
    })) {
      assert.equal(entry.isSymbolicLink(), false);
      const part = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(part);
      else if (entry.isFile())
        out[part.split(path.sep).join("/")] = await digest(
          path.join(directory, part),
        );
    }
  }
  await walk();
  return out;
}
async function seedCache(root: string, sourceProfile: string) {
  const source = await safePath(sourceProfile, "cache/downloads"),
    destination = path.join(root, "cache/downloads");
  let entries: string[];
  try { entries = await fs.readdir(source); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  await fs.mkdir(destination, { recursive: true });
  for (const name of entries) {
    if (!/^[a-f0-9]{64}(?:\.json)?$/.test(name)) continue;
    const from = path.join(source, name),
      to = path.join(destination, name);
    if (name.endsWith(".json")) await fs.copyFile(from, to);
    else await fs.link(from, to).catch(() => fs.copyFile(from, to));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--source-root" || !args[1] || args[1].startsWith("--")) {
    console.error("Usage: node --import tsx tests/live-verified-mods.ts --source-root <isolated-Fabric-server-directory>");
    process.exitCode = 2;
    return;
  }
  const consentFile = path.resolve(".local/consent/minecraft-eula.json");
  const consent = await readRuntimeConsent(consentFile);
  const localRoot = path.resolve(".local");
  const sourceRoot = await safePath(localRoot, path.relative(localRoot, path.resolve(args[1])).split(path.sep).join('/'));
  assert.equal(path.basename(path.dirname(sourceRoot)), "servers", "Choose a server from an isolated test profile's servers directory.");
  const sourceProfile = path.dirname(path.dirname(sourceRoot));
  const source = JSON.parse(
    await fs.readFile(path.join(sourceRoot, ".ember-live-server.json"), "utf8"),
  ) as ServerRecord;
  assert.equal(path.resolve(source.directory), sourceRoot);
  assert.equal(source.kind, "fabric", "This transaction harness requires a Fabric source.");
  const sourceMods = JSON.parse(
    await fs.readFile(path.join(sourceRoot, ".ember-mods.json"), "utf8"),
  ) as ModRecord[];
  const selections = ["waystones", "lithium"].map((id) => {
    const mod = sourceMods.find((mod) => mod.id === id);
    assert.ok(mod?.provider && mod.projectId && mod.versionId);
    return mod;
  });
  const sourceFingerprint = async () => ({
    eula: await digest(path.join(sourceRoot, "eula.txt")),
    properties: await digest(path.join(sourceRoot, "server.properties")),
    manifest: await digest(path.join(sourceRoot, ".ember-mods.json")),
    mods: await tree(path.join(sourceRoot, "mods")),
    world: await tree(path.join(sourceRoot, "world")),
  });
  const original = await sourceFingerprint();
  const runId = `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}`;
  const root = path.resolve(".local/verified-mods-live", runId);
  await fs.mkdir(root, { recursive: true });
  await seedCache(root, sourceProfile);
  const id = randomUUID(),
    directory = await safePath(root, `servers/${id}`);
  await fs.mkdir(path.dirname(directory), { recursive: true });
  await cloneRuntimeInstallation(source, directory);
  // Start from the source's already-tested libraries; the two selected additions are absent only in this fresh clone.
  for (const mod of selections)
    await fs.unlink(await safePath(directory, `mods/${mod.file}`));
  const baseline = await scanMods(
    directory,
    sourceMods.filter(
      (mod) => !selections.some((selected) => selected.file === mod.file),
    ),
    source.kind,
  );
  let port = 28300;
  while (!(await portAvailable(port))) {
    assert.ok(++port < 29000);
  }
  const worldName = `ember-transaction-${id.slice(0, 8)}`;
  const server: ServerRecord = {
    ...source,
    id,
    name: "Verified mod transaction audit",
    directory,
    port,
    minMemory: 512,
    maxMemory: 2048,
    eulaAccepted: false,
    runtimeVerified: false,
    status: "awaiting-eula",
    createdAt: new Date().toISOString(),
    error: undefined,
    launch: { ...source.launch!, cwd: directory },
    jvmArgs: [],
  };
  await writeProperties(directory, {
    "server-ip": "127.0.0.1",
    "server-port": String(port),
    "level-name": worldName,
    "online-mode": "true",
    "enable-status": "true",
    "enable-query": "false",
    "enable-rcon": "false",
    "view-distance": "2",
    "simulation-distance": "2",
    "spawn-chunk-radius": "0",
    "generate-structures": "false",
    "level-seed": "918271",
    "pause-when-empty-seconds": "0",
  });
  await fs.writeFile(
    path.join(directory, ".ember-mods.json"),
    JSON.stringify(baseline, null, 2),
  );
  const command =
    "$encrypted=(Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $s=ConvertTo-SecureString $encrypted; $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }";
  const credential = await promisify(execFile)(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      windowsHide: true,
      timeout: 15000,
      env: {
        ...process.env,
        EMBER_KEY_FILE: path.resolve(".local/credentials/curseforge.dpapi"),
      },
    },
  );
  let key = credential.stdout.trim();
  credential.stdout = "";
  let store = await Store.open(root);
  store.put("settings", "app", {
    storagePath: root,
    backupIntervalHours: 0,
    googleDriveBackupEnabled: false,
  });
  store.put("server", id, server);
  store.put("mods", id, baseline);
  const logs: { time: string; text: string }[] = [];
  const inspections: Promise<Record<string, unknown>>[] = [];
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const guard = () => {
    if (interrupted) throw new Error("Live mod transaction test interrupted");
  };
  const inspectValidation = async (ready: boolean) => {
    const directories = (
      await fs.readdir(path.join(root, "validation"))
    ).filter((name) => name.startsWith("validation-"));
    assert.equal(directories.length, 1);
    const clone = await safePath(root, `validation/${directories[0]}`);
    const properties = await readProperties(clone);
    assert.equal(properties["server-ip"], "127.0.0.1");
    assert.equal(properties["level-name"], "ember-validation-world");
    assert.notEqual(Number(properties["server-port"]), port);
    assert.equal(
      await fs.access(path.join(clone, worldName)).then(
        () => true,
        () => false,
      ),
      false,
      "Original world directory must never enter validation copy",
    );
    assert.equal(
      await fs.access(path.join(clone, "playerdata")).then(
        () => true,
        () => false,
      ),
      false,
    );
    if (ready)
      assert.ok(
        (await fs.stat(path.join(clone, "ember-validation-world", "level.dat")))
          .size > 32,
      );
    return {
      clone,
      port: Number(properties["server-port"]),
      ready,
      disposableWorld: properties["level-name"],
      originalWorldExcluded: true,
    };
  };
  const emit = (event: AppEvent) => {
    if (event.type !== "log" || event.data.serverId !== id) return;
    logs.push({ time: event.data.time, text: event.data.text });
    const queueInspection = (ready: boolean) => {
      const pending = inspectValidation(ready);
      void pending.catch(() => {});
      inspections.push(pending);
    };
    if (event.data.text.startsWith(`[Validation] Starting ${server.kind} `))
      queueInspection(false);
    if (event.data.text.includes("[Validation] Runtime verified:"))
      queueInspection(true);
    if (
      startupIndicator(event.data.text, "fabric") ||
      /Runtime verified|Server process exited|\[Validation\] Starting/.test(
        event.data.text,
      )
    )
      console.log(event.data.text);
  };
  const desktop: DesktopActions = {
    pickFile: async () => null,
    openExternal: async () => {},
    openFolder: async () => {},
    exportFile: async (source) => source,
    getKey: () => key,
    setKey: (value) => {
      key = value;
    },
  };
  let app = new AppService(root, store, emit, desktop);
  let closed = false;
  await app.initialize();
  const report: Record<string, any> = {
    runId,
    root,
    consent,
    sourceId: source.id,
    sourceDirectory: sourceRoot,
    serverId: id,
    directory,
    kind: server.kind,
    minecraftVersion: server.minecraftVersion,
    loaderVersion: server.loaderVersion,
    port,
    worldName,
    javaPath: server.launch!.javaPath,
    transactions: [],
    readiness: [],
    passed: false,
  };
  const persist = async () => {
    await fs.writeFile(
      path.join(root, "results.json"),
      JSON.stringify(report, null, 2),
    );
    await fs.writeFile(
      path.join(root, "transcript.json"),
      JSON.stringify(logs, null, 2),
    );
  };
  async function ready(label: string) {
    guard();
    await readRuntimeConsent(consentFile);
    const cursor = logs.length;
    await app.invoke("server.action", { id, action: "start" });
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      guard();
      const current = store.server(id);
      if (current.runtimeVerified && current.status === "running") {
        const status = await queryStatus(port);
        const marker = logs
          .slice(cursor)
          .find((log) => startupIndicator(log.text, "fabric"));
        assert.ok(marker);
        assert.ok(status.version && status.players);
        report.readiness.push({ label, marker, status });
        return;
      }
      if (["failed", "crashed", "stopped"].includes(current.status))
        throw new Error(current.error || "Server exited before readiness");
      await pause(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
  }
  async function consoleCommand(command: string, pattern: RegExp) {
    const cursor = logs.length;
    await app.invoke("server.command", { id, command });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      guard();
      const found = logs
        .slice(cursor)
        .find((line) => !line.text.startsWith("> ") && pattern.test(line.text));
      if (found) return found;
      await pause(100);
    }
    throw new Error(`No console acknowledgement for ${command}`);
  }
  async function stop() {
    const cursor = logs.length;
    await app.invoke("server.action", { id, action: "stop" });
    assert.equal(store.server(id).status, "stopped");
    assert.equal(app.runtime.isRunning(id), false);
    assert.equal(await portAvailable(port), true);
    assert.ok(
      logs
        .slice(cursor)
        .some((line) =>
          line.text.includes("Server process exited with code 0."),
        ),
    );
  }
  const worldFingerprint = async () => ({
    world: await tree(path.join(directory, worldName)),
    properties: await digest(path.join(directory, "server.properties")),
    eula: await digest(path.join(directory, "eula.txt")),
    config: await fs.access(path.join(directory, "config")).then(
      () => tree(path.join(directory, "config")),
      () => ({}),
    ),
    launcher: await digest(path.join(directory, "fabric-server-launch.jar")),
  });
  async function verifyArtifacts() {
    for (const mod of store.mods(id)) {
      assert.ok(
        mod.downloadUrl &&
          mod.hashes &&
          mod.provider &&
          mod.projectId &&
          mod.versionId,
        `Missing provenance ${mod.file}`,
      );
      const version = await app.catalog.version(
        mod.provider,
        mod.projectId,
        mod.versionId,
      );
      const artifact = version.files.find(
        (file) => file.name === mod.file.replace(/\.disabled$/, ""),
      );
      assert.ok(artifact?.url);
      assert.equal(mod.downloadUrl, artifact.url);
      await verifyFile(
        path.join(directory, "mods", mod.file),
        artifact.hashes,
        artifact.size,
      );
    }
    return store
      .mods(id)
      .map(({ id, provider, projectId, versionId, file, hashes, enabled }) => ({
        id,
        provider,
        projectId,
        versionId,
        file,
        hashes,
        enabled,
      }));
  }
  async function mutate(label: string, action: () => Promise<unknown>) {
    guard();
    assert.equal(store.server(id).runtimeVerified, true);
    assert.equal(store.server(id).eulaAccepted, true);
    await readRuntimeConsent(consentFile);
    const before = await worldFingerprint(),
      oldMods = await tree(path.join(directory, "mods"));
    const cursor = logs.length,
      inspectionCursor = inspections.length;
    const sentinel = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      sentinel.once("error", reject);
      sentinel.listen(port, "127.0.0.1", resolve);
    });
    const began = Date.now();
    let observed: Record<string, unknown>[] = [];
    try {
      await action();
      observed = await Promise.all(inspections.slice(inspectionCursor));
      assert.deepEqual(await worldFingerprint(), before);
      assert.equal(
        await portAvailable(port),
        false,
        "Original port reservation must survive validation",
      );
    } finally {
      await new Promise<void>((resolve) => sentinel.close(() => resolve()));
    }
    const phaseLogs = logs.slice(cursor);
    assert.ok(
      phaseLogs.some((line) =>
        line.text.includes("[Validation] Runtime verified:"),
      ),
    );
    assert.ok(
      phaseLogs.some((line) =>
        line.text.includes("[Validation] Server process exited with code 0."),
      ),
    );
    assert.equal(observed.length, 2);
    assert.equal(
      store.server(id).runtimeVerified,
      false,
      "Commit must reset readiness for the real instance",
    );
    assert.equal(store.server(id).status, "stopped");
    for (const observation of observed) {
      assert.equal(
        await fs.access(String(observation.clone)).then(
          () => true,
          () => false,
        ),
        false,
      );
      assert.equal(await portAvailable(Number(observation.port)), true);
    }
    assert.equal(
      (await fs.readdir(path.join(directory, ".ember-transactions"))).length,
      0,
    );
    const backup = store.backups(id)[0];
    assert.ok(backup && backup.reason === "pre-modification");
    const expanded = path.join(root, "backup-evidence", backup.id);
    await extractZip(backup.path, expanded);
    const archivedWorld = Object.fromEntries(
      Object.entries(before.world).filter(
        ([name]) => path.basename(name) !== "session.lock",
      ),
    );
    assert.deepEqual(await tree(path.join(expanded, worldName)), archivedWorld);
    assert.deepEqual(await tree(path.join(expanded, "mods")), oldMods);
    const result = {
      label,
      durationMs: Date.now() - began,
      validation: observed,
      validationReady: true,
      validationCleanExit: true,
      originalWorldAndConfigurationUnchanged: true,
      originalPortProtected: true,
      validationPortReleased: true,
      backupId: backup.id,
      backupVerified: true,
      runtimeVerifiedReset: true,
      artifacts: await verifyArtifacts(),
      logs: phaseLogs,
    };
    report.transactions.push(result);
    await persist();
    console.log(
      JSON.stringify({ label, passed: true, durationMs: result.durationMs }),
    );
    await ready(`after ${label}`);
    await consoleCommand(
      "scoreboard players list TransactionProbe",
      /emberaudit.*2718|2718.*emberaudit/,
    );
    await stop();
    await persist();
  }
  try {
    await readRuntimeConsent(consentFile);
    await app.invoke("server.action", { id, action: "accept-eula" });
    await ready("baseline");
    await consoleCommand(
      "scoreboard objectives add emberaudit dummy",
      /Added new objective.*emberaudit|Created new objective.*emberaudit/i,
    );
    await consoleCommand(
      "scoreboard players set TransactionProbe emberaudit 2718",
      /2718.*TransactionProbe|TransactionProbe.*2718/,
    );
    await consoleCommand(
      "save-all flush",
      /Saved (?:the )?(?:game|world|all)|save complete/i,
    );
    await stop();
    await fs.writeFile(
      path.join(directory, worldName, "ember-transaction-canary.txt"),
      "Original isolated world must not change during staged compatibility validation.",
    );
    await persist();
    for (const selection of selections)
      await mutate(`${selection.provider} add ${selection.id}`, () =>
        app.invoke("mod.add", {
          serverId: id,
          provider: selection.provider!,
          projectId: selection.projectId!,
          versionId: selection.versionId!,
        }),
      );
    let lithium = store.mods(id).find((mod) => mod.id === "lithium")!;
    await mutate("disable Modrinth Lithium", () =>
      app.invoke("mod.toggle", {
        serverId: id,
        file: lithium.file,
        enabled: false,
      }),
    );
    lithium = store.mods(id).find((mod) => mod.id === "lithium")!;
    assert.equal(lithium.enabled, false);
    assert.ok(lithium.file.endsWith(".disabled"));
    await mutate("remove disabled Modrinth Lithium", () =>
      app.invoke("mod.remove", { serverId: id, file: lithium.file }),
    );
    assert.equal(
      store.mods(id).some((mod) => mod.id === "lithium"),
      false,
    );
    assert.deepEqual(await sourceFingerprint(), original);
    report.originalSourceUnchanged = true;
    report.finalArtifacts = await verifyArtifacts();
    const beforeReopen = store.server(id);
    await app.shutdown();
    closed = true;
    store = await Store.open(root);
    app = new AppService(root, store, emit, desktop);
    closed = false;
    await app.initialize();
    assert.equal(store.server(id).runtimeVerified, true);
    assert.equal(store.server(id).status, "stopped");
    assert.equal(store.server(id).eulaAccepted, true);
    assert.deepEqual(store.server(id).launch, beforeReopen.launch);
    assert.equal(store.backups(id).length, 4);
    report.reopenVerified = true;
    await fs.writeFile(
      path.join(directory, ".ember-live-server.json"),
      JSON.stringify(store.server(id), null, 2),
    );
    report.passed = true;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.errorStack = error instanceof Error ? error.stack : undefined;
    report.failureLogs = logs.slice(-100);
    console.error(report.error);
  } finally {
    if (!closed) {
      if (app.runtime.isRunning(id)) {
        try {
          await stop();
        } catch {
          await app.runtime.stop(id, true);
          report.forcedFailureCleanup = true;
        }
      }
      await app.shutdown();
    }
    key = "";
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    assert.deepEqual(await sourceFingerprint(), original);
    report.originalSourceUnchanged = true;
    report.completedAt = new Date().toISOString();
    await persist();
  }
  console.log(
    JSON.stringify({
      root,
      passed: report.passed,
      transactions: report.transactions.length,
      error: report.error,
    }),
  );
  if (!report.passed) process.exitCode = 1;
}
void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
