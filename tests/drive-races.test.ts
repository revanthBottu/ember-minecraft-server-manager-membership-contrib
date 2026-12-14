import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DriveClient, type DriveCredentials } from '../src/main/cloud/drive';

let root:string; const clients:DriveClient[]=[];
beforeEach(async()=>{await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/drive-races-'));});
afterEach(async()=>{for(const client of clients.splice(0))client.shutdown();vi.restoreAllMocks();await fs.rm(root,{recursive:true,force:true});});
const clientId='audit-test.apps.googleusercontent.com';
const creds=():DriveCredentials=>({clientId,clientSecret:'fixture-secret',refreshToken:'fixture-refresh',accessToken:'fixture-access',expiresAt:Date.now()+3600_000});
const response=(value:unknown,status=200,headers:Record<string,string>={})=>new Response(JSON.stringify(value),{status,headers});
function deferred<T>(){let resolve!:(value:T)=>void;let reject!:(reason:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function setup(fetcher:typeof fetch,initial:DriveCredentials|undefined=creds(),openExternal:((url:string)=>Promise<void>)=async()=>{}){
  let stored:DriveCredentials|undefined=initial;const get=vi.fn(()=>stored?{...stored}:undefined);
  const client=new DriveClient({getCredentials:get,setCredentials:value=>{stored=value?{...value}:undefined;},fetch:fetcher,openExternal});clients.push(client);
  // This seam represents the encrypted store after another successful authorization. It never bypasses a production API.
  return{client,get,stored:()=>stored,replaceStoredForTest:(value:DriveCredentials)=>{stored={...value};}};
}
async function fixture(size=1024){const bytes=Buffer.alloc(size,41),target=path.join(root,'backup.zip');await fs.writeFile(target,bytes);return{bytes,file:{path:target,id:'backup-audit',serverId:'server-audit',serverName:'Audit server',createdAt:'2026-12-13T22:00:00.000Z'},remote:{id:'verified-file',size:String(size),md5Checksum:createHash('md5').update(bytes).digest('hex')}};}
const uri='https://www.googleapis.com/upload/drive/v3/files?upload_id=audit';
async function route(input:RequestInfo|URL,init?:RequestInit):Promise<Response>{
  const url=String(input),method=init?.method??'GET';
  if(url.endsWith('/revoke'))return response({});
  if(url.includes('/files?')&&method==='GET')return response({files:[]});
  if(url.includes('uploadType=resumable'))return response({},200,{Location:uri});
  if(url.includes('/files?fields=id')&&method==='POST')return response({id:String(init?.body).includes('backup-root')?'root-folder':'server-folder'});
  throw new Error(`Unexpected test route ${method} ${url}`);
}

describe('OAuth cancellation and connection ownership',()=>{
  it('closes its loopback listener on shutdown even when the browser opener never settles',async()=>{
    let auth:URL|undefined;const {client}=setup(vi.fn() as typeof fetch,{clientId},url=>{auth=new URL(url);return new Promise(()=>{});});
    const login=client.connect();const rejected=expect(login).rejects.toThrow('cancelled');await vi.waitFor(()=>expect(auth).toBeDefined());client.shutdown();await rejected;
    expect(client.status().connecting).toBe(false);await expect(fetch(auth!.searchParams.get('redirect_uri')!)).rejects.toThrow();
  });
  it('rejects malformed callback URLs and client changes without abandoning a valid pending login',async()=>{
    let auth:URL|undefined;const {client,stored}=setup(vi.fn(async(input:RequestInfo|URL)=>String(input).endsWith('/token')?response({access_token:'fixture-new-access',refresh_token:'fixture-new-refresh',expires_in:3600}):response({user:{}})) as typeof fetch,{clientId},async url=>{auth=new URL(url);});
    const login=client.connect();await vi.waitFor(()=>expect(auth).toBeDefined());const callback=new URL(auth!.searchParams.get('redirect_uri')!);
    const status=await new Promise<number|undefined>((resolve,reject)=>{const request=httpRequest({hostname:'127.0.0.1',port:callback.port,path:'http://[',method:'GET'},result=>{result.resume();result.on('end',()=>resolve(result.statusCode));});request.on('error',reject);request.end();});
    expect(status).toBe(400);expect(()=>client.configure('different.apps.googleusercontent.com')).toThrow('current Google sign-in');
    callback.search=new URLSearchParams({state:auth!.searchParams.get('state')!,code:'fixture-code'}).toString();expect((await fetch(callback)).status).toBe(200);await login;expect(stored()?.clientId).toBe(clientId);
  });
  it('waits for old-token revocation before starting another account authorization',async()=>{
    const revoke=deferred<Response>();let auth:URL|undefined;const {client}=setup(vi.fn(async()=>revoke.promise) as typeof fetch,creds(),async url=>{auth=new URL(url);});
    const disconnect=client.disconnect();const login=client.connect();const rejected=expect(login).rejects.toThrow('cancelled');
    await new Promise(resolve=>setTimeout(resolve,20));expect(auth).toBeUndefined();revoke.resolve(response({}));await disconnect;await vi.waitFor(()=>expect(auth).toBeDefined());client.shutdown();await rejected;
  });
  it('clears revoked offline credentials and exposes no Google error-description tokens',async()=>{
    const data=await fixture();const fetcher=vi.fn(async()=>response({error:'invalid_grant',error_description:'sensitive-provider-description'},400)) as typeof fetch;
    const {client,stored}=setup(fetcher,{...creds(),expiresAt:0});await expect(client.upload(data.file,()=>{})).rejects.toThrow('Reconnect Google Drive');
    expect(stored()).toEqual({clientId,clientSecret:'fixture-secret'});expect(client.status().connected).toBe(false);expect(JSON.stringify(client.status())).not.toContain('sensitive-provider-description');expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['success','invalid_grant'])('ignores an old %s refresh and preserves the new connection single-flight refresh',async outcome=>{
    const data=await fixture();const old=deferred<Response>(),fresh=deferred<Response>();let tokenCalls=0;
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{if(String(input).endsWith('/token'))return ++tokenCalls===1?old.promise:fresh.promise;if(String(input).includes('/files?'))return response({files:[data.remote]});return route(input,init);}) as typeof fetch;
    const state=setup(fetcher,{...creds(),expiresAt:0});const first=state.client.upload(data.file,()=>{});const rejected=expect(first).rejects.toThrow(/cancelled|revoked/);await vi.waitFor(()=>expect(tokenCalls).toBe(1));
    await state.client.disconnect();state.client.configure('second.apps.googleusercontent.com');state.replaceStoredForTest({...creds(),clientId:'second.apps.googleusercontent.com',refreshToken:'second-refresh',expiresAt:0});
    const second=state.client.upload(data.file,()=>{});await vi.waitFor(()=>expect(tokenCalls).toBe(2));old.resolve(outcome==='success'?response({access_token:'obsolete-access',expires_in:3600}):response({error:'invalid_grant'},400));await rejected;
    const reads=state.get.mock.calls.length;const third=state.client.upload(data.file,()=>{});await vi.waitFor(()=>expect(state.get.mock.calls.length).toBeGreaterThan(reads));expect(tokenCalls).toBe(2);
    fresh.resolve(response({access_token:'second-access',expires_in:3600}));await Promise.all([second,third]);expect(state.stored()).toMatchObject({clientId:'second.apps.googleusercontent.com',refreshToken:'second-refresh',accessToken:'second-access'});
  });
  it('cancels an old upload before hashing or HTTP after reconnect',async()=>{
    const data=await fixture();const release=deferred<void>(),entered=deferred<void>();const lstat=fs.lstat.bind(fs);vi.spyOn(fs,'lstat').mockImplementationOnce((async(...args:Parameters<typeof fs.lstat>)=>{entered.resolve();await release.promise;return lstat(...args);}) as typeof fs.lstat);
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>route(input,init)) as typeof fetch;const state=setup(fetcher);const upload=state.client.upload(data.file,()=>{});const rejected=expect(upload).rejects.toThrow('cancelled');await entered.promise;
    await state.client.disconnect();state.replaceStoredForTest({...creds(),accessToken:'different-access'});release.resolve();await rejected;expect(fetcher).toHaveBeenCalledTimes(1);expect(String(vi.mocked(fetcher).mock.calls[0][0])).toContain('/revoke');
  });
  it('never stores a folder from an old connection after a late response ignores abort',async()=>{
    const data=await fixture();const folder=deferred<Response>();let creating=false;
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{if(String(input).includes('/files?fields=id')&&String(init?.body).includes('backup-root')){creating=true;return folder.promise;}return route(input,init);}) as typeof fetch;
    const state=setup(fetcher);const upload=state.client.upload(data.file,()=>{});const rejected=expect(upload).rejects.toThrow('cancelled');await vi.waitFor(()=>expect(creating).toBe(true));
    await state.client.disconnect();state.replaceStoredForTest({...creds(),accessToken:'different-access'});const calls=vi.mocked(fetcher).mock.calls.length;folder.resolve(response({id:'old-account-folder'}));await rejected;
    expect(state.stored()?.folderId).toBeUndefined();expect(fetcher).toHaveBeenCalledTimes(calls);
  });
  it('cancels the prior account on reauthorization and rejects transfers while sign-in is pending',async()=>{
    const data=await fixture();const previous=deferred<Response>();let requested=false,auth:URL|undefined;const authorization:string[]=[];
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);if(url.endsWith('/token'))return response({access_token:'new-account-access',refresh_token:'new-account-refresh',expires_in:3600});
      if(url.includes('/about?'))return response({user:{emailAddress:'new@example.invalid'}});
      if(url.includes('/files?')){authorization.push(new Headers(init?.headers).get('authorization')!);if(!requested){requested=true;return previous.promise;}return response({files:[data.remote]});}
      return route(input,init);
    }) as typeof fetch;
    const state=setup(fetcher,creds(),async url=>{auth=new URL(url);});const upload=state.client.upload(data.file,()=>{});const rejected=expect(upload).rejects.toThrow('cancelled');await vi.waitFor(()=>expect(requested).toBe(true));
    const login=state.client.connect();await vi.waitFor(()=>expect(auth).toBeDefined());await expect(state.client.upload(data.file,()=>{})).rejects.toThrow('Finish Google sign-in');
    const callback=new URL(auth!.searchParams.get('redirect_uri')!);callback.search=new URLSearchParams({state:auth!.searchParams.get('state')!,code:'fixture-code'}).toString();await fetch(callback);await login;
    previous.resolve(response({files:[data.remote]}));await rejected;expect(state.stored()).toMatchObject({accessToken:'new-account-access',refreshToken:'new-account-refresh',email:'new@example.invalid'});
    await state.client.upload(data.file,()=>{});expect(authorization).toEqual(['Bearer fixture-access','Bearer new-account-access']);
  });
});

