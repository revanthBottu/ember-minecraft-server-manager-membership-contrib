import semver from "semver";
import { selectFabricCandidates, type FabricSelection } from './fabric-selection';
import { satisfiesMavenVersion } from './maven-version';
import type {
  CompatibilityIssue,
  ModMetadata,
  ModRecord,
  ServerRecord,
} from "../../shared/types";

function normalized(version: string): string | null {
  return (
    semver.valid(version, { loose: true }) ||
    (/^\d+(\.\d+){0,2}$/.test(version)
      ? [
          ...version.split("."),
          ...Array(3 - version.split(".").length).fill("0"),
        ].join(".")
      : null)
  );
}
export function satisfiesVersion(
  version: string,
  range: string | string[],
): boolean | undefined {
  if (Array.isArray(range)) {
    const results = range.map((r) => satisfiesVersion(version, r));
    return results.includes(true)
      ? true
      : results.includes(undefined)
        ? undefined
        : false;
  }
  range = range.trim();
  if (!range || range === "*") return true;
  if (/^[\[(]/.test(range)) return satisfiesMavenVersion(version, range);
  range = range.replace(
    /(\d+(?:\.\d+){0,2})-(?=\s|$)/g,
    (_all, v: string) => `${normalized(v) || v}-0`,
  );
  if (range === version) return true;
  const v = normalized(version);
  if (!v) return undefined;
  const parsed = semver.validRange(range, { loose: true });
  return parsed
    ? semver.satisfies(v, parsed, { includePrerelease: true, loose: true })
    : undefined;
}
function satisfiesDependency(mod: ModMetadata, version: string, range: string | string[]): boolean | undefined {
  if (mod.loader !== 'forge' && mod.loader !== 'neoforge') return satisfiesVersion(version, range);
  const outcomes = (Array.isArray(range) ? range : [range]).map(value => {
    const spec = value.trim(); return !spec || spec === '*' ? true : satisfiesMavenVersion(version, spec);
  });
  return outcomes.includes(true) ? true : outcomes.includes(undefined) ? undefined : false;
}
export function checkCompatibility(
  mods: ModRecord[],
  server: Pick<
    ServerRecord,
    "kind" | "minecraftVersion" | "loaderVersion" | "javaVersion" | "preserveFabricClientArtifacts"
  >,
): CompatibilityIssue[] {
  const issues: CompatibilityIssue[] = [];
  let selected = new Map<string, ModMetadata>();
  let fabric: FabricSelection | undefined;
  const nested = new Map<string, ModMetadata[]>();
  const builtin: Record<string, string> = Object.assign(Object.create(null), {
    minecraft: server.minecraftVersion,
    java: String(server.javaVersion || 21),
  });
  if (server.kind === "fabric")
    builtin.fabricloader = server.loaderVersion || "unknown";
  if (server.kind === "quilt") {
    builtin.quilt_loader = server.loaderVersion || "unknown";
    builtin.fabricloader = "unknown";
  }
  if (server.kind === "forge")
    builtin.forge = server.loaderVersion || "unknown";
  if (server.kind === "neoforge")
    builtin.neoforge = server.loaderVersion || "unknown";
  if (server.kind === 'fabric') {
    fabric = selectFabricCandidates(mods,builtin,server.preserveFabricClientArtifacts===true,satisfiesVersion);
    selected=fabric.selected;
    issues.push(...fabric.issues);
  } else {
  const addNested = (items: ModMetadata[]) => {
    for (const m of items) {
      if (m.environment === "client") continue;
      nested.set(m.id, [...(nested.get(m.id) || []), m]);
      if (m.nested) addNested(m.nested);
    }
  };
  for (const record of mods.filter((m) => m.enabled)) {
    const mod = record.metadata;
    if(mod?.legacyForge&&mod.environment==='client'&&server.kind==='forge'&&/^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(server.minecraftVersion)){
      issues.push({severity:'info',code:'environment-dependency',modId:mod.id,message:`${mod.name}: legacy Forge skips this client-only declaration on a dedicated server.`});
      continue;
    }
    if (!mod) {
      issues.push({
        severity: "warning",
        code: "unknown-metadata",
        modId: record.id,
        message: `${record.name}: compatibility metadata is unavailable.`,
      });
      continue;
    }
    if (selected.has(mod.id))
      issues.push({
        severity: "error",
        code: "duplicate",
        modId: mod.id,
        message: `${mod.name} declares duplicate ID ${mod.id} in ${selected.get(mod.id)!.file} and ${mod.file}.`,
      });
    selected.set(mod.id, mod);
    for (const alias of mod.provides) {
      if (!selected.has(alias)) selected.set(alias, mod);
    }
    if (mod.nested) addNested(mod.nested);
  }
  for (const [id, versions] of nested)
    if (!selected.has(id)) {
      versions.sort((a, b) => {
        const av = normalized(a.version),
          bv = normalized(b.version);
        return av && bv ? semver.rcompare(av, bv) : 0;
      });
      selected.set(id, versions[0]);
      for (const alias of versions[0].provides)
        if (!selected.has(alias)) selected.set(alias, versions[0]);
    }
  }
  for (const mod of new Set(selected.values())) {
    const issue = (
      severity: CompatibilityIssue["severity"],
      code: string,
      message: string,
      dependencyId?: string,
    ) => {
      if(fabric?.status==='unknown'&&severity==='error'&&dependencyId&&['missing-dependency','dependency-version','incompatible'].includes(code)){
        const target=selected.get(dependencyId);
        const definite=fabric.certain.has(mod)&&(Object.hasOwn(builtin,dependencyId)||(code==='missing-dependency'?!fabric.availableIds.has(dependencyId):!!target&&fabric.certain.has(target)));
        if(!definite){severity='warning';message+= ' Candidate selection is unverified.';}
      }
      issues.push({ severity, code, modId: mod.id, message, ...(dependencyId ? {dependencyId} : {}) });
    };
    if (mod.environment === "client")
      issue(
        "error",
        "client-only",
        `${mod.name} is client-only and cannot run on a dedicated server.`,
      );
    if (
      mod.loader !== "unknown" &&
      mod.loader !== server.kind &&
      !(mod.loader === "fabric" && server.kind === "quilt") &&
      !(
        mod.loader === "plugin" &&
        ["paper", "purpur", "folia"].includes(server.kind)
      ) &&
      !(mod.loader === "velocity-plugin" && server.kind === "velocity")
    )
      issue(
        "error",
        "loader",
        `${mod.name} requires ${mod.loader}; this server uses ${server.kind}.`,
      );
    if (
      server.kind === "folia" &&
      mod.loader === "plugin" &&
      mod.plugin?.foliaSupported !== true
    )
      issue(
        "error",
        "folia-support",
        `${mod.name} does not declare Folia support. Choose a plugin explicitly compatible with Folia.`,
      );
    if (mod.loader === "unknown")
      issue(
        "warning",
        "unknown-metadata",
        `${mod.name}: no supported loader metadata was found. Compatibility is unknown.`,
      );
    if (mod.environment === "unknown" && mod.loader !== "unknown")
      issue(
        "warning",
        "unknown-environment",
        `${mod.name}: dedicated-server support is not declared. A runtime check is required.`,
      );
    if(mod.legacyForge&&server.kind==='forge'&&!/^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(server.minecraftVersion))issue('error','legacy-forge',`${mod.name} declares a legacy Forge mod for Minecraft 1.12.2 or older; this server uses ${server.minecraftVersion}.`);
    if(mod.legacyCoremod)issue('warning','legacy-coremod-runtime',`${mod.name}: its coremod declares ${mod.legacyCoremod.conditional?'conditional ':''}container registration. Startup must verify that it actually registers.`);
    if (mod.languageLoader) {
      const language = mod.languageLoader;
      if (
        server.kind === "forge" &&
        ["javafml", "lowcodefml"].includes(language.id) &&
        server.loaderVersion
      ) {
        const ok = satisfiesVersion(
          server.loaderVersion.split(".")[0],
          language.range,
        );
        if (ok === false)
          issue(
            "error",
            "language-loader",
            `${mod.name} requires ${language.id} ${language.range}; Forge language-loader major is ${server.loaderVersion.split(".")[0]}.`,
          );
        if (ok === undefined)
          issue(
            "warning",
            "language-loader-unknown",
            `${mod.name}: language-loader constraint could not be verified.`,
          );
      } else
        issue(
          "warning",
          "language-loader-unknown",
          `${mod.name} requires ${language.id} ${language.range}. Its separate language-loader version requires runtime validation.`,
        );
    }
    const dependencies=[...Object.entries(mod.depends).map(([id,range])=>({id,range,required:true})),...Object.entries(mod.optionalDependencies??{}).map(([id,range])=>({id,range,required:false})),...(mod.legacyDependencyConstraints??[])];
    for (const {id, range, required} of dependencies) {
      const found = builtin[id] || selected.get(id)?.version;
      if (!found) {
        if(!required)continue;
        const softened=fabric?.canSoften(mod,id,range);
        if(softened===true){
          issue('info','environment-dependency',`${mod.name}: Fabric excludes the matching client-only dependency ${id} on this dedicated server.`,id);
          continue;
        }
        if(softened===undefined&&fabric){
          issue('warning','unknown-constraint',`${mod.name}: the version of environment-disabled dependency ${id} could not be verified. Runtime validation is required.`,id);
          continue;
        }
        issue(
          "error",
          "missing-dependency",
          `${mod.name} requires ${id} ${Array.isArray(range) ? range.join(" or ") : range}, which is missing.`,
          id,
        );
        continue;
      }
      const ok = satisfiesDependency(mod, found, range);
      if (ok === false)
        issue(
          "error",
          "dependency-version",
          `${mod.name} requires ${id} ${Array.isArray(range) ? range.join(" or ") : range}; installed version is ${found}.`,
          id,
        );
      if (ok === undefined)
        issue(
          "warning",
          "unknown-constraint",
          `${mod.name}: cannot verify ${id} ${JSON.stringify(range)} against ${found}. Runtime validation is required.`,
          id,
        );
    }
    for (const [id, range] of Object.entries(mod.breaks)) {
      const found = builtin[id] || selected.get(id)?.version;
      if (found && satisfiesDependency(mod, found, range) === true)
        issue(
          "error",
          "incompatible",
          `${mod.name} conflicts with ${id} ${found}.`,
          id,
        );
    }
  }
  if(fabric?.status==='incompatible'&&!issues.some(issue=>issue.severity==='error'))issues.push({severity:'error',code:'fabric-resolution-conflict',message:'Fabric cannot select a mod combination that satisfies all declared dependencies and incompatibilities.'});
  return issues;
}
