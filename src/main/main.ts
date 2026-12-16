import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
} from "electron";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promises as fs, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Store } from "./store";
import { AppService, type DesktopActions } from "./service";
import { Credentials } from "./credentials";
import { validateCommand } from "./validation";
import type { CommandName } from "../shared/types";

let window: BrowserWindow | undefined;
let service: AppService | undefined;
let quitting = false;
let shutdownStarted = false;
let credentials: Credentials;
const picked = new Set<string>();
const dataRoot = process.env.EMBER_DATA_DIR
  ? path.resolve(process.env.EMBER_DATA_DIR)
  : undefined;
if (dataRoot) app.setPath("userData", dataRoot);
const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
app.on("second-instance", () => {
  window?.show();
  window?.focus();
});
const devUrl = !app.isPackaged ? process.env.EMBER_DEV_URL : undefined;
const renderer = path.resolve(__dirname, "../dist/index.html");
function trusted(url: string) {
  try {
    return devUrl
      ? new URL(url).origin === new URL(devUrl).origin
      : path.resolve(fileURLToPath(url.split("#")[0])) === renderer;
  } catch {
    return false;
  }
}
function assertPicked(file: unknown) {
  if (typeof file !== "string" || !picked.has(path.resolve(file)))
    throw new Error("Choose the source using the native file picker.");
}
function checkSource(method: string, p: any) {
  if (method === "server.create") {
    if (p.localArchive) assertPicked(p.localArchive);
    if (p.customJar) assertPicked(p.customJar);
  }
  if (method === "server.import" || method === "mod.local")
    assertPicked(p.path);
  if (method === "drive.configure" && p.credentialsFile) assertPicked(p.credentialsFile);
  if (method === "drive.desktop.connect" && p.folder) assertPicked(p.folder);
  if (
    method === "files.import" ||
    (method === "worlds.action" && p.action === "import")
  )
    assertPicked(p.source);
  if (
    method === "app.settings" &&
    p.storagePath &&
    p.storagePath !== service?.settings().storagePath
  )
    assertPicked(p.storagePath);
}
async function main() {
  const root = app.getPath("userData");
  await fs.mkdir(root, { recursive: true });
  credentials = new Credentials(root);
  await credentials.initialize(!app.isPackaged);
  const wasm = app.isPackaged
    ? path.join(process.resourcesPath, "sql-wasm.wasm")
    : path.resolve("node_modules/sql.js/dist/sql-wasm.wasm");
  const store = await Store.open(root, wasm);
  const desktop: DesktopActions = {
    async copyText(text) {
      // Browser permissions stay disabled. Only verify our own write in this process.
      for (const delay of [0, 40, 100]) {
        if (delay) await pause(delay);
        try {
          await clipboard.writeText(text);
          if ((await clipboard.readText()).replace(/\r\n/g, "\n") === text.replace(/\r\n/g, "\n")) return;
        } catch { /* Windows may briefly lock the clipboard. */ }
      }
      throw new Error("Windows could not copy the text. Try again or select it and press Ctrl+C.");
    },
    async pickFile(type) {
      const result = await dialog.showOpenDialog(window!, {
        title: type === "directory" ? "Choose a folder" : "Choose a file",
        properties:
          type === "directory"
            ? ["openDirectory", "createDirectory"]
            : ["openFile"],
        filters:
          type === "jar"
            ? [{ name: "Java archives", extensions: ["jar"] }]
            : type === "archive"
              ? [
                  {
                    name: "Modpacks and server archives",
                    extensions: ["mrpack", "zip"],
                  },
                ]
              : type === "world"
                ? [{ name: "World archives", extensions: ["zip"] }]
                : [{ name: "All files", extensions: ["*"] }],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const file = path.resolve(result.filePaths[0]);
      picked.add(file);
      return file;
    },
    async openExternal(url) {
      if (new URL(url).protocol !== "https:")
        throw new Error("Only HTTPS links are allowed.");
      await shell.openExternal(url);
    },
    async openFolder(directory) {
      const error = await shell.openPath(directory);
      if (error) throw new Error(error);
    },
    async exportFile(source, name) {
      const result = await dialog.showSaveDialog(window!, {
        defaultPath: name,
        title: "Export from Ember",
      });
      if (result.canceled || !result.filePath) return null;
      if (path.resolve(source) !== path.resolve(result.filePath))
        await fs.copyFile(source, result.filePath);
      return result.filePath;
    },
    getKey: () => credentials.get(),
    setKey: (key) => credentials.set(key),
    getDriveCredentials: () => credentials.getDrive(),
    setDriveCredentials: value => credentials.setDrive(value),
    getPlayitKey: () => credentials.getPlayitKey(),
    setPlayitKey: value => credentials.setPlayitKey(value),
  };
  service = new AppService(
    root,
    store,
    (event) => {
      if (window && !window.isDestroyed())
        window.webContents.send("ember:event", event);
    },
    desktop,
    app.getVersion(),
  );
  await service.initialize();
  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  ipcMain.handle("ember:invoke", async (event, payload) => {
    try {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        !trusted(event.senderFrame.url)
      )
        throw new Error("Untrusted IPC sender.");
      if (!payload || typeof payload.method !== "string")
        throw new Error("Invalid IPC payload.");
      const input = validateCommand(payload.method, payload.input);
      checkSource(payload.method, input);
      const value = await service!.invoke(
        payload.method as CommandName,
        input as never,
      );
      return { ok: true, value };
    } catch (error) {
      return {
        ok: false,
        error: credentials.redact(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "Ember",
        submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { role: "togglefullscreen" },
          ...(!app.isPackaged ? [{ role: "toggleDevTools" as const }] : []),
        ],
      },
    ]),
  );
  window = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    title: "Ember — Minecraft Server Workshop",
    backgroundColor: "#111315",
    autoHideMenuBar: true,
    icon: path.resolve(__dirname, "../assets/icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (!trusted(url)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) =>
    event.preventDefault(),
  );
  window.once("ready-to-show", () => window?.show());
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      app.quit();
    }
  });
  if (devUrl) await window.loadURL(devUrl);
  else await window.loadFile(renderer);
  service.catalog.startIndexUpdates();
}
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  if (window && !window.isDestroyed())
    window.setTitle("Ember — Saving and stopping servers…");
  void (service?.shutdown() || Promise.resolve())
    .catch((error) =>
      console.error("Shutdown:", credentials?.redact(String(error))),
    )
    .finally(() => {
      quitting = true;
      app.quit();
    });
});
app.on("window-all-closed", () => app.quit());
if (lock)
  app
    .whenReady()
    .then(main)
    .catch((error) => {
      dialog.showErrorBox(
        "Ember could not start",
        credentials?.redact(String(error)) || String(error),
      );
      quitting = true;
      app.quit();
    });
