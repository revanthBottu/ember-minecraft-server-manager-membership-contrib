import net from 'node:net';

export interface MinecraftStatus { version?: { name: string; protocol: number }; players?: { online: number; max: number }; description?: unknown; }
function varInt(value: number): Buffer { const bytes: number[] = []; let remaining = value >>> 0; do { let byte = remaining & 0x7f; remaining >>>= 7; if (remaining) byte |= 0x80; bytes.push(byte); } while (remaining); return Buffer.from(bytes); }
function readVarInt(buffer: Buffer, start: number): { value: number; end: number } | undefined {
  let value = 0;
  for (let n = 0; n < 5; n++) {
    if (start + n >= buffer.length) return;
    const byte = buffer[start + n];
    if (n === 4 && (byte & 0xf0)) throw new Error('Invalid Minecraft VarInt.');
    value |= (byte & 0x7f) << (7 * n);
    if (!(byte & 0x80)) return { value, end: start + n + 1 };
  }
  throw new Error('Invalid Minecraft VarInt.');
}
function parseStatus(bytes: Buffer): MinecraftStatus {
  const status = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as MinecraftStatus;
  if (!status || typeof status !== 'object' || Array.isArray(status)) throw new Error('Invalid Minecraft status payload.');
  // A freshly started server can publish its version before player counts.
  // Only forward complete sections, never placeholder objects as telemetry.
  const { version, players } = status;
  if (!version || typeof version.name !== 'string' || !Number.isSafeInteger(version.protocol)) delete status.version;
  if (!players || !Number.isSafeInteger(players.online) || players.online < 0 || !Number.isSafeInteger(players.max)) delete status.players;
  if (!status.version && !status.players) throw new Error('Invalid Minecraft status payload.');
  return status;
}
function string(value: string): Buffer { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([varInt(bytes.length), bytes]); }
function packet(value: Buffer): Buffer { return Buffer.concat([varInt(value.length), value]); }
export async function portAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => { const server = net.createServer(); server.once('error', () => resolve(false)); server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true))); });
}
export async function queryStatus(port: number, host = '127.0.0.1', timeout = 2500): Promise<MinecraftStatus> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Minecraft port.');
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }); let buffer = Buffer.alloc(0); let done = false;
    // A wall-clock deadline also covers a stalled connection or a partial
    // reply that keeps the socket's idle timer alive indefinitely.
    const deadline = setTimeout(() => finish(new Error('Minecraft status request timed out.')), timeout);
    const finish = (error?: Error, result?: MinecraftStatus) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      socket.destroy();
      if (error) reject(error); else resolve(result!);
    };
    socket.on('error', error => finish(error)); socket.on('end', () => { if (!done) finish(new Error('Server ended its status response early.')); });
    socket.once('connect', () => { const portBytes = Buffer.alloc(2); portBytes.writeUInt16BE(port); const handshake = Buffer.concat([varInt(0), varInt(-1), string(host), portBytes, varInt(1)]); socket.write(Buffer.concat([packet(handshake), packet(varInt(0))])); });
    socket.on('data', data => {
      try {
        buffer = Buffer.concat([buffer, data]); if (buffer.length > 2 * 1024 * 1024) throw new Error('Minecraft status response exceeds size limit.');
        const frame = readVarInt(buffer, 0); if (!frame) return;
        if (frame.value < 2 || frame.value > 2 * 1024 * 1024) throw new Error('Invalid status frame size.');
        if (buffer.length - frame.end < frame.value) return;
        const id = readVarInt(buffer, frame.end); if (!id || id.value !== 0) throw new Error('Unexpected status packet.');
        const length = readVarInt(buffer, id.end);
        if (!length || length.value < 0 || length.end + length.value !== frame.end + frame.value) throw new Error('Invalid status string length.');
        finish(undefined, parseStatus(buffer.subarray(length.end, length.end + length.value)));
      } catch (error) { finish(error instanceof Error ? error : new Error('Invalid status response.')); }
    });
  });
}
