import { z } from "zod";
import { isIP } from "node:net";
import { joinAddress } from "./playit/api";
import type { CommandName } from "../shared/types";
const id = z.string().min(1).max(200);
const slotId = z.uuid();
const joinTarget = z.string().min(1).max(260).refine((text) => {
  if (joinAddress(text)) return true;
  const match = /^(?:\[([\da-f:]+)\]|(localhost|[\d.]+)):([1-9]\d{0,4})$/i.exec(text);
  return !!match && +match[3] <= 65535 &&
    (match[1] ? isIP(match[1]) === 6 : match[2] === "localhost" || isIP(match[2]) === 4);
}, "Invalid Minecraft address.");
const pathname = z
  .string()
  .max(32768)
  .refine((v) => !v.includes("\0"), "NUL characters are forbidden");
const provider = z.enum(["modrinth", "curseforge"]);
const kind = z.enum([
  "vanilla",
  "paper",
  "purpur",
  "folia",
  "fabric",
  "forge",
  "neoforge",
  "quilt",
  "velocity",
  "custom",
]);
const memory = z.number().int().min(256).max(262144);
const version = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_.+\-]+$/);
const serverId = z.object({ serverId: id });
const file = serverId.extend({ path: pathname });
const mod = serverId.extend({ file: pathname });
const install = z.object({
  name: z.string().trim().min(1).max(80),
  kind,
  minecraftVersion: version,
  loaderVersion: version.optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  minMemory: memory.optional(),
  maxMemory: memory.optional(),
  provider: provider.optional(),
  projectId: id.optional(),
  versionId: id.optional(),
  localArchive: pathname.optional(),
  customJar: pathname.optional(),
  playit: z.boolean().optional(),
});
export const commandSchemas: Record<CommandName, z.ZodType> = {
  "app.bootstrap": z.undefined(),
  "app.settings": z.object({
    theme: z.enum(["dark", "light", "system"]).optional(),
    storagePath: pathname.optional(),
    downloadConcurrency: z.number().int().min(1).max(12).optional(),
    backgroundPackIndex: z.boolean().optional(),
    defaultMemory: memory.optional(),
    backupRetention: z.number().int().min(1).max(100).optional(),
    backupIntervalHours: z.number().min(0).max(720).optional(),
    onboardingComplete: z.boolean().optional(),
    favorites: z.array(z.string().max(250)).max(1000).optional(),
    curseforgeApiKey: z.string().max(1000).optional(),
    googleDriveBackupEnabled: z.boolean().optional(),
    googleDriveBackupIntervalMinutes: z.number().int().min(5).max(43200).optional(),
    googleDriveMode: z.enum(['desktop','api']).optional(),
  }),
  "app.pickFile": z.object({
    type: z.enum(["archive", "jar", "directory", "world", "file"]),
  }),
  "app.openExternal": z.object({ url: z.url().max(4000) }),
  "app.runtimes": z.undefined(),
  "drive.status": z.undefined(),
  "playit.status": z.undefined(),
  "app.copy": z.discriminatedUnion("kind", [
    z.strictObject({kind:z.literal("address"),text:joinTarget}),
    z.strictObject({kind:z.literal("logs"),text:z.string().min(1).max(8388608).refine(v=>!v.includes("\0"))}),
  ]),
  "playit.reserve": z.undefined(),
  "playit.importSlot": z.strictObject({candidateId:slotId}),
  "playit.releaseSlot": z.strictObject({slotId}),
  "playit.setup": z.undefined(),
  "playit.reopen": z.undefined(),
  "playit.cancel": z.undefined(),
  "playit.manage": z.undefined(),
  "playit.disconnect": z.undefined(),
  "playit.retry": z.undefined(),
  "playit.defaults": z.strictObject({autoShareNew:z.boolean()}),
  "playit.share": z.strictObject({id,enabled:z.boolean(),slotId:slotId.optional()}).refine(v=>v.enabled || !v.slotId),
  "playit.release": z.strictObject({id}),
  "drive.configure": z.object({clientId:z.string().max(300).optional(),clientSecret:z.string().max(500).optional(),credentialsFile:pathname.optional()}),
  "drive.connect": z.undefined(),
  "drive.disconnect": z.undefined(),
  "drive.backupNow": z.object({serverId:id.optional()}),
  "drive.desktop.open": z.undefined(),
  "drive.desktop.connect": z.object({folder:pathname.optional()}),
  "drive.desktop.openFolder": z.object({serverId:id.optional()}),
  "server.automation": z.object({id,autoStart:z.boolean().optional(),autoRestart:z.boolean().optional()}),
  "app.installJava": z.object({
    major: z.union([
      z.literal(8),
      z.literal(11),
      z.literal(16),
      z.literal(17),
      z.literal(21),
      z.literal(25),
    ]),
  }),
  "catalog.search": z.object({
    provider,
    query: z.string().max(250),
    type: z.enum(["modpack", "mod", "plugin"]),
    minecraftVersion: version.optional(),
    loader: version.optional(),
    category: z.string().max(100).optional(),
    sort: z.enum(["relevance", "downloads", "updated", "newest"]).optional(),
    offset: z.number().int().min(0).max(10000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    modFilter: z.strictObject({ modId: z.string().regex(/^[a-zA-Z0-9]{1,64}$/), mode: z.enum(["include", "exclude"]) }).optional(),
  }).refine(input => !input.modFilter || (input.type === "modpack" && (input.provider !== "curseforge" || /^\d{1,14}$/.test(input.modFilter.modId))), "Choose a mod from the same modpack catalog."),
  "catalog.indexPacks": z.strictObject({
    provider,
    query: z.string().max(250),
    minecraftVersion: version.optional(),
    loader: version.optional(),
    category: z.string().max(100).optional(),
    advance: z.boolean().optional(),
  }),
  "catalog.project": z.object({ provider, id }),
  "catalog.versions": z.object({
    provider,
    id,
    minecraftVersion: version.optional(),
    loader: version.optional(),
  }),
  "software.versions": z.object({ kind, minecraftVersion: version.optional() }),
  "server.create": install,
  "server.get": z.object({ id }),
  "server.launch": z.strictObject({id,port:z.number().int().min(1024).max(65535),tunnel:z.union([z.enum(["private","auto"]),slotId])}),
  "server.action": z.object({
    id,
    action: z.enum([
      "start",
      "stop",
      "restart",
      "kill",
      "accept-eula",
      "duplicate",
      "open-folder",
      "retry",
    ]),
  }),
  "server.command": z.object({
    id,
    command: z
      .string()
      .min(1)
      .max(4096)
      .refine((v) => !/[\r\n\0]/.test(v), "Send one command at a time."),
  }),
  "server.update": z.object({
    id,
    name: z.string().trim().min(1).max(80).optional(),
    minMemory: memory.optional(),
    maxMemory: memory.optional(),
    jvmArgs: z.array(z.string().max(1000)).max(40).optional(),
    properties: z.record(z.string().max(200), z.string().max(16384)).optional(),
  }),
  "server.delete": z.object({ id, confirmation: z.string() }),
  "server.import": z.object({
    path: pathname,
    name: z.string().trim().min(1).max(80),
    kind,
    minecraftVersion: version,
    jar: pathname.optional(),
  }),
  "server.updates": z.object({ id }),
  "mod.add": serverId.extend({ provider, projectId: id, versionId: id }),
  "mod.local": serverId.extend({ path: pathname }),
  "mod.toggle": mod.extend({ enabled: z.boolean() }),
  "mod.remove": mod,
  "mod.export": serverId,
  "files.list": file,
  "files.read": file,
  "files.write": file.extend({ content: z.string().max(2 * 1024 * 1024) }),
  "files.mkdir": file,
  "files.rename": file.extend({ destination: pathname }),
  "files.import": file.extend({ source: pathname }),
  "files.export": file,
  "worlds.list": serverId,
  "worlds.action": serverId.extend({
    action: z.enum(["create", "switch", "duplicate", "import", "export"]),
    name: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9 _.-]+$/)
      .refine((n) => n !== "." && n !== ".."),
    source: pathname.optional(),
  }),
  "backup.create": serverId.extend({ name: z.string().max(100).optional() }),
  "backup.restore": z.object({ id, confirmation: z.string() }),
  "backup.delete": z.object({ id }),
  "download.action": z.object({
    id,
    action: z.enum(["pause", "resume", "cancel"]),
  }),
};
export function validateCommand(method: string, input: unknown) {
  if (!Object.hasOwn(commandSchemas, method))
    throw new Error("Unknown command.");
  return commandSchemas[method as CommandName].parse(input);
}
