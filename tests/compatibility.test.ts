import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs, createWriteStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import type {
  CatalogVersion,
  ModMetadata,
  ModRecord,
  ServerRecord,
} from "../src/shared/types";
import type { CatalogService } from "../src/main/contracts";
import {
  checkCompatibility,
  satisfiesVersion,
} from "../src/main/compatibility/check";
import { inspectJar, scanMods } from "../src/main/compatibility/metadata";
import { resolveDependencies } from "../src/main/compatibility/resolver";
import {
  ModTransactions,
  recoverTransactions,
} from "../src/main/compatibility/transactions";
import { BackupManager } from "../src/main/runtime/backups";

const server: ServerRecord = {
  id: "test",
  name: "Test",
  kind: "fabric",
  minecraftVersion: "1.21.1",
  loaderVersion: "0.16.14",
  directory: "",
  status: "stopped",
  port: 25565,
  minMemory: 256,
  maxMemory: 1024,
  javaVersion: 21,
  eulaAccepted: false,
  createdAt: "2026-12-13",
  runtimeVerified: false,
  jvmArgs: [],
};
function meta(id: string, other: Partial<ModMetadata> = {}): ModMetadata {
  return {
    id,
    name: id,
    version: "1.0.0",
    loader: "fabric",
    environment: "both",
    depends: { minecraft: "1.21.1", java: ">=21", fabricloader: ">=0.16" },
    breaks: {},
    provides: [],
    file: id + ".jar",
    ...other,
  };
}
function mod(id: string, other: Partial<ModMetadata> = {}): ModRecord {
  const metadata = meta(id, other);
  return {
    id,
    name: id,
    version: metadata.version,
    file: metadata.file,
    enabled: true,
    metadata,
  };
}
function ver(
  id: string,
  dependencies: CatalogVersion["dependencies"] = [],
  projectId = id,
): CatalogVersion {
  return {
    id,
    projectId,
    provider: "modrinth",
    name: id,
    version: "1.0.0",
    gameVersions: ["1.21.1"],
    loaders: ["fabric"],
    publishedAt: "2026-12-13",
    releaseType: "release",
    files: [],
    dependencies,
  };
}
async function jar(file: string, items: Record<string, string | Buffer>) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const zip = new yazl.ZipFile();
  for (const [name, value] of Object.entries(items))
    zip.addBuffer(Buffer.from(value), name);
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(file));
}
let root: string;
beforeEach(async () => {
  await fs.mkdir(".local/tests", { recursive: true });
  root = await fs.mkdtemp(path.resolve(".local/tests/compat-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
describe("Version constraints", () => {
  it.each([
    ["1.21.1", ">=1.20 <1.22", true],
    ["1.21.1", "~1.21-", true],
    ["1.21.1", ">=1.21-", true],
    ["1.20.4", ">=1.21-", false],
    ["21", ">=17", true],
    ["47.2.0", "[47,48)", true],
    ["48.0.0", "[47,48)", false],
    ["1.2", "(,1.0],[1.2,)", true],
    ["1.1", "(,1.0],[1.2,)", false],
    ["1.0", "[1.0]", true],
    ["1.1", "[1.0]", false],
    ["1.2", "[1.0,)", true],
    ["v0.1.2", ">=0.1.0", true],
    ["unversioned", ">=1", undefined],
    ["1.0.0", "nonsense", undefined],
  ] as const)("%s satisfies %s = %s", (v, r, expected) =>
    expect(satisfiesVersion(v, r)).toBe(expected),
  );
  it("supports OR arrays", () =>
    expect(satisfiesVersion("1.21.1", ["1.20.1", "1.21.1"])).toBe(true));
});
describe("Dependency metadata", () => {
  it("accepts matching Minecraft, Java and loader", () =>
    expect(checkCompatibility([mod("a")], server)).toEqual([]));
  it.each([
    ["minecraft", "1.20.1"],
    ["java", ">=25"],
    ["fabricloader", ">=0.20"],
  ])("blocks mismatched %s", (id, range) =>
    expect(
      checkCompatibility([mod("a", { depends: { [id]: range } })], server).some(
        (x) => x.code === "dependency-version",
      ),
    ).toBe(true),
  );
  it("reports missing transitive dependency", () =>
    expect(
      checkCompatibility(
        [
          mod("a", { depends: { b: ">=2" } }),
          mod("b", { version: "2.0.0", depends: { c: "*" } }),
        ],
        server,
      ).some((x) => x.modId === "b" && x.code === "missing-dependency"),
    ).toBe(true));
  it("rejects duplicate IDs for Forge", () =>
    expect(
      checkCompatibility(
        [mod("a",{loader:'forge',depends:{}}), mod("a", { loader:'forge',depends:{},file: "different.jar" })],
        {...server,kind:'forge'},
      ).some((x) => x.code === "duplicate"),
    ).toBe(true));
  it("rejects top-level client-only mods", () =>
    expect(
      checkCompatibility([mod("a", { environment: "client" })], server).some(
        (x) => x.code === "client-only",
      ),
    ).toBe(true));
  it("ignores nested client-only Fabric API modules", () =>
    expect(
      checkCompatibility(
        [
          mod("fabric-api", {
            nested: [
              meta("fabric-renderer", {
                environment: "client",
                depends: { clientonly: "*" },
              }),
            ],
          }),
        ],
        server,
      ),
    ).toEqual([]));
  it("resolves nested server library IDs and aliases", () =>
    expect(
      checkCompatibility(
        [
          mod("a", { depends: { library: ">=2" } }),
          mod("bundle", {
            nested: [meta("lib", { version: "2.1.0", provides: ["library"] })],
          }),
        ],
        server,
      ),
    ).toEqual([]));
  it("blocks explicit incompatible dependencies", () =>
    expect(
      checkCompatibility(
        [mod("a", { breaks: { b: ">=1" } }), mod("b")],
        server,
      ).some((x) => x.code === "incompatible"),
    ).toBe(true));
  it("blocks loader mixing", () =>
    expect(
      checkCompatibility([mod("a", { loader: "forge" })], server).some(
        (x) => x.code === "loader",
      ),
    ).toBe(true));
  it("does not treat NeoForge FML as NeoForge version", () => {
    const result = checkCompatibility(
      [
        mod("a", {
          loader: "neoforge",
          depends: { neoforge: ">=21" },
          languageLoader: { id: "javafml", range: "[4,5)" },
        }),
      ],
      { ...server, kind: "neoforge", loaderVersion: "21.1.222" },
    );
    expect(result.filter((x) => x.severity === "error")).toEqual([]);
    expect(result.some((x) => x.code === "language-loader-unknown")).toBe(true);
  });
  it("checks Forge FML major", () =>
    expect(
      checkCompatibility(
        [
          mod("a", {
            loader: "forge",
            depends: {},
            languageLoader: { id: "javafml", range: "[48,49)" },
          }),
        ],
        { ...server, kind: "forge", loaderVersion: "47.4.29" },
      ).some((x) => x.code === "language-loader"),
    ).toBe(true));
  it("inspects actual ZIP Fabric metadata", async () => {
    const file = path.join(root, "test.jar");
    await jar(file, {
      "fabric.mod.json": JSON.stringify({
        schemaVersion: 1,
        id: "testmod",
        name: "Test Mod",
        version: "2.0.0",
        environment: "server",
        depends: { minecraft: "1.21.1" },
      }),
    });
    const [result] = await inspectJar(file);
    expect(result.id).toBe("testmod");
    expect(result.environment).toBe("server");
    expect(result.depends.minecraft).toBe("1.21.1");
  });
  it("inspects Forge TOML + manifest version", async () => {
    const file = path.join(root, "test.jar");
    await jar(file, {
      "META-INF/mods.toml":
        'modLoader="javafml"\nloaderVersion="[47,)"\n[[mods]]\nmodId="testforge"\nversion="${file.jarVersion}"\n[[dependencies.testforge]]\nmodId="minecraft"\nmandatory=true\nversionRange="[1.20.1,1.21)"\nside="BOTH"\n',
      "META-INF/MANIFEST.MF":
        "Manifest-Version: 1.0\nImplementation-Version: 2.3.4\n",
    });
    const [result] = await inspectJar(file);
    expect(result.id).toBe("testforge");
    expect(result.version).toBe("2.3.4");
    expect(result.depends.minecraft).toBe("[1.20.1,1.21)");
  });
  it("inspects nested Fabric libraries", async () => {
    const child = path.join(root, "child.jar");
    await jar(child, {
      "fabric.mod.json": JSON.stringify({
        id: "child",
        version: "1",
        environment: "*",
      }),
    });
    const parent = path.join(root, "parent.jar");
    await jar(parent, {
      "fabric.mod.json": JSON.stringify({
        id: "parent",
        version: "1",
        jars: [{ file: "nested/child.jar" }],
      }),
      "nested/child.jar": await fs.readFile(child),
    });
    expect((await inspectJar(parent))[0].nested?.[0].id).toBe("child");
  });
});
describe("Provider graph resolution", () => {
  const catalog = (versions: CatalogVersion[]) =>
    ({
      version: vi.fn(async (_p, _id, id) => {
        const v = versions.find((v) => v.id === id);
        if (!v) throw Error("Missing version");
        return v;
      }),
      versions: vi.fn(async (_p, id) =>
        versions.filter((v) => v.projectId === id),
      ),
      project: vi.fn(async (_p, id) => ({ id, serverSide: "required" })),
    }) as unknown as CatalogService;
  it("resolves transitive dependencies in order", async () => {
    const a = ver("a", [{ projectId: "b", type: "required" }]),
      b = ver("b", [{ projectId: "c", type: "required" }]),
      c = ver("c");
    expect(
      (await resolveDependencies(catalog([a, b, c]), a, server)).map(
        (v) => v.id,
      ),
    ).toEqual(["c", "b", "a"]);
  });
  it("terminates dependency cycles", async () => {
    const a = ver("a", [{ projectId: "b", type: "required" }]),
      b = ver("b", [{ projectId: "a", type: "required" }]);
    expect(await resolveDependencies(catalog([a, b]), a, server)).toHaveLength(
      2,
    );
  });
  it("rejects conflicting exact versions", async () => {
    const a = ver("a", [
      { projectId: "b", versionId: "b1", type: "required" },
      { projectId: "b", versionId: "b2", type: "required" },
    ]);
    await expect(
      resolveDependencies(
        catalog([a, ver("b1", [], "b"), ver("b2", [], "b")]),
        a,
        server,
      ),
    ).rejects.toThrow("Dependency conflict");
  });
  it("rejects incompatible graph edges", async () => {
    const a = ver("a", [
      { projectId: "b", type: "required" },
      { projectId: "b", type: "incompatible" },
    ]);
    await expect(
      resolveDependencies(catalog([a, ver("b")]), a, server),
    ).rejects.toThrow("explicitly incompatible");
  });
  it("rejects wrong Minecraft releases", async () => {
    const a = { ...ver("a"), gameVersions: ["1.20.1"] };
    await expect(resolveDependencies(catalog([a]), a, server)).rejects.toThrow(
      "does not support Minecraft",
    );
  });
  it("blocks required external dependencies with no download metadata", async () => {
    const a = ver("a", [{ type: "required" }]);
    await expect(resolveDependencies(catalog([a]), a, server)).rejects.toThrow(
      "external required dependency",
    );
  });
});
describe("Transactional mod changes", () => {
  async function setup() {
    const directory = path.join(root, "server");
    await fs.mkdir(path.join(directory, "mods"), { recursive: true });
    await jar(path.join(directory, "mods", "a.jar"), {
      "fabric.mod.json": JSON.stringify({ id: "a", version: "1.0.0" }),
    });
    await fs.writeFile(path.join(directory, "world.dat"), "world-must-survive");
    const s = { ...server, directory };
    let saved: ModRecord[] = [];
    const backup = new BackupManager({ root });
    const tx = new ModTransactions({
      catalog: {} as CatalogService,
      downloads: {} as any,
      backups: backup,
      saveMods: (_id, m) => {
        saved = m;
      },
      saveBackup: () => {},
    });
    return { s, tx, prior: await scanMods(directory), saved: () => saved };
  }
  it("preserves live mods and world when compatibility fails", async () => {
    const { s, tx, prior } = await setup();
    await expect(
      tx.mutate(s, prior, async (stage) =>
        jar(path.join(stage, "mods", "client.jar"), {
          "fabric.mod.json": JSON.stringify({
            id: "client",
            version: "1",
            environment: "client",
          }),
        }),
      ),
    ).rejects.toThrow("client-only");
    expect(await fs.readdir(path.join(s.directory, "mods"))).toEqual(["a.jar"]);
    expect(await fs.readFile(path.join(s.directory, "world.dat"), "utf8")).toBe(
      "world-must-survive",
    );
  });
  it("commits validated files with a recoverable compressed backup", async () => {
    const { s, tx, prior, saved } = await setup();
    await tx.mutate(s, prior, async (stage) =>
      jar(path.join(stage, "mods", "b.jar"), {
        "fabric.mod.json": JSON.stringify({
          id: "b",
          version: "1.0.0",
          depends: { a: ">=1" },
        }),
      }),
    );
    expect(saved().map((m) => m.id)).toEqual(["a", "b"]);
    expect(
      (await fs.readdir(path.join(root, "backups", "test"))).some((x) =>
        x.endsWith(".zip"),
      ),
    ).toBe(true);
    expect(await fs.readFile(path.join(s.directory, "world.dat"), "utf8")).toBe(
      "world-must-survive",
    );
  });
  it("prevents removing a required dependency", async () => {
    const { s, tx, prior } = await setup();
    await jar(path.join(s.directory, "mods", "b.jar"), {
      "fabric.mod.json": JSON.stringify({
        id: "b",
        version: "1.0.0",
        depends: { a: "*" },
      }),
    });
    const mods = await scanMods(s.directory);
    await expect(tx.remove(s, mods, "a.jar")).rejects.toThrow("missing");
    expect(await fs.readdir(path.join(s.directory, "mods"))).toEqual([
      "a.jar",
      "b.jar",
    ]);
  });
  it("recovers a crash between directory swaps", async () => {
    const { s, prior } = await setup();
    const tx = path.join(s.directory, ".ember-transactions", "interrupted");
    await fs.mkdir(tx, { recursive: true });
    await fs.rename(path.join(s.directory, "mods"), path.join(tx, "previous"));
    await fs.mkdir(path.join(s.directory, "mods"));
    await fs.writeFile(
      path.join(s.directory, "mods", "partial.jar"),
      "incomplete",
    );
    await fs.writeFile(
      path.join(tx, "journal.json"),
      JSON.stringify({ state: "swapping", prior }),
    );
    let recovered: ModRecord[] = [];
    await recoverTransactions(s, (m) => {
      recovered = m;
    });
    expect(recovered[0].id).toBe("a");
    expect(await fs.readdir(path.join(s.directory, "mods"))).toEqual(["a.jar"]);
  });
});
