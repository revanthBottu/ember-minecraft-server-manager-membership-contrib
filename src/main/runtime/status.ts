import net from 'node:net';

export interface MinecraftStatus { version?: { name: string; protocol: number }; players?: { online: number; max: number }; description?: unknown; }
function varInt(value: number): Buffer { const bytes: number[] = []; let remaining = value >>> 0; do { let byte = remaining & 0x7f; remaining >>>= 7; if (remaining) byte |= 0x80; bytes.push(byte); } while (remaining); return Buffer.from(bytes); }
function readVarInt(buffer: Buffer, start: number): { value: number; end: number } | undefined { let value = 0; for (let n = 0; n < 5; n++) { if (start + n >= buffer.length) return; const byte = buffer[start + n]; value |= (byte & 0x7f) << (7 * n); if (!(byte & 0x80)) return { value, end: start + n + 1 }; } throw new Error('Invalid Minecraft VarInt.'); }
function string(value: string): Buffer { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([varInt(bytes.length), bytes]); }
function packet(value: Buffer): Buffer { return Buffer.concat([varInt(value.length), value]); }
export async function portAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise(resolve => { const server = net.createServer(); server.once('error', () => resolve(false)); server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true))); });
}
export async function queryStatus(port: number, host = '127.0.0.1', timeout = 2500): Promise<MinecraftStatus> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Minecraft port.');
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }); let buffer = Buffer.alloc(0); let done = false;
    const finish = (error?: Error, result?: MinecraftStatus) => { if (done) return; done = true; socket.destroy(); if (error) reject(error); else resolve(result!); };
    socket.setTimeout(timeout, () => finish(new Error('Minecraft status request timed out.')));
    socket.on('error', error => finish(error)); socket.on('end', () => { if (!done) finish(new Error('Server ended its status response early.')); });
    socket.once('connect', () => { const portBytes = Buffer.alloc(2); portBytes.writeUInt16BE(port); const handshake = Buffer.concat([varInt(0), varInt(-1), string(host), portBytes, varInt(1)]); socket.write(Buffer.concat([packet(handshake), packet(varInt(0))])); });
    socket.on('data', data => {
      try {
        buffer = Buffer.concat([buffer, data]); if (buffer.length > 2 * 1024 * 1024) throw new Error('Minecraft status response exceeds size limit.');
        const frame = readVarInt(buffer, 0); if (!frame || buffer.length - frame.end < frame.value) return;
        if (frame.value < 0 || frame.value > 2 * 1024 * 1024) throw new Error('Invalid status frame size.');
        const id = readVarInt(buffer, frame.end); if (!id || id.value !== 0) throw new Error('Unexpected status packet.');
        const length = readVarInt(buffer, id.end); if (!length || length.value < 0 || length.end + length.value > frame.end + frame.value) throw new Error('Invalid status string length.');
        const result = JSON.parse(buffer.subarray(length.end, length.end + length.value).toString('utf8')) as MinecraftStatus;
        if (!result || typeof result !== 'object' || (!result.version && !result.players)) throw new Error('Invalid Minecraft status payload.');
        finish(undefined, result);
      } catch (error) { finish(error instanceof Error ? error : new Error('Invalid status response.')); }
    });
  });
}
