import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { queryStatus } from '../src/main/runtime/status';

// A disconnected socket permits deterministic fragmentation and timeout tests.
// runtime-concurrency.test.ts covers the handshake with real loopback children.
let socket: net.Socket;
beforeEach(() => {
  socket = new net.Socket();
  vi.spyOn(net, 'createConnection').mockReturnValue(socket);
});
afterEach(() => {
  socket.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function varint(n: number) {
  const bytes: number[] = [];
  do { const part = n & 127; n >>>= 7; bytes.push(n ? part | 128 : part); } while (n);
  return Buffer.from(bytes);
}
function packet(status: unknown) {
  const text = Buffer.from(JSON.stringify(status));
  const body = Buffer.concat([Buffer.from([0]), varint(text.length), text]);
  return Buffer.concat([varint(body.length), body]);
}
const version = { name: '1.18.2', protocol: 758 };
const players = { online: 0, max: 20 };

describe('Minecraft readiness status', () => {
  it('accepts an early version-only response across fragmented multibyte lengths', async () => {
    const reply = queryStatus(25565);
    const status = { version, description: 'Welcome '.repeat(35) };
    for (const byte of packet(status)) socket.emit('data', Buffer.from([byte]));
    await expect(reply).resolves.toEqual(status);
    expect(socket.destroyed).toBe(true);
  });
  it.each([
    [{ version, players: {} }, { version }],
    [{ version, players: null }, { version }],
    [{ version, players: { online: -1, max: 20 } }, { version }],
    [{ version: {}, players }, { players }],
    [{ players }, { players }],
    [{ version, players }, { version, players }],
  ])('only forwards well-formed status sections from %j', async (status, expected) => {
    const reply = queryStatus(25565);
    socket.emit('data', packet(status));
    await expect(reply).resolves.toEqual(expected);
  });
  it.each([
    { version: {}, players: {} },
    { version: '1.21.1' },
    { version: { name: '1.21.1', protocol: '767' } },
    { players: { online: true, max: 20 } },
    { players: { online: 0.5, max: 20 } },
    { players: { online: 0 } },
    { description: 'Starting' },
  ])('does not verify a placeholder or malformed response %j', async status => {
    const reply = queryStatus(25565);
    socket.emit('data', packet(status));
    await expect(reply).rejects.toThrow(/status payload/);
    expect(socket.destroyed).toBe(true);
  });
  it.each([
    { bytes: [0x82, 0x80, 0x80, 0x80, 0x10], message: /VarInt/ },
    { bytes: [1, 0], message: /frame size/ },
    { bytes: [...varint(2 ** 21 + 1)], message: /frame size/ },
    { bytes: [2, 1, 0], message: /status packet/ },
    { bytes: [3, 0, 2, 65], message: /string length/ },
    { bytes: [3, 0, 0, 65], message: /string length/ },
  ])('rejects invalid frame $bytes', async ({ bytes, message }) => {
    const reply = queryStatus(25565);
    socket.emit('data', Buffer.from(bytes));
    await expect(reply).rejects.toThrow(message);
  });
  it('does not allow a partial reply to extend the connection deadline', async () => {
    vi.useFakeTimers();
    const result = expect(queryStatus(25565, '127.0.0.1', 2500)).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(2400);
    socket.emit('data', Buffer.from([42, 0]));
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
