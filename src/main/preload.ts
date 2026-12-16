import { contextBridge, ipcRenderer } from "electron";
import type {
  AppEvent,
  CommandName,
  Commands,
  EmberApi,
} from "../shared/types";
const allowed: CommandName[] = [
  "app.bootstrap",
  "app.settings",
  "app.pickFile",
  "app.openExternal",
  "app.runtimes",
  "app.installJava",
  "drive.status",
  "playit.status",
  "app.copy",
  "playit.reserve",
  "playit.importSlot",
  "playit.releaseSlot",
  "playit.setup",
  "playit.reopen",
  "playit.cancel",
  "playit.manage",
  "playit.disconnect",
  "playit.retry",
  "playit.defaults",
  "playit.share",
  "playit.release",
  "drive.desktop.open",
  "drive.desktop.connect",
  "drive.desktop.openFolder",
  "drive.configure",
  "drive.connect",
  "drive.disconnect",
  "drive.backupNow",
  "catalog.search",
  "catalog.indexPacks",
  "catalog.project",
  "catalog.versions",
  "software.versions",
  "server.create",
  "server.get",
  "server.action",
  "server.launch",
  "server.automation",
  "server.command",
  "server.update",
  "server.delete",
  "server.import",
  "server.updates",
  "mod.add",
  "mod.local",
  "mod.toggle",
  "mod.remove",
  "mod.export",
  "files.list",
  "files.read",
  "files.write",
  "files.mkdir",
  "files.rename",
  "files.import",
  "files.export",
  "worlds.list",
  "worlds.action",
  "backup.create",
  "backup.restore",
  "backup.delete",
  "download.action",
];
const api: EmberApi = {
  async invoke<K extends CommandName>(
    method: K,
    input: Commands[K]["input"],
  ): Promise<Commands[K]["output"]> {
    if (!allowed.includes(method))
      throw new Error("Unknown application command.");
    const result = await ipcRenderer.invoke("ember:invoke", { method, input });
    if (!result.ok) throw new Error(result.error);
    return result.value;
  },
  onEvent(callback: (event: AppEvent) => void) {
    const handler = (_event: Electron.IpcRendererEvent, data: AppEvent) =>
      callback(data);
    ipcRenderer.on("ember:event", handler);
    return () => ipcRenderer.removeListener("ember:event", handler);
  },
};
contextBridge.exposeInMainWorld("ember", Object.freeze(api));
