import initSqlJs, { type Database } from "sql.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { renameWithRetrySync } from './atomic-rename';
import type {
  Activity,
  AppSettings,
  BackupRecord,
  InstallJob,
  ModRecord,
  ServerRecord,
} from "../shared/types";

export class Store {
  private constructor(
    private db: Database,
    private file: string,
    readonly wasmPath?: string,
  ) {}
  static async open(root: string, wasmPath?: string) {
    mkdirSync(root, { recursive: true });
    const SQL = await initSqlJs(wasmPath ? { locateFile: () => wasmPath } : {});
    const file = path.join(root, "state.sqlite");
    const db = existsSync(file)
      ? new SQL.Database(readFileSync(file))
      : new SQL.Database();
    db.run(
      "PRAGMA foreign_keys = ON; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,id)); PRAGMA user_version = 1;",
    );
    const store = new Store(db, file, wasmPath);
    store.flush();
    return store;
  }
  all<T>(kind: string): T[] {
    const stmt = this.db.prepare("SELECT value FROM records WHERE kind = ?");
    try {
      stmt.bind([kind]);
      const out: T[] = [];
      while (stmt.step())
        out.push(JSON.parse(String(stmt.getAsObject().value)));
      return out;
    } finally {
      stmt.free();
    }
  }
  get<T>(kind: string, id: string): T | undefined {
    const stmt = this.db.prepare(
      "SELECT value FROM records WHERE kind = ? AND id = ?",
    );
    try {
      stmt.bind([kind, id]);
      return stmt.step()
        ? (JSON.parse(String(stmt.getAsObject().value)) as T)
        : undefined;
    } finally {
      stmt.free();
    }
  }
  put<T>(kind: string, id: string, value: T) {
    this.db.run(
      "INSERT OR REPLACE INTO records(kind,id,value) VALUES (?,?,?)",
      [kind, id, JSON.stringify(value)],
    );
    this.flush();
  }
  remove(kind: string, id: string) {
    this.db.run("DELETE FROM records WHERE kind = ? AND id = ?", [kind, id]);
    this.flush();
  }
  /** Publish the archive and retire all active state in one SQLite snapshot. */
  archiveServer(server: ServerRecord) {
    this.atomicUpdate(() => {
      const id = server.id;
      if (this.backups(id).length) {
        this.db.run('INSERT OR REPLACE INTO records(kind,id,value) VALUES (?,?,?)', [
          'archived-server', id, JSON.stringify({ ...server, recovery: undefined, autoStart: false, autoRestart: false }),
        ]);
      }
      for (const job of this.jobs().filter(j => j.serverId === id))
        this.db.run("DELETE FROM records WHERE kind = 'job' AND id = ?", [job.id]);
      this.db.run("DELETE FROM records WHERE id = ? AND kind IN ('server','mods','request','drive-state','playit-share')", [id]);
    });
  }
  clearPlayit() {
    this.atomicUpdate(() => {
      this.db.run("DELETE FROM records WHERE kind IN ('playit-share','playit-slot','playit-settings')");
    });
  }
  updatePlayitSlot(slotId: string, slot: object | undefined, preferences: {id:string;enabled:boolean}[]) {
    this.atomicUpdate(() => {
      if (slot) this.db.run("INSERT OR REPLACE INTO records(kind,id,value) VALUES ('playit-slot',?,?)", [slotId, JSON.stringify(slot)]);
      else this.db.run("DELETE FROM records WHERE kind = 'playit-slot' AND id = ?", [slotId]);
      for (const {id,enabled} of preferences) {
        if (slot) this.db.run("INSERT OR REPLACE INTO records(kind,id,value) VALUES ('playit-share',?,?)", [id, JSON.stringify({enabled,slotId})]);
        else this.db.run("DELETE FROM records WHERE kind = 'playit-share' AND id = ?", [id]);
      }
    });
  }
  restoreServer(server: ServerRecord, mods: ModRecord[]) {
    this.atomicUpdate(() => {
      this.db.run("INSERT INTO records(kind,id,value) VALUES ('server',?,?)", [server.id, JSON.stringify(server)]);
      this.db.run("INSERT OR REPLACE INTO records(kind,id,value) VALUES ('mods',?,?)", [server.id, JSON.stringify(mods)]);
      this.db.run("DELETE FROM records WHERE kind = 'archived-server' AND id = ?", [server.id]);
    });
  }
  private atomicUpdate(change: () => void) {
    const previous = this.db.export();
    try {
      change();
      this.flush();
    } catch (error) {
      // No changed in-memory records may leak into a later flush after a failed rename.
      const DatabaseClass = this.db.constructor as new (bytes: Uint8Array) => Database;
      this.db.close();
      this.db = new DatabaseClass(previous);
      throw error;
    }
  }
  servers() {
    return this.all<ServerRecord>("server").sort((a, b) =>
      (b.lastPlayed || b.createdAt).localeCompare(a.lastPlayed || a.createdAt),
    );
  }
  server(id: string) {
    const server = this.get<ServerRecord>("server", id);
    if (!server) throw new Error("Server not found.");
    return server;
  }
  jobs() {
    return this.all<InstallJob>("job").sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt),
    );
  }
  backups(serverId?: string) {
    return this.all<BackupRecord>("backup")
      .filter((b) => !serverId || b.serverId === serverId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  mods(id: string) {
    return this.get<ModRecord[]>("mods", id) || [];
  }
  activity() {
    return this.all<Activity>("activity")
      .sort((a, b) => b.time.localeCompare(a.time))
      .slice(0, 100);
  }
  addActivity(title: string, detail: string, serverId?: string) {
    const record = {
      id: randomUUID(),
      time: new Date().toISOString(),
      title,
      detail,
      serverId,
    };
    this.put("activity", record.id, record);
    const all = this.activity();
    if (all.length >= 100) {
      const keep = new Set(all.slice(0, 99).map((x) => x.id));
      for (const row of this.all<Activity>("activity"))
        if (!keep.has(row.id)) this.remove("activity", row.id);
    }
    return record;
  }
  settings(root: string): AppSettings {
    return {
      theme: "dark",
      storagePath: root,
      downloadConcurrency: 4,
      backgroundPackIndex: false,
      defaultMemory: 4096,
      backupRetention: 5,
      backupIntervalHours: 0,
      googleDriveBackupEnabled: true,
      googleDriveBackupIntervalMinutes: 60,
      googleDriveMode: 'desktop',
      curseforgeConfigured: false,
      onboardingComplete: false,
      favorites: [],
      ...this.get<Partial<AppSettings>>("settings", "app"),
    };
  }
  flush() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, Buffer.from(this.db.export()));
    renameWithRetrySync(tmp, this.file);
  }
  close() {
    this.flush();
    this.db.close();
  }
}
