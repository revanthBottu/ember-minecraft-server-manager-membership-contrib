import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Windows indexers/scanners can hold a newly closed file briefly. Retrying the
// same rename preserves atomic replacement: never delete or copy the target.
const delays = [25, 50, 100, 150, 150];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
function transient(error: unknown, attempt: number): boolean {
  return process.platform === 'win32' && attempt < delays.length &&
    ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException)?.code || '');
}

export async function renameWithRetry(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await fs.promises.rename(source, destination); return; }
    catch (error) {
      if (!transient(error, attempt)) throw error;
      await delay(delays[attempt]);
    }
  }
}

export function renameWithRetrySync(source: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(source, destination); return; }
    catch (error) {
      if (!transient(error, attempt)) throw error;
      Atomics.wait(sleeper, 0, 0, delays[attempt]);
    }
  }
}
