import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { DownloadManager, verifyFile, validateDownloadUrl } from '../src/main/runtime/downloads';
import type { DownloadTask } from '../src/shared/types';

let root: string; let server: http.Server | undefined;
beforeEach(async () => { root = path.resolve('.local', `download-test-${randomUUID()}`); await fs.mkdir(root, { recursive: true }); });
afterEach(async () => { vi.restoreAllMocks(); if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; } await fs.rm(root, { recursive: true, force: true }); });
async function serve(handler: http.RequestListener): Promise<string> { server = http.createServer(handler); await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/asset.jar`; }
const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
describe('verified downloads', () => {
  it.each(['http://cdn.modrinth.com/file', 'https://localhost/file', 'https://evil.example/file', 'https://cdn.modrinth.com.evil.example/file', 'https://secret@cdn.modrinth.com/file', 'https://cdn.modrinth.com:8443/file'])('rejects untrusted download URL %s', url => { expect(() => validateDownloadUrl(url)).toThrow(); });
  it('downloads once for concurrent callers and validates reusable cache', async () => {
    const data = Buffer.from('verified server binary'); let calls = 0; const url = await serve((_request, response) => { calls++; response.writeHead(200, { 'Content-Length': data.length }); response.end(data); });
    const events: DownloadTask[] = []; const manager = new DownloadManager({ root, emit: event => { if (event.type === 'download') events.push(event.data); }, allowHttpForTests: true });
    const base = { url, hashes: { sha256: hash(data) }, size: data.length };
    await Promise.all([manager.download({ ...base, destination: path.join(root, 'one.jar') }), manager.download({ ...base, destination: path.join(root, 'two.jar') })]);
    await manager.download({ ...base, destination: path.join(root, 'three.jar') }); expect(calls).toBe(1); expect(events.at(-1)?.status).toBe('complete'); expect(await fs.readFile(path.join(root, 'two.jar'))).toEqual(data);
  });
  it('retries a truncated transfer with Range and verifies final checksum', async () => {
    const data = Buffer.alloc(100_000, 'a'); let calls = 0; let resumed = false;
    const url = await serve((request, response) => {
      calls++; const offset = Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0); resumed ||= offset > 0;
      response.writeHead(offset ? 206 : 200, { 'Content-Length': data.length - offset, ...(offset ? { 'Content-Range': `bytes ${offset}-${data.length - 1}/${data.length}` } : {}), ETag: '"test-v1"' });
      if (calls === 1) { response.write(data.subarray(0, 20_000)); setTimeout(() => response.destroy(), 50); } else response.end(data.subarray(offset));
    });
    const manager = new DownloadManager({ root, emit: () => {}, allowHttpForTests: true }); const destination = path.join(root, 'resumed.jar');
    await manager.download({ url, destination, hashes: { sha256: hash(data) }, size: data.length }); expect(calls).toBe(2); expect(resumed).toBe(true); expect(await fs.readFile(destination)).toEqual(data);
  });
  it('rejects corrupted file integrity', async () => { const file = path.join(root, 'bad.jar'); await fs.writeFile(file, 'broken'); await expect(verifyFile(file, { sha256: hash(Buffer.from('correct')) })).rejects.toThrow(/checksum/); });
  it('cancels an active transfer without committing its destination', async () => {
    const data = Buffer.alloc(1_000_000, 'z'); let interval: ReturnType<typeof setInterval>;
    const url = await serve((_request, response) => { response.writeHead(200, { 'Content-Length': data.length }); interval = setInterval(() => response.write(data.subarray(0, 1000)), 10); response.on('close', () => clearInterval(interval)); });
    let manager: DownloadManager; manager = new DownloadManager({ root, allowHttpForTests: true, emit: event => { if (event.type === 'download' && event.data.status === 'downloading' && event.data.bytes > 0) manager.action(event.data.id, 'cancel'); } });
    const destination = path.join(root, 'cancelled.jar'); await expect(manager.download({ url, destination, size: data.length })).rejects.toThrow(/cancelled/); await expect(fs.stat(destination)).rejects.toThrow(); expect(manager.list()[0].status).toBe('cancelled');
  });
  it('pauses a transfer and resumes from verified partial bytes', async () => {
    const data=Buffer.alloc(80_000,'p'),offset=20_000;
    const requests:http.IncomingHttpHeaders[]=[];
    let firstClosed=false;
    const url=await serve((request,response)=>{
      requests.push(request.headers);
      const start=Number(request.headers.range?.match(/bytes=(\d+)-/)?.[1]??0);
      response.writeHead(start?206:200,{'Content-Length':data.length-start,ETag:'"pause-v1"',
        ...(start?{'Content-Range':`bytes ${start}-${data.length-1}/${data.length}`}:{})});
      if(requests.length===1){
        // Keep the connection open until the real transfer is paused. A progress
        // callback can otherwise run after the final chunk on a busy machine.
        response.once('close',()=>{firstClosed=true;});
        response.write(data.subarray(0,offset));
      }else response.end(data.subarray(start));
    });
    const manager=new DownloadManager({root,allowHttpForTests:true,emit:()=>{}});
    const destination=path.join(root,'paused.jar');
    const task=manager.download({url,destination,size:data.length,hashes:{sha256:hash(data)}});
    try {
      await vi.waitFor(async()=>{
        const cache=path.join(root,'cache','downloads');
        const partial=(await fs.readdir(cache)).find(file=>file.endsWith('.part'));
        expect(partial).toBeDefined();
        expect((await fs.stat(path.join(cache,partial!))).size).toBe(offset);
      },{timeout:10000});
      const id=manager.list()[0].id;
      manager.action(id,'pause');
      await vi.waitFor(()=>expect(firstClosed).toBe(true),{timeout:10000});
      expect(manager.list()[0].status).toBe('paused');
      expect(requests).toHaveLength(1);
      manager.action(id,'resume');
      await task;
      expect(requests).toHaveLength(2);
      expect(requests[1].range).toBe('bytes=20000-');
      expect(requests[1]['if-range']).toBe('"pause-v1"');
      expect((await fs.readFile(destination)).equals(data)).toBe(true);
    } finally { await manager.shutdown();await task.catch(()=>{}); }
  });
  it('honors rate-limit responses and recovers',async()=>{const data=Buffer.from('retry');let calls=0;const url=await serve((_request,response)=>{if(++calls===1){response.writeHead(429,{'Retry-After':'0'});response.end();}else response.end(data);});const manager=new DownloadManager({root,allowHttpForTests:true,emit:()=>{}});await manager.download({url,destination:path.join(root,'retry.jar'),hashes:{sha256:hash(data)}});expect(calls).toBe(2);});
  it('rejects downloads requested after shutdown without contacting the server', async () => {
    let requests = 0;
    const url = await serve((_request, response) => { requests++; response.end('unused'); });
    const manager = new DownloadManager({ root, allowHttpForTests: true, emit: () => {} });
    await manager.shutdown();
    await expect(manager.download({ url, destination: path.join(root, 'late.jar') })).rejects.toThrow(/shutting down/);
    expect(requests).toBe(0); expect(manager.list()).toEqual([]);
  });
  it('does not begin a transfer that was awaiting cache setup when shutdown started', async () => {
    let requests = 0, entered = false;
    const url = await serve((_request, response) => { requests++; response.end('unused'); });
    const manager = new DownloadManager({ root, allowHttpForTests: true, emit: () => {} });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, 'mkdir').mockImplementation((async (directory, options) => {
      if (directory === path.join(root, 'cache', 'downloads')) { entered = true; await gate; }
      return mkdir(directory, options as any);
    }) as typeof fs.mkdir);
    const destination = path.join(root, 'preflight.jar');
    const download = manager.download({ url, destination });
    const rejection = expect(download).rejects.toThrow(/shutting down/);
    await vi.waitFor(() => expect(entered).toBe(true));
    const shutdown = manager.shutdown(); release();
    await rejection; await shutdown;
    expect(requests).toBe(0); expect(manager.list()).toEqual([]);
    await expect(fs.stat(destination)).rejects.toThrow();
  });
  it('cancels a registered transfer awaiting partial-file inspection before opening a connection', async () => {
    let requests = 0, entered = false;
    const url = await serve((_request, response) => { requests++; response.end('unused'); });
    const manager = new DownloadManager({ root, allowHttpForTests: true, emit: () => {} });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const stat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation((async (file, options) => {
      if (String(file).endsWith('.part')) { entered = true; await gate; }
      return stat(file, options as any);
    }) as typeof fs.stat);
    const destination = path.join(root, 'pending.jar');
    const download = manager.download({ url, destination });
    const rejection = expect(download).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(entered).toBe(true));
    const shutdown = manager.shutdown(); release();
    await rejection; await shutdown;
    expect(requests).toBe(0); expect(manager.list()[0].status).toBe('cancelled');
    await expect(stat(destination)).rejects.toThrow();
  });
});
