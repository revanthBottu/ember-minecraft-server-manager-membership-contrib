import type { CatalogService } from "../contracts";
import type {
  CatalogVersion,
  Provider,
  ServerRecord,
} from "../../shared/types";

export function matchesLoader(loaders: string[], kind: ServerRecord["kind"]) {
  const supported: Record<string, string[]> = {
    paper: ["paper", "spigot", "bukkit"],
    purpur: ["purpur", "paper", "spigot", "bukkit"],
    folia: ["folia"],
    quilt: ["quilt", "fabric"],
  };
  return (supported[kind] || [kind]).some((loader) => loaders.includes(loader));
}
export function assertVersionCompatible(
  version: CatalogVersion,
  server: Pick<ServerRecord, "kind" | "minecraftVersion">,
) {
  if (server.kind!=='velocity'&&!version.gameVersions.includes(server.minecraftVersion))
    throw new Error(
      `${version.name} does not support Minecraft ${server.minecraftVersion}.`,
    );
  const supported = matchesLoader(version.loaders, server.kind);
  if (!supported)
    throw new Error(`${version.name} does not support ${server.kind}.`);
}
export async function resolveDependencies(
  catalog: CatalogService,
  initial: CatalogVersion,
  server: ServerRecord,
  existing: CatalogVersion[] = [],
): Promise<CatalogVersion[]> {
  const selected = new Map<string, CatalogVersion>();
  const output: CatalogVersion[] = [];
  const visiting = new Set<string>();
  const key = (v: CatalogVersion) => `${v.provider}:${v.projectId}`;
  for (const v of existing) selected.set(key(v), v);
  async function visit(version: CatalogVersion) {
    assertVersionCompatible(version, server);
    const k = key(version);
    const prior = selected.get(k);
    if (prior && prior.id !== version.id)
      throw new Error(
        `Dependency conflict: ${version.projectId} requires both ${prior.version} and ${version.version}. Choose compatible mod releases.`,
      );
    if (visiting.has(k) || output.some((x) => key(x) === k)) return;
    if (selected.size >= 256)
      throw new Error("Dependency graph exceeds 256 projects.");
    selected.set(k, version);
    visiting.add(k);
    const project = await catalog.project(version.provider, version.projectId);
    if (project.serverSide === "unsupported")
      throw new Error(
        `${project.title} is client-only and cannot be installed on this server.`,
      );
    for (const dep of version.dependencies.filter(
      (d) => d.type === "required",
    )) {
      if (!dep.projectId && !dep.versionId)
        throw new Error(
          `${version.name} has an external required dependency. Open the project page for installation instructions.`,
        );
      let child: CatalogVersion;
      if (dep.versionId)
        child = await catalog.version(
          version.provider,
          dep.projectId || "",
          dep.versionId,
        );
      else {
        const cached = selected.get(`${version.provider}:${dep.projectId}`);
        if (cached) {
          child = cached;
        } else {
          const versions = await catalog.versions(
            version.provider,
            dep.projectId!,
            server.kind==='velocity'?undefined:server.minecraftVersion,
            ["paper", "purpur"].includes(server.kind) ? undefined : server.kind,
          );
          const compatible = versions.filter(
            (v) =>
              (server.kind==='velocity'||v.gameVersions.includes(server.minecraftVersion)) &&
              matchesLoader(v.loaders, server.kind),
          );
          child =
            compatible.find((v) => v.releaseType === "release") ||
            compatible[0];
          if (!child)
            throw new Error(
              `No compatible version of dependency ${dep.projectId} for Minecraft ${server.minecraftVersion} / ${server.kind}.`,
            );
        }
      }
      await visit(child);
    }
    visiting.delete(k);
    output.push(version);
  }
  await visit(initial);
  for (const version of selected.values())
    for (const dep of version.dependencies.filter(
      (d) => d.type === "incompatible",
    )) {
      const conflict = Array.from(selected.values()).find(
        (v) =>
          v.provider === version.provider &&
          ((dep.projectId && v.projectId === dep.projectId) ||
            (!dep.projectId && v.id === dep.versionId)) &&
          (!dep.versionId || v.id === dep.versionId),
      );
      if (conflict)
        throw new Error(
          `${version.name} is explicitly incompatible with ${conflict.name}.`,
        );
    }
  return output;
}
