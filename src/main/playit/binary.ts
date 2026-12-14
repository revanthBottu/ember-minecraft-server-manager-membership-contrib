import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { renameWithRetry } from "../atomic-rename";
import { safePath } from "../files/safety";
import { USER_AGENT } from "../user-agent";

// Upgrade this pin and the IPC protocol together. Never resolve "latest" at runtime.
const fileName = "playitd-2.1.0.exe";
const release =
  "https://github.com/playit-cloud/playit-agent/releases/download/v2.1.0/playitd-windows-x86_64-signed.exe";
const bytes = 7_868_512;
const digest = "0d41b44091894fa9f4648264bf6a5dd3e11d17ba2ebcb9ebf7f5f5e0d7613fd6";

function valid(data: Buffer) {
  return data.length === bytes && createHash("sha256").update(data).digest("hex") === digest;
}

async function verified(file: string, signal: AbortSignal) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error("The playit.gg agent must be a regular, unlinked file.");
    return stat.size === bytes && valid(await fs.readFile(file, { signal }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function download(signal: AbortSignal) {
  let url = new URL(release);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  for (let i = 0; i < 3; i++) {
    const response = await fetch(url, {
      redirect: "manual",
      signal: deadline,
      headers: { "User-Agent": USER_AGENT },
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      if (url.origin !== "https://release-assets.githubusercontent.com" || url.username || url.password)
        throw new Error("The playit.gg download redirected outside GitHub Releases.");
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error("Could not download the playit.gg agent from GitHub Releases.");
    }
    const data = Buffer.alloc(bytes);
    let offset = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes - offset) {
        await reader.cancel();
        throw new Error("The playit.gg agent exceeds the expected size.");
      }
      data.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== bytes || !valid(data)) throw new Error("The playit.gg agent failed verification.");
    return data;
  }
  throw new Error("Too many redirects downloading the playit.gg agent.");
}

export async function ensurePlayitBinary(root: string, signal: AbortSignal) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("The playit.gg integration requires Windows x64.");
  signal.throwIfAborted();
  const dir = await safePath(root, "playit");
  await fs.mkdir(dir, { recursive: true });
  const binary = await safePath(root, "playit/" + fileName);
  if (await verified(binary, signal)) return binary;
  const data = await download(signal);
  signal.throwIfAborted();
  const temporary = "playit/" + randomUUID() + ".tmp";
  const temp = await safePath(root, temporary);
  const handle = await fs.open(temp, "wx");
  try {
    try {
      await handle.writeFile(data, { signal });
    } finally {
      await handle.close();
    }
    await safePath(root, temporary);
    await safePath(dir, fileName);
    signal.throwIfAborted();
    await renameWithRetry(temp, binary);
  } catch (error) {
    await fs.rm(await safePath(root, temporary), { force: true });
    throw error;
  }
  if (!(await verified(await safePath(root, "playit/" + fileName), signal)))
    throw new Error("The saved playit.gg agent failed verification.");
  return binary;
}
