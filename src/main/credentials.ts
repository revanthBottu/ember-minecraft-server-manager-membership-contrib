import { safeStorage } from "electron";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from 'node:crypto';
import { renameWithRetrySync } from './atomic-rename';
import type { DriveCredentials } from './cloud/drive';

export class Credentials {
  private key?: string;
  private file: string;
  private driveFile: string;
  private drive?: DriveCredentials;
  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.file = path.join(root, "credentials.enc");
    this.driveFile = path.join(root, 'google-drive.enc');
  }
  async initialize(allowDevelopmentImport: boolean) {
    if (existsSync(this.driveFile)) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Operating system credential encryption is unavailable.');
      this.drive = JSON.parse(safeStorage.decryptString(readFileSync(this.driveFile)));
    }
    if (existsSync(this.file)) {
      if (!safeStorage.isEncryptionAvailable())
        throw new Error(
          "Operating system credential encryption is unavailable.",
        );
      this.key = safeStorage.decryptString(readFileSync(this.file));
    }
    const supplied = process.env.CURSEFORGE_API_KEY;
    delete process.env.CURSEFORGE_API_KEY;
    if (supplied) {
      this.set(supplied);
      return;
    }
    const bootstrap = path.resolve(".local/credentials/curseforge.dpapi");
    if (
      !this.key &&
      allowDevelopmentImport &&
      process.platform === "win32" &&
      existsSync(bootstrap) &&
      process.env.EMBER_NO_BOOTSTRAP_KEY !== "1"
    ) {
      const script =
        "$encrypted = (Get-Content -LiteralPath $env:EMBER_KEY_FILE -Raw).Trim(); $s = ConvertTo-SecureString $encrypted; $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }";
      const { stdout } = await promisify(execFile)(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          windowsHide: true,
          timeout: 15000,
          env: { ...process.env, EMBER_KEY_FILE: bootstrap },
        },
      );
      if (stdout.trim()) this.set(stdout.trim());
    }
  }
  get() {
    return this.key;
  }
  set(key: string) {
    if (!key) {
      this.key = undefined;
      rmSync(this.file, { force: true });
      return;
    }
    if (
      !safeStorage.isEncryptionAvailable() ||
      (process.platform === "linux" &&
        safeStorage.getSelectedStorageBackend() === "basic_text")
    )
      throw new Error(
        "Secure operating system credential storage is unavailable.",
      );
    writeFileSync(this.file, safeStorage.encryptString(key));
    this.key = key;
  }
  redact(message: string) {
    for (const secret of [this.key,this.drive?.clientSecret,this.drive?.accessToken,this.drive?.refreshToken]) if(secret)message=message.split(secret).join('[redacted]');
    return message;
  }
  getDrive(): DriveCredentials | undefined { return this.drive ? {...this.drive} : undefined; }
  setDrive(value: DriveCredentials | undefined) {
    if (!value) {rmSync(this.driveFile,{force:true});this.drive=undefined;return;}
    if (!safeStorage.isEncryptionAvailable() || (process.platform==='linux' && safeStorage.getSelectedStorageBackend()==='basic_text')) throw new Error('Secure operating system credential storage is unavailable.');
    const temporary=`${this.driveFile}.${randomUUID()}.tmp`;
    try {writeFileSync(temporary,safeStorage.encryptString(JSON.stringify(value)),{flag:'wx'});renameWithRetrySync(temporary,this.driveFile);this.drive={...value};}
    finally {rmSync(temporary,{force:true});}
  }
}
