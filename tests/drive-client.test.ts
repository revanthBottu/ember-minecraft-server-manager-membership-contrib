import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DriveClient,type DriveCredentials} from '../src/main/cloud/drive';

let root:string;const clients:DriveClient[]=[];
beforeEach(async()=>{await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/drive-'));});
afterEach(async()=>{for(const client of clients.splice(0))client.shutdown();await fs.rm(root,{recursive:true,force:true});});
const clientId='123-test.apps.googleusercontent.com';
const credentials=():DriveCredentials=>({clientId,clientSecret:'test-client-secret',accessToken:'test-access-token',refreshToken:'test-refresh-token',expiresAt:Date.now()+3600_000});
const response=(body:unknown,status=200,headers:Record<string,string>={})=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json',...headers}});
function setup(fetcher:typeof fetch,initial:DriveCredentials|undefined=credentials(),openExternal:((url:string)=>Promise<void>)=async()=>{}){
  let stored:DriveCredentials|undefined=initial;const client=new DriveClient({getCredentials:()=>stored?{...stored}:undefined,setCredentials:value=>{stored=value?{...value}:undefined;},fetch:fetcher,openExternal});clients.push(client);return{client,stored:()=>stored};
}
async function fixture(size=1024){const bytes=Buffer.alloc(size,42),file=path.join(root,'backup.zip');await fs.writeFile(file,bytes);return{bytes,file:{path:file,id:'backup-1',serverId:'server-1',serverName:'Test server',createdAt:'2026-12-13T22:00:00.000Z'},remote:{id:'remote-1',size:String(size),md5Checksum:createHash('md5').update(bytes).digest('hex')}};}
function driveFetch(remote:unknown,options:{existing?:boolean;location?:string;range?:string;quota?:boolean}={}) {
  const calls:{url:string;method:string;headers:Headers;body:unknown}[]=[];let received=0;
  const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(input),method=init?.method??'GET',headers=new Headers(init?.headers);calls.push({url,method,headers,body:init?.body});
    if(url==='https://oauth2.googleapis.com/token')return response({access_token:'refreshed-access',expires_in:3600,scope:'https://www.googleapis.com/auth/drive.file'});
    if(url.includes('/files?')&&method==='GET')return response({files:options.existing&&new URL(url).searchParams.get('q')?.includes('emberBackupId')?[remote]:[]});
    if(url.includes('uploadType=resumable')&&method==='POST')return response({},200,{Location:options.location??'https://www.googleapis.com/upload/drive/v3/files?upload_id=session'});
    if(url.includes('/files?fields=id')&&method==='POST')return response({id:String(init?.body).includes('backup-root')?'root-folder':'server-folder'});
    if(url.includes('upload_id=session')&&method==='PUT'){
      if(options.quota)return response({error:{errors:[{reason:'storageQuotaExceeded'}]}},403);
      const range=headers.get('content-range')!;const match=range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);if(!match)throw new Error('Unexpected probe in this fixture');
      expect(Number(match[1])).toBe(received);received+=Number(headers.get('content-length'));
      return received===Number(match[3])?response(remote):new Response(null,{status:308,headers:{Range:options.range??`bytes=0-${received-1}`}});
    }
    throw new Error(`Unexpected fixture route: ${method} ${url}`);
  }) as typeof fetch;
  return{fetcher,calls};
}
describe('verified upload retention',()=>{
  const receipts=Array.from({length:7},(_,i)=>({
    fileId:'file-'+i,backupId:'backup-'+i,serverId:'test',parentId:'folder',
    bytes:32+i,md5:createHash('md5').update('contents'+i).digest('hex'),
    createdAt:new Date(Date.UTC(2026,0,i+1)).toISOString(),
  }));
  function retention(change:(file:any,index:number)=>Response=(file)=>response(file,200,{etag:'version'})){
    const moved:string[]=[];
    const client=setup(async(url,init)=>{
      const endpoint=new URL(String(url));
      if(endpoint.hostname==='oauth2.googleapis.com'&&endpoint.pathname==='/revoke')return response({});
      if(endpoint.pathname.endsWith('/files'))return response({files:[{id:'folder'}]});
      const id=endpoint.pathname.split('/').at(-1)!;
      const index=receipts.findIndex(x=>x.fileId===id);
      expect(index).toBeGreaterThanOrEqual(0);
      const r=receipts[index];
      if(init?.method==='PATCH'){
        expect(JSON.parse(String(init.body))).toEqual({trashed:true});
        expect(new Headers(init.headers).get('if-match')).toBe('version');
        moved.push(id);
        return response({id,trashed:true});
      }
      expect(init?.method??'GET').toBe('GET');
      return change({id,parents:[r.parentId],trashed:false,mimeType:'application/zip',
        appProperties:{emberBackupId:r.backupId,emberServerId:r.serverId,emberCreatedAt:r.createdAt},
        size:String(r.bytes),md5Checksum:r.md5},index);
    },{...credentials(),folderId:'root'}).client;
    return {client,moved};
  }
  it('keeps five records even when the newest upload has a backdated clock',async()=>{
    const {client,moved}=retention();
    const result=await client.prune(receipts[0],[...receipts,receipts[3],{...receipts[4],fileId:'foreign',serverId:'other'}]);
    expect(result).toEqual(['backup-2','backup-1']);
    expect(moved).toEqual(['file-2','file-1']);
  });
  it.each(['moved','altered','missing','wrong owner','detached'])('does not count a %s item among the five safe copies',async mode=>{
    const {client,moved}=retention((file,index)=>{
      if(index===4){
        if(mode==='moved')file.parents=['elsewhere'];
        if(mode==='altered')file.md5Checksum='unknown';
        if(mode==='missing')return response({},404);
        if(mode==='wrong owner')file.appProperties.emberServerId='other';
        if(mode==='detached')delete file.appProperties;
      }
      return response(file,200,{etag:'version'});
    });
    expect(await client.prune(receipts[6],receipts)).toEqual(['backup-0']);
    expect(moved).toEqual(['file-0']);
  });
  it('never trashes anything if the new upload cannot be verified again',async()=>{
    const {client,moved}=retention(file=>response({...file,trashed:true}));
    await expect(client.prune(receipts[6],receipts)).rejects.toThrow('newest Drive backup');
    expect(moved).toEqual([]);
  });
  it('stops cleanup on disconnect',async()=>{
    const {client,moved}=retention((file,index)=>{
      if(!index)void client.disconnect();
      return response(file,200,{etag:'version'});
    });
    await expect(client.prune(receipts[6],receipts.slice(0,5))).rejects.toThrow();
    expect(moved).toEqual([]);
  });
});
describe('Google OAuth desktop flow',()=>{
  it('validates client setup and never returns client secrets or tokens in status',()=>{
    const {client}=setup(vi.fn() as typeof fetch);expect(()=>client.configure('invalid')).toThrow('Desktop');
    client.configure(clientId,'another-secret');const status=JSON.stringify(client.status());
    for(const secret of ['another-secret','test-access-token','test-refresh-token'])expect(status).not.toContain(secret);
    expect(client.status()).toMatchObject({configured:true,connected:true,clientId});
  });
  it('uses loopback, state and S256 PKCE and stores offline authorization only after a valid callback',async()=>{
    let auth:URL|undefined;let tokenBody:URLSearchParams|undefined;
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input).endsWith('/token')){tokenBody=new URLSearchParams(String(init?.body));return response({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600,scope:'https://www.googleapis.com/auth/drive.file'});}
      if(String(input).includes('/about?'))return response({user:{emailAddress:'test@example.invalid',displayName:'Test Account'}});
      throw new Error('Unexpected OAuth fixture route');
    }) as typeof fetch;
    const {client,stored}=setup(fetcher,{clientId,clientSecret:'client-secret'},async url=>{auth=new URL(url);});
    const connecting=client.connect();await vi.waitFor(()=>expect(auth).toBeDefined());
    expect(auth!.hostname).toBe('accounts.google.com');expect(auth!.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    const callback=new URL(auth!.searchParams.get('redirect_uri')!);expect(callback.hostname).toBe('127.0.0.1');
    callback.search=new URLSearchParams({state:'wrong',code:'test-code'}).toString();expect((await fetch(callback)).status).toBe(400);expect(stored()?.refreshToken).toBeUndefined();
    callback.search=new URLSearchParams({state:auth!.searchParams.get('state')!,code:'test-code'}).toString();expect((await fetch(callback)).status).toBe(200);
    await connecting;
    expect(createHash('sha256').update(tokenBody!.get('code_verifier')!).digest('base64url')).toBe(auth!.searchParams.get('code_challenge'));
    expect(auth!.searchParams.get('code_challenge_method')).toBe('S256');expect(tokenBody!.get('redirect_uri')).toBe(auth!.searchParams.get('redirect_uri'));
    expect(stored()).toMatchObject({refreshToken:'new-refresh',email:'test@example.invalid'});
    expect(JSON.stringify(client.status())).not.toMatch(/new-refresh|new-access|client-secret/);
  });
  it('cancels pending sign-in when disconnected and closes its callback listener',async()=>{
    let auth:URL|undefined;const {client}=setup(vi.fn() as typeof fetch,{clientId},async url=>{auth=new URL(url);});
    const login=client.connect();const rejection=expect(login).rejects.toThrow('cancelled');
    await vi.waitFor(()=>expect(auth).toBeDefined());await client.disconnect();await rejection;
    expect(client.status()).toMatchObject({connected:false,connecting:false});
    await expect(fetch(auth!.searchParams.get('redirect_uri')!)).rejects.toThrow();
  });
  it('clears local tokens even when remote revocation is offline',async()=>{
    const {client,stored}=setup(vi.fn(async()=>{throw new Error('offline');}) as typeof fetch);
    await client.disconnect();expect(stored()).toEqual({clientId,clientSecret:'test-client-secret'});expect(client.status().connected).toBe(false);
  });
});
describe('verified resumable Drive uploads',()=>{
  it('uploads multiple chunks with exact ranges and validates remote size and MD5',async()=>{
    const data=await fixture(9*1024*1024);const network=driveFetch(data.remote);const {client}=setup(network.fetcher);const progress:number[]=[];
    const remote=await client.upload(data.file,bytes=>progress.push(bytes));expect(remote.id).toBe('remote-1');
    const chunks=network.calls.filter(call=>call.method==='PUT');expect(chunks).toHaveLength(2);
    expect(chunks[0].headers.get('content-range')).toBe(`bytes 0-8388607/${data.bytes.length}`);
    expect(chunks[1].headers.get('content-range')).toBe(`bytes 8388608-${data.bytes.length-1}/${data.bytes.length}`);
    expect(progress.at(-1)).toBe(data.bytes.length);expect(await fs.readFile(data.file.path)).toEqual(data.bytes);
  });
  it('deduplicates a previously completed backup after an interrupted acknowledgement',async()=>{
    const data=await fixture();const network=driveFetch(data.remote,{existing:true});const {client}=setup(network.fetcher);
    expect((await client.upload(data.file,()=>{})).id).toBe('remote-1');expect(network.calls).toHaveLength(1);expect(network.calls[0].method).toBe('GET');
  });
  it('refreshes an expired token without losing the offline refresh token',async()=>{
    const data=await fixture();const network=driveFetch(data.remote,{existing:true});const {client,stored}=setup(network.fetcher,{...credentials(),expiresAt:0});
    await client.upload(data.file,()=>{});expect(stored()?.accessToken).toBe('refreshed-access');expect(stored()?.refreshToken).toBe('test-refresh-token');
    expect(network.calls.filter(c=>c.url.endsWith('/token'))).toHaveLength(1);
    expect(network.calls.find(c=>c.method==='GET')?.headers.get('authorization')).toBe('Bearer refreshed-access');
  });
  it('retains the local archive when the Drive checksum is wrong',async()=>{
    const data=await fixture();const network=driveFetch({...data.remote,md5Checksum:'bad'});const {client}=setup(network.fetcher);
    await expect(client.upload(data.file,()=>{})).rejects.toThrow('verification failed');expect(await fs.readFile(data.file.path)).toEqual(data.bytes);
  });
  it('rejects a resumable-session redirect outside Google without sending credentials there',async()=>{
    const data=await fixture();const network=driveFetch(data.remote,{location:'https://evil.example/upload'});const {client}=setup(network.fetcher);
    await expect(client.upload(data.file,()=>{})).rejects.toThrow('invalid upload endpoint');expect(network.calls.some(c=>c.url.includes('evil.example'))).toBe(false);
  });
  it('rejects invalid acknowledged ranges instead of skipping archive bytes',async()=>{
    const data=await fixture(9*1024*1024);const network=driveFetch(data.remote,{range:'bytes=0-999999999'});const {client}=setup(network.fetcher);
    await expect(client.upload(data.file,()=>{})).rejects.toThrow('expected upload range');
  });
  it('refuses new work after shutdown without making HTTP requests',async()=>{
    const data=await fixture();const network=driveFetch(data.remote);const {client}=setup(network.fetcher);client.shutdown();
    await expect(client.upload(data.file,()=>{})).rejects.toThrow('cancelled');expect(network.calls).toHaveLength(0);
  });
});