describe('resumable upload recovery',()=>{
  it('retains a quota error without masking it with a resume probe',async()=>{
    const data=await fixture();const puts:string[]=[];const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{if(String(input)===uri){puts.push(new Headers(init?.headers).get('content-range')!);return response({error:{errors:[{reason:'storageQuotaExceeded'}]}},403);}return route(input,init);}) as typeof fetch;
    const {client}=setup(fetcher);await expect(client.upload(data.file,()=>{})).rejects.toThrow('storage is full');expect(puts).toHaveLength(1);expect(await fs.readFile(data.file.path)).toEqual(data.bytes);
  });
  it.each([true,false])('probes a lost chunk response before resending; initial bytes acknowledged=%s',async accepted=>{
    const data=await fixture(9*1024*1024);let lost=false,received=0;const ranges:string[]=[],chunks:Buffer[]=[];
    const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{if(String(input)!==uri)return route(input,init);const headers=new Headers(init?.headers),range=headers.get('content-range')!;ranges.push(range);
      if(range.startsWith('bytes */'))return new Response(null,{status:308,headers:received?{Range:`bytes=0-${received-1}`}:{}});
      const match=range.match(/^bytes (\d+)-(\d+)\/(\d+)$/)!;expect(Number(match[1])).toBe(received);
      if(!lost){lost=true;if(accepted){const bytes=Buffer.from(init!.body as Uint8Array);chunks.push(bytes);received+=bytes.length;}throw new TypeError('simulated lost network response');}
      const bytes=Buffer.from(init!.body as Uint8Array);chunks.push(bytes);received+=bytes.length;return received===data.bytes.length?response(data.remote):new Response(null,{status:308,headers:{Range:`bytes=0-${received-1}`}});
    }) as typeof fetch;
    const {client}=setup(fetcher);expect((await client.upload(data.file,()=>{})).id).toBe(data.remote.id);expect(ranges[1]).toBe(`bytes */${data.bytes.length}`);expect(ranges).toHaveLength(accepted?3:4);expect(Buffer.concat(chunks)).toEqual(data.bytes);
  });
  it('retries Google user-rate-limit403 and still verifies the complete remote archive',async()=>{
    const data=await fixture();let attempts=0;const fetcher=vi.fn(async()=>++attempts===1?response({error:{errors:[{reason:'userRateLimitExceeded'}]}},403,{'Retry-After':'1'}):response({files:[data.remote]})) as typeof fetch;
    const {client}=setup(fetcher);expect((await client.upload(data.file,()=>{})).id).toBe(data.remote.id);expect(attempts).toBe(2);
  });
  it('reports an exhausted user-rate limit accurately while retaining the local archive',async()=>{
    const data=await fixture();const fetcher=vi.fn(async()=>response({error:{errors:[{reason:'userRateLimitExceeded'}]}},403,{'Retry-After':'1'})) as typeof fetch;
    const {client}=setup(fetcher);await expect(client.upload(data.file,()=>{})).rejects.toThrow('rate limiting');expect(fetcher).toHaveBeenCalledTimes(4);expect(await fs.readFile(data.file.path)).toEqual(data.bytes);
  });
  it('refreshes once after401 and keeps authorization on the official endpoint',async()=>{
    const data=await fixture();let requests=0,tokens=0;const authorization:string[]=[];const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{if(String(input).endsWith('/token')){tokens++;return response({access_token:'renewed-access',expires_in:3600});}authorization.push(new Headers(init?.headers).get('authorization')!);return ++requests===1?response({},401):response({files:[data.remote]});}) as typeof fetch;
    const {client}=setup(fetcher);await client.upload(data.file,()=>{});expect(tokens).toBe(1);expect(authorization).toEqual(['Bearer fixture-access','Bearer renewed-access']);
  });
});
