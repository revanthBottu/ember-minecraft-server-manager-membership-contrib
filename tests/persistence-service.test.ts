import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fsSync from 'node:fs';
import { promises as fs } from "node:fs";
import path from "node:path";
import { Store } from "../src/main/store";
import { AppService, type DesktopActions } from "../src/main/service";
import {
  parseProperties,
  updateProperties,
  validateProperties,
} from "../src/main/properties";
import { validateCommand } from "../src/main/validation";
import { diagnose } from "../src/main/diagnostics";
import { zipDirectory } from '../src/main/files/safety';
import { writeProxyProperties, readProxyProperties } from '../src/main/proxy';
import type { ServerRecord } from "../src/shared/types";
let root: string;
let store: Store | undefined;
let service: AppService | undefined;
const desktop: DesktopActions = {
  pickFile: async () => null,
  openExternal: async () => {},
  openFolder: async () => {},
  exportFile: async (source) => source,
  getKey: () => undefined,
  setKey: () => {},
};
beforeEach(async () => {
  await fs.mkdir(".local/tests", { recursive: true });
  root = await fs.mkdtemp(path.resolve(".local/tests/service-"));
});
afterEach(async () => {
  if (service) await service.shutdown();
  else store?.close();
  service = undefined;
  store = undefined;
  await fs.rm(root, { recursive: true, force: true });
});
async function setup() {
  store = await Store.open(
    root,
    path.resolve("node_modules/sql.js/dist/sql-wasm.wasm"),
  );
  service = new AppService(root, store, () => {}, desktop);
  await service.initialize();
  const directory = path.join(root, "servers", "test");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "server.properties"),
    "# Preserve this comment\nserver-port=25565\nserver-ip=127.0.0.1\nonline-mode=true\nunknown-property=preserved\n",
  );
  const server: ServerRecord = {
    id: "test",
    name: "Example",
    kind: "fabric",
    minecraftVersion: "1.21.1",
    loaderVersion: "0.16.14",
    directory,
    status: "awaiting-eula",
    port: 25565,
    minMemory: 256,
    maxMemory: 1024,
    eulaAccepted: false,
    createdAt: new Date().toISOString(),
    runtimeVerified: false,
    jvmArgs: [],
  };
  store.put("server", server.id, server);
  return server;
}
describe("SQLite persistence", () => {
  it.skipIf(process.platform !== 'win32')('preserves atomic database replacement through a temporary Windows lock', async () => {
    await setup();
    const rename = fsSync.renameSync.bind(fsSync);
    let attempts = 0;
    const spy = vi.spyOn(fsSync,'renameSync').mockImplementation((source,destination) => {
      if (String(destination) === path.join(root,'state.sqlite') && attempts++ === 0) {
        throw Object.assign(new Error('Synthetic transient Windows lock'), {code:'EPERM'});
      }
      rename(source,destination);
    });
    try {
      store!.put('data','rename-recovery',{saved:true});
      expect(attempts).toBe(2);
    } finally { spy.mockRestore(); }
    await service!.shutdown(); service=undefined;
    store=await Store.open(root,path.resolve('node_modules/sql.js/dist/sql-wasm.wasm'));
    expect(store.get('data','rename-recovery')).toEqual({saved:true});
  });
  it('reserves changed ports across simultaneous server updates', async () => {
    const first = await setup();
    const second = {...first, id:'second', name:'Second', port:25566, directory:path.join(root,'servers','second')};
    await fs.mkdir(second.directory, {recursive:true});
    await fs.writeFile(path.join(second.directory,'server.properties'),'server-port=25566\n');
    store!.put('server',second.id,second);
    const results = await Promise.allSettled([first,second].map(server => service!.invoke('server.update', {id:server.id,properties:{'server-port':'25590'}})));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(store!.servers().filter(server => server.port === 25590)).toHaveLength(1);
    for (const server of store!.servers()) {
      expect(parseProperties(await fs.readFile(path.join(server.directory,'server.properties'),'utf8'))['server-port']).toBe(String(server.port));
    }
  });
  it('releases a changed-port reservation when configuration cannot be written', async () => {
    const first = await setup();
    const second = {...first, id:'second', name:'Second', port:25566, directory:path.join(root,'servers','missing')};
    store!.put('server',second.id,second);
    await expect(service!.invoke('server.update', {id:second.id,properties:{'server-port':'25590'}})).rejects.toThrow();
    await expect(service!.invoke('server.update', {id:first.id,properties:{'server-port':'25590'}})).resolves.toMatchObject({port:25590});
    expect(store!.server(second.id).port).toBe(25566);
  });
  it("reopens actual SQLite with settings and records", async () => {
    store = await Store.open(
      root,
      path.resolve("node_modules/sql.js/dist/sql-wasm.wasm"),
    );
    store.put("settings", "app", { theme: "light" });
    store.put("data", "quote", { value: "a'; DROP TABLE records; --" });
    store.close();
    store = await Store.open(
      root,
      path.resolve("node_modules/sql.js/dist/sql-wasm.wasm"),
    );
    expect(store.settings(root).theme).toBe("light");
    expect(store.get<{ value: string }>("data", "quote")?.value).toContain(
      "DROP TABLE",
    );
    expect(
      (await fs.readFile(path.join(root, "state.sqlite")))
        .subarray(0, 15)
        .toString(),
    ).toBe("SQLite format 3");
  });
  it("marks interrupted installation failed after restart", async () => {
    const s = await setup();
    store!.put("server", s.id, { ...s, status: "installing" });
    await service!.shutdown();
    service = undefined;
    store = await Store.open(
      root,
      path.resolve("node_modules/sql.js/dist/sql-wasm.wasm"),
    );
    service = new AppService(root, store, () => {}, desktop);
    await service.initialize();
    expect(store.server(s.id).status).toBe("failed");
  });
});
describe("Properties and IPC validation", () => {
  it("preserves unknown properties and comments", () => {
    const result = updateProperties(
      "# comment\nunknown=kept\nmax-players=20\n",
      { "max-players": "30" },
    );
    expect(result).toContain("# comment");
    expect(parseProperties(result)).toEqual({
      unknown: "kept",
      "max-players": "30",
    });
  });
  it("decodes Java properties escapes", () =>
    expect(
      parseProperties("motd=Hello\\u0020world\\!\nx=a\\\n b\n")["motd"],
    ).toContain("Hello world"));
  it.each([
    { "server-port": "80" },
    { "view-distance": "100" },
    { "online-mode": "yes" },
    { "level-name": "../escape" },
    { "server-ip": "8.8.8.8" },
    { motd: "line\nserver-ip=0.0.0.0" },
  ] as Record<string, string>[])("rejects invalid configuration %j", (p) =>
    expect(() => validateProperties(p)).toThrow(),
  );
  it("allows only known API commands", () =>
    expect(() => validateCommand("shell.exec", {})).toThrow("Unknown command"));
  it("validates Java selection", () => {
    expect(() => validateCommand("app.installJava", { major: 18 })).toThrow();
    expect(validateCommand("app.installJava", { major: 21 })).toEqual({
      major: 21,
    });
  });
  it("rejects multiline server commands", () =>
    expect(() =>
      validateCommand("server.command", { id: "x", command: "say hi\nstop" }),
    ).toThrow());
  it("rejects invalid create inputs", () =>
    expect(() =>
      validateCommand("server.create", {
        name: "x",
        kind: "fabric",
        minecraftVersion: "../../bad",
        port: 10,
      }),
    ).toThrow());
  it("explains errors with evidence rather than certainty", () => {
    const d = diagnose(["MixinApplyError: test mixin failed"]);
    expect(d[0].confidence).toBe("medium");
    expect(d[0].evidence).toContain("MixinApplyError");
  });
});
describe("Integrated application commands", () => {
  it('automatically selects a required managed Java version when adding a mod',async()=>{
    const original=await setup();
    store!.put('server',original.id,{...original,javaVersion:21,launch:{javaPath:'java21-fixture',args:['-jar','server.jar'],cwd:original.directory}});
    const metadata=path.join(root,'mod-source');await fs.mkdir(metadata);
    await fs.writeFile(path.join(metadata,'fabric.mod.json'),JSON.stringify({schemaVersion:1,id:'modern_java_mod',name:'Modern Java Mod',version:'1.0.0',environment:'*',depends:{minecraft:'1.21.1',java:'>=25'}}));
    const archive=path.join(root,'modern.jar');await zipDirectory(metadata,archive);
    const ensure=vi.spyOn(service!.java,'ensure').mockResolvedValue({major:25,path:'java25-fixture',version:'25-test',managed:true});
    try {
      await service!.invoke('mod.local',{serverId:original.id,path:archive});
      expect(ensure).toHaveBeenCalledWith(25);
      expect(store!.server(original.id)).toMatchObject({javaVersion:25,launch:{javaPath:'java25-fixture'},eulaAccepted:false,runtimeVerified:false});
      expect(store!.mods(original.id).map(mod=>mod.id)).toContain('modern_java_mod');
      expect(store!.backups(original.id)).toHaveLength(1);
    } finally {ensure.mockRestore();}
  });
  it('keeps EULA, start and settings actions blocked until post-install checks finish',async()=>{
    await setup();let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});
    const install=vi.spyOn(service!.installer,'install').mockImplementation(async server=>{
      service!.saveServer({...server,status:'awaiting-eula'});
      await pending;throw new Error('Stopped synthetic installation');
    });
    try {
      const server=await service!.invoke('server.create',{name:'In progress',kind:'fabric',minecraftVersion:'1.21.1',minMemory:256,maxMemory:1024});
      await expect(service!.invoke('server.action',{id:server.id,action:'accept-eula'})).rejects.toThrow('Installation checks');
      await expect(service!.invoke('server.action',{id:server.id,action:'start'})).rejects.toThrow('Installation checks');
      await expect(service!.invoke('server.update',{id:server.id,name:'Early edit'})).rejects.toThrow('Installation checks');
      expect(store!.server(server.id).eulaAccepted).toBe(false);
    } finally {release();install.mockRestore();}
  });
  it('recovers a removed server from its retained backup',async()=>{const s=await setup();await fs.mkdir(path.join(s.directory,'world'));await fs.writeFile(path.join(s.directory,'world','level.dat'),'recover-me');await service!.invoke('server.delete',{id:s.id,confirmation:s.name});expect(store!.servers()).toHaveLength(0);const b=store!.backups(s.id)[0];expect(b.serverName).toBe(s.name);await service!.invoke('backup.restore',{id:b.id,confirmation:s.name});const restored=store!.server(s.id);expect(await fs.readFile(path.join(restored.directory,'world','level.dat'),'utf8')).toBe('recover-me');expect(restored.eulaAccepted).toBe(false);expect(restored.runtimeVerified).toBe(false);});
  it('imports a nested world ZIP without touching existing worlds',async()=>{const s=await setup();const source=path.join(root,'world-source');await fs.mkdir(path.join(source,'My World'),{recursive:true});await fs.writeFile(path.join(source,'My World','level.dat'),'nested-world');const archive=path.join(root,'world.zip');await zipDirectory(source,archive);const worlds=await service!.invoke('worlds.action',{serverId:s.id,action:'import',name:'Imported',source:archive});expect(worlds.some(w=>w.name==='Imported')).toBe(true);expect(await fs.readFile(path.join(s.directory,'Imported','level.dat'),'utf8')).toBe('nested-world');});
  it('synchronizes Velocity port and MOTD with its actual TOML configuration',async()=>{const s=await setup();const proxy={...s,kind:'velocity' as const,minecraftVersion:'4.4.0'};store!.put('server',s.id,proxy);await fs.writeFile(path.join(s.directory,'velocity.toml'),'bind="127.0.0.1:25565"\nmotd="before"\n[servers]\nlobby="127.0.0.1:25566"\n');await service!.invoke('server.update',{id:s.id,properties:{'server-port':'25570',motd:'after'}});const props=await readProxyProperties(proxy);expect(props['server-port']).toBe('25570');expect(props.motd).toBe('after');expect(await fs.readFile(path.join(s.directory,'velocity.toml'),'utf8')).toContain('lobby');expect((await service!.invoke('server.get',{id:s.id})).properties['server-port']).toBe('25570');});
  it("returns actual state without credentials", async () => {
    await setup();
    const b = await service!.invoke("app.bootstrap", undefined);
    expect(b.servers).toHaveLength(1);
    expect(b.settings.curseforgeConfigured).toBe(false);
    expect(b.host.totalMemory).toBeGreaterThan(0);
    expect(JSON.stringify(b)).not.toContain("ApiKey");
  });
  it("gates startup on explicit EULA", async () => {
    await setup();
    await expect(
      service!.invoke("server.action", { id: "test", action: "start" }),
    ).rejects.toThrow("EULA");
  });
  it("writes explicit EULA acceptance but remains runtime unverified", async () => {
    const s = await setup();
    const accepted = await service!.invoke("server.action", {
      id: "test",
      action: "accept-eula",
    });
    expect(accepted.eulaAccepted).toBe(true);
    expect(accepted.runtimeVerified).toBe(false);
    expect(
      await fs.readFile(path.join(s.directory, "eula.txt"), "utf8"),
    ).toContain("eula=true");
  });
  it("validates and persists server settings", async () => {
    const s = await setup();
    await service!.invoke("server.update", {
      id: s.id,
      name: "Renamed",
      properties: { "max-players": "12" },
    });
    expect(store!.server(s.id).name).toBe("Renamed");
    expect(
      await fs.readFile(path.join(s.directory, "server.properties"), "utf8"),
    ).toContain("unknown-property=preserved");
  });
  it('updates automation independently without modifying launch settings or accepting the EULA',async()=>{
    const s=await setup();
    const result=await service!.invoke('server.automation',{id:s.id,autoStart:true,autoRestart:true});
    expect(result).toMatchObject({autoStart:true,autoRestart:true,eulaAccepted:false,status:'awaiting-eula',port:s.port});
    expect(result.launch).toEqual(s.launch);expect(store!.server(s.id).autoRestart).toBe(true);
    expect(()=>validateCommand('server.automation',{id:s.id,autoRestart:'true'})).toThrow();
  });
  it("backs up and restores world bytes with confirmation", async () => {
    const s = await setup();
    await fs.mkdir(path.join(s.directory, "world"));
    await fs.writeFile(
      path.join(s.directory, "world", "level.dat"),
      "original-world",
    );
    const backup = await service!.invoke("backup.create", {
      serverId: s.id,
      name: "Original",
    });
    await fs.writeFile(
      path.join(s.directory, "world", "level.dat"),
      "changed-world",
    );
    await expect(
      service!.invoke("backup.restore", {
        id: backup.id,
        confirmation: "wrong",
      }),
    ).rejects.toThrow("exact server name");
    await service!.invoke("backup.restore", {
      id: backup.id,
      confirmation: s.name,
    });
    expect(
      await fs.readFile(path.join(s.directory, "world", "level.dat"), "utf8"),
    ).toBe("original-world");
    expect(store!.backups(s.id).some((b) => b.reason === "pre-restore")).toBe(
      true,
    );
  });
  it("blocks file traversal and protected-file edits", async () => {
    await setup();
    await expect(
      service!.invoke("files.read", {
        serverId: "test",
        path: "../state.sqlite",
      }),
    ).rejects.toThrow();
    await expect(
      service!.invoke("files.write", {
        serverId: "test",
        path: "eula.txt",
        content: "eula=true",
      }),
    ).rejects.toThrow("managed");
  });
  it("prevents deletion without exact confirmation", async () => {
    const s = await setup();
    await expect(
      service!.invoke("server.delete", { id: s.id, confirmation: "no" }),
    ).rejects.toThrow("exact server name");
    expect(await fs.stat(s.directory)).toBeDefined();
  });
  it("duplicates into an independent world and port", async () => {
    const s = await setup();
    store!.put('server',s.id,{...s,autoStart:true,autoRestart:true,recovery:{attempts:2,nextAttemptAt:new Date().toISOString()}});
    await fs.mkdir(path.join(s.directory, "world"));
    await fs.writeFile(
      path.join(s.directory, "world", "level.dat"),
      "original",
    );
    const duplicate = await service!.invoke("server.action", {
      id: s.id,
      action: "duplicate",
    });
    expect(duplicate.id).not.toBe(s.id);
    expect(duplicate.port).not.toBe(s.port);
    await fs.writeFile(
      path.join(duplicate.directory, "world", "level.dat"),
      "new",
    );
    expect(
      await fs.readFile(path.join(s.directory, "world", "level.dat"), "utf8"),
    ).toBe("original");
    expect(duplicate.eulaAccepted).toBe(false);
    expect(duplicate.autoStart).toBe(false);expect(duplicate.autoRestart).toBe(false);expect(duplicate.recovery).toBeUndefined();
  });
});
