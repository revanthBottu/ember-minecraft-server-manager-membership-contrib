import {createServer} from 'node:http';
import {createHash, randomBytes} from 'node:crypto';
import {promises as fs, createReadStream} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import type {DriveStatus} from '../../shared/types';
import {DRIVE_FOLDER_RETENTION} from './drive-folder';

export interface DriveCredentials {
  clientId:string; clientSecret?:string; accessToken?:string; refreshToken?:string;
  expiresAt?:number; email?:string; displayName?:string; folderId?:string;
}
interface Options {
  getCredentials():DriveCredentials|undefined;
  setCredentials(value:DriveCredentials|undefined):void;
  openExternal(url:string):Promise<void>;
  fetch?:typeof fetch;
  now?:()=>number;
}
interface DriveFile {id:string;size?:string;md5Checksum?:string;webViewLink?:string;parents?:string[];}
export interface DriveApiReceipt {
  serverId:string; backupId:string; createdAt:string; fileId:string;
  parentId:string; bytes:number; md5:string;
}
interface Operation {generation:number;signal:AbortSignal;}
class OAuthGrantError extends Error {}
class DriveRequestError extends Error {constructor(message:string,readonly recoverable=false,readonly status?:number){super(message);}}
const SCOPE='https://www.googleapis.com/auth/drive.file';
const CLIENT=/^[a-zA-Z0-9_.-]+\.apps\.googleusercontent\.com$/;
const API='https://www.googleapis.com/drive/v3';
const UPLOAD='https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,md5Checksum,webViewLink';
const quote=(value:string)=>value.replaceAll('\\','\\\\').replaceAll("'","\\'");
const expiry=(data:Record<string,unknown>,now:number)=>now+Math.min(86400,Math.max(1,Number(data.expires_in)||3600))*1000;
async function json(response:Response):Promise<any> {
  const reader=response.body?.getReader();if(!reader)return {};
  const chunks:Uint8Array[]=[];let size=0;
  try {for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>1024*1024)throw new Error('Google returned an oversized response.');chunks.push(part.value);}}
  finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new Error('Google returned invalid response data.');}
}
function validApiUrl(value:string):string {
  const url=new URL(value);
  if(url.protocol!=='https:'||url.hostname!=='www.googleapis.com'||url.username||url.password||url.port||!/^\/(?:upload\/)?drive\/v3\//.test(url.pathname))throw new Error('Google Drive returned an invalid upload endpoint.');
  return url.href;
}
function message(status:number,reason?:string):string {
  if(reason==='storageQuotaExceeded')return 'Google Drive storage is full. Free storage and retry; your local backup is retained.';
  if(reason==='accessNotConfigured'||reason==='serviceDisabled')return 'Enable the Google Drive API for this OAuth client’s Google Cloud project.';
  if(status===401)return 'Google authorization expired. Reconnect Google Drive.';
  if(status===429||reason==='rateLimitExceeded'||reason==='userRateLimitExceeded')return 'Google Drive is rate limiting uploads. Ember will retry.';
  if(status===403)return 'Google Drive denied access. Check the account permissions and available storage.';
  return `Google Drive request failed (HTTP ${status}). Your local backup is retained.`;
}
export class DriveClient {
  private readonly fetcher:typeof fetch;
  private readonly now:()=>number;
  private controller=new AbortController();
  private generation=0;
  private closing=false;
  private connecting=false;
  private refresh?:Promise<string>;
  private revoking?:Promise<void>;
  private error?:string;
  constructor(private options:Options){this.fetcher=options.fetch??fetch;this.now=options.now??Date.now;}
  status():Omit<DriveStatus,'backups'> {
    const c=this.options.getCredentials();
    return {configured:!!c?.clientId,connected:!!c?.refreshToken,connecting:this.connecting,clientId:c?.clientId,email:c?.email,displayName:c?.displayName,folderUrl:c?.folderId?`https://drive.google.com/drive/folders/${encodeURIComponent(c.folderId)}`:undefined,error:this.error};
  }
  configure(clientId:string,clientSecret?:string) {
    if(this.closing)throw new Error('Application is shutting down.');
    if(this.connecting)throw new Error('Finish or cancel the current Google sign-in before changing its client.');
    clientId=clientId.trim();if(!CLIENT.test(clientId)||clientId.length>300)throw new Error('Use the client ID from a Google OAuth Desktop app.');
    if(clientSecret&&(/[\r\n\0]/.test(clientSecret)||clientSecret.length>500))throw new Error('Invalid Google OAuth client secret.');
    const prior=this.options.getCredentials();
    if(prior?.refreshToken&&prior.clientId!==clientId)throw new Error('Disconnect Google Drive before changing the OAuth client.');
    const next={...((prior?.clientId===clientId)?prior:{}),clientId,clientSecret:clientSecret?.trim()||(prior?.clientId===clientId?prior.clientSecret:undefined)};
    this.options.setCredentials(next);
    if(prior?.clientId!==next.clientId||prior?.clientSecret!==next.clientSecret)this.cancelOperations();
    this.error=undefined;
  }
  private cancelOperations(){this.generation++;this.controller.abort();this.controller=new AbortController();this.refresh=undefined;}
  private operation():Operation {const operation={generation:this.generation,signal:this.controller.signal};this.check(operation);return operation;}
  private check(operation:Operation){if(this.closing||operation.signal.aborted||operation.generation!==this.generation)throw new Error('Google Drive transfer was cancelled.');}
  private async tokenRequest(values:Record<string,string>,signal:AbortSignal):Promise<Record<string,unknown>> {
    const response=await this.fetcher('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(values),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    const data=await json(response);
    if(!response.ok){if(data.error==='invalid_grant')throw new OAuthGrantError('Google authorization expired or was revoked. Reconnect Google Drive.');throw new Error(`Google OAuth could not authorize this Desktop client (HTTP ${response.status}). Check its client ID, secret, and Google Cloud configuration.`);}
    if(typeof data.access_token!=='string'||!data.access_token)throw new Error('Google did not return an access token.');
    if(typeof data.scope==='string'&&!data.scope.split(' ').includes(SCOPE))throw new Error('Google Drive file permission was not granted. Reconnect and allow backup access.');
    return data;
  }
  async connect():Promise<void> {
    if(this.revoking)await this.revoking;
    if(this.closing)throw new Error('Application is shutting down.');
    if(this.connecting)throw new Error('A Google sign-in is already in progress.');
    const credentials=this.options.getCredentials();if(!credentials?.clientId)throw new Error('Configure a Google OAuth Desktop client first.');
    // Reauthorization can choose a different Google account without an explicit disconnect.
    this.cancelOperations();
    const operation=this.operation(),{generation,signal}=operation;
    const state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url');
    const challenge=createHash('sha256').update(verifier).digest('base64url');
    this.connecting=true;this.error=undefined;
    const server=createServer();server.requestTimeout=10000;server.headersTimeout=10000;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let abortListener:(()=>void)|undefined;
    try {
      await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
      if(signal.aborted)throw new Error('Google sign-in was cancelled.');
      const address=server.address();if(!address||typeof address==='string')throw new Error('Could not open the local Google sign-in callback.');
      const redirect=`http://127.0.0.1:${address.port}/oauth2callback`;
      const codePromise=new Promise<string>((resolve,reject)=>{
        const abort=()=>reject(new Error('Google sign-in was cancelled.'));
        abortListener=abort;
        signal.addEventListener('abort',abort,{once:true});
        timer=setTimeout(()=>reject(new Error('Google sign-in timed out. Try connecting again.')),5*60_000);
        server.on('request',(req,res)=>{
          res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'none'");
          let callback:URL;try{callback=new URL(req.url??'/',redirect);}catch{res.writeHead(400);res.end('Invalid sign-in callback.');return;}
          if(req.method!=='GET'||callback.pathname!=='/oauth2callback'||callback.searchParams.get('state')!==state){res.writeHead(400);res.end('This sign-in callback is not valid. Return to Ember.');return;}
          signal.removeEventListener('abort',abort);
          if(callback.searchParams.has('error')){res.end('<title>Ember</title>Google connection was not completed. You can close this tab.');reject(new Error('Google connection was cancelled or denied.'));return;}
          const code=callback.searchParams.get('code');if(!code||code.length>8192){res.writeHead(400);res.end('Missing authorization code.');reject(new Error('Google did not return an authorization code.'));return;}
          res.end('<title>Ember</title>Google sign-in received. Return to Ember to finish connecting. You can close this tab.');resolve(code);
        });
      });
      // A cancellation rejection must be handled even if opening the browser itself fails.
      void codePromise.catch(()=>{});
      const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search=new URLSearchParams({client_id:credentials.clientId,redirect_uri:redirect,response_type:'code',scope:SCOPE,access_type:'offline',prompt:'consent',state,code_challenge:challenge,code_challenge_method:'S256'}).toString();
      // Cancellation must close the loopback listener even if opening the browser stalls.
      await Promise.race([this.options.openExternal(url.href),codePromise.then(()=>undefined)]);
      const code=await codePromise;
      const data=await this.tokenRequest({client_id:credentials.clientId,...(credentials.clientSecret?{client_secret:credentials.clientSecret}:{}),code,code_verifier:verifier,redirect_uri:redirect,grant_type:'authorization_code'},signal);
      if(generation!==this.generation||signal.aborted)throw new Error('Google sign-in was cancelled.');
      if(typeof data.refresh_token!=='string'||!data.refresh_token)throw new Error('Google did not grant offline backup access. Reconnect Google Drive.');
      this.options.setCredentials({...credentials,accessToken:String(data.access_token),refreshToken:data.refresh_token,expiresAt:expiry(data,this.now()),folderId:undefined,email:undefined,displayName:undefined});
      const about=await json(await this.request(`${API}/about?fields=user(emailAddress,displayName)`,{},false,operation));
      const current=this.options.getCredentials();
      this.check(operation);
      if(current)this.options.setCredentials({...current,email:typeof about.user?.emailAddress==='string'?about.user.emailAddress:undefined,displayName:typeof about.user?.displayName==='string'?about.user.displayName:undefined});
    } catch(error) {const message=signal.aborted?'Google sign-in was cancelled.':(error as Error).message;if(generation===this.generation)this.error=message;throw new Error(message);}
    finally {if(timer)clearTimeout(timer);if(abortListener)signal.removeEventListener('abort',abortListener);server.closeAllConnections();server.close();this.connecting=false;}
  }
  async disconnect():Promise<void> {
    const prior=this.options.getCredentials();this.cancelOperations();
    if(prior)this.options.setCredentials({clientId:prior.clientId,clientSecret:prior.clientSecret});
    this.error=undefined;
    if(prior?.refreshToken){const revoking=this.fetcher('https://oauth2.googleapis.com/revoke',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:prior.refreshToken}),signal:AbortSignal.timeout(5000),redirect:'error'}).then(async r=>{await r.body?.cancel();}).catch(()=>{});this.revoking=revoking;try{await revoking;}finally{if(this.revoking===revoking)this.revoking=undefined;}}
    else if(this.revoking)await this.revoking;
  }
  shutdown(){this.closing=true;this.generation++;this.controller.abort();}
  private async accessToken(force=false,operation=this.operation()):Promise<string> {
    this.check(operation);
    const c=this.options.getCredentials();if(!c?.refreshToken)throw new Error('Connect Google Drive before uploading backups.');
    if(!force&&c.accessToken&&(c.expiresAt??0)>this.now()+60000)return c.accessToken;
    if(this.refresh)return this.refresh;
    const refresh=(async()=>{
      try{
        const data=await this.tokenRequest({client_id:c.clientId,...(c.clientSecret?{client_secret:c.clientSecret}:{}),refresh_token:c.refreshToken!,grant_type:'refresh_token'},operation.signal);
        this.check(operation);
        const current=this.options.getCredentials();if(!current?.refreshToken)throw new Error('Google Drive was disconnected.');
        this.options.setCredentials({...current,accessToken:String(data.access_token),refreshToken:typeof data.refresh_token==='string'?data.refresh_token:current.refreshToken,expiresAt:expiry(data,this.now())});
        return String(data.access_token);
      }catch(error){
        if(error instanceof OAuthGrantError&&operation.generation===this.generation&&!operation.signal.aborted){
          const current=this.options.getCredentials();
          if(current&&current.refreshToken===c.refreshToken){this.options.setCredentials({clientId:current.clientId,clientSecret:current.clientSecret});this.cancelOperations();this.error=error.message;}
        }
        throw error;
      }
    })();
    this.refresh=refresh;
    try{return await refresh;}finally{if(this.refresh===refresh)this.refresh=undefined;}
  }
  private async request(url:string,init:RequestInit={},allow308=false,operation=this.operation()):Promise<Response> {
    validApiUrl(url);const {signal}=operation;let refreshed=false;const chunk=allow308&&init.method==='PUT'&&!!init.body;
    for(let attempt=0;attempt<4;attempt++){
      this.check(operation);
      const token=await this.accessToken(false,operation);this.check(operation);
      let response:Response;
      try {response=await this.fetcher(url,{...init,headers:{...Object.fromEntries(new Headers(init.headers)),Authorization:`Bearer ${token}`},redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(90000)])});}
      catch(error){this.check(operation);if(chunk||attempt===3)throw new DriveRequestError('Could not reach Google Drive. Your local backup is retained.',true);await delay(500*2**attempt,undefined,{signal});continue;}
      try{this.check(operation);}catch(error){await response.body?.cancel();throw error;}
      if(response.status===401&&!refreshed){await response.body?.cancel();await this.accessToken(true,operation);refreshed=true;continue;}
      if(response.ok||(allow308&&response.status===308))return response;
      const data=await json(response).catch(()=>({}));this.check(operation);const reason=data.error?.errors?.[0]?.reason;
      const retryable=response.status===429||response.status>=500||response.status===403&&['rateLimitExceeded','userRateLimitExceeded'].includes(reason);
      if(retryable&&!chunk&&attempt<3){const seconds=Math.min(30,Math.max(1,Number(response.headers.get('retry-after'))||2**attempt));await delay(seconds*1000,undefined,{signal});continue;}
      throw new DriveRequestError(message(response.status,reason),retryable,response.status);
    }
    throw new Error('Google Drive could not complete the request. Your local backup is retained.');
  }
  private async find(query:string,operation:Operation):Promise<DriveFile[]> {
    const params=new URLSearchParams({q:`trashed = false and (${query})`,fields:'files(id,size,md5Checksum,webViewLink,parents)',pageSize:'100',spaces:'drive'});
    const data=await json(await this.request(`${API}/files?${params}`,{},false,operation));this.check(operation);return Array.isArray(data.files)?data.files:[];
  }
  private async folder(serverId:string,serverName:string,operation:Operation):Promise<string> {
    this.check(operation);
    let c=this.options.getCredentials();if(!c?.refreshToken)throw new Error('Connect Google Drive first.');
    let root=c.folderId;
    if(!root){
      const found=await this.find("mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='emberRole' and value='backup-root' }",operation);
      root=found[0]?.id;
      if(!root){const created=await json(await this.request(`${API}/files?fields=id`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Ember Backups',mimeType:'application/vnd.google-apps.folder',appProperties:{emberRole:'backup-root'}})},false,operation));this.check(operation);root=created.id;}
      if(typeof root!=='string'||!root)throw new Error('Google Drive did not return a backup folder.');
      c=this.options.getCredentials();if(!c?.refreshToken)throw new Error('Google Drive was disconnected.');this.options.setCredentials({...c,folderId:root});
    }
    const found=await this.find(`'${quote(root)}' in parents and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='emberServerId' and value='${quote(serverId)}' }`,operation);
    if(found[0]?.id)return found[0].id;
    const created=await json(await this.request(`${API}/files?fields=id`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:`${serverName} (${serverId.slice(0,8)})`,mimeType:'application/vnd.google-apps.folder',parents:[root],appProperties:{emberServerId:serverId}})},false,operation));this.check(operation);
    if(typeof created.id!=='string'||!created.id)throw new Error('Google Drive did not return a server backup folder.');return created.id;
  }
  /** Only retire uploads we recorded locally and can still verify in this server's folder. */
  async prune(latest:DriveApiReceipt, receipts:DriveApiReceipt[]):Promise<string[]> {
    const operation=this.operation();
    const byFile=new Map<string,DriveApiReceipt>();
    const byBackup=new Set<string>();
    for(const r of [latest,...receipts]) {
      if(r.serverId!==latest.serverId||r.parentId!==latest.parentId||!Number.isFinite(Date.parse(r.createdAt))
        ||!/^[\w-]+$/.test(r.fileId)||byFile.has(r.fileId)||byBackup.has(r.backupId))continue;
      byFile.set(r.fileId,r);
      byBackup.add(r.backupId);
    }
    if(byFile.size<=DRIVE_FOLDER_RETENTION||byFile.get(latest.fileId)!==latest)return [];
    const root=this.options.getCredentials()?.folderId;
    if(!root)throw new Error('Drive backup folder could not be verified.');
    const folders=await this.find(`'${quote(root)}' in parents and mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='emberServerId' and value='${quote(latest.serverId)}' }`,operation);
    if(!folders.some(f=>f.id===latest.parentId))throw new Error('Drive server folder has changed.');
    const entries=[...byFile.values()].sort((a,b)=>Number(b===latest)-Number(a===latest)||Date.parse(b.createdAt)-Date.parse(a.createdAt));
    let verified=0;
    const removed:string[]=[];
    for(const r of entries){
      const endpoint=`${API}/files/${encodeURIComponent(r.fileId)}`;
      const response=await this.request(endpoint+'?fields=id,trashed,mimeType,parents,appProperties,size,md5Checksum',{},false,operation)
        .catch(error=>{
          if(r!==latest&&error instanceof DriveRequestError&&error.status===404)return undefined;
          throw error;
        });
      if(!response)continue;
      const etag=response.headers.get('etag');
      const file=await json(response);
      this.check(operation);
      if(file.id!==r.fileId||file.trashed!==false||file.mimeType!=='application/zip'||file.parents?.length!==1
        ||file.parents[0]!==r.parentId||file.appProperties?.emberBackupId!==r.backupId
        ||file.appProperties?.emberServerId!==r.serverId||file.appProperties?.emberCreatedAt!==r.createdAt
        ||Number(file.size)!==r.bytes||r.bytes<1||!/^[a-f0-9]{32}$/.test(r.md5)||file.md5Checksum?.toLowerCase()!==r.md5){
        if(r===latest)throw new Error('The newest Drive backup could not be confirmed.');
        if(file.id===r.fileId&&file.trashed===true)removed.push(r.backupId);
        continue;
      }
      if(++verified<=DRIVE_FOLDER_RETENTION)continue;
      const updated=await json(await this.request(endpoint+'?fields=id,trashed',{
        method:'PATCH',headers:{'Content-Type':'application/json',...(etag?{'If-Match':etag}:{})},
        body:JSON.stringify({trashed:true}),
      },false,operation));
      this.check(operation);
      if(updated.id!==r.fileId||updated.trashed!==true)throw new Error('Drive did not confirm moving an older backup to Trash.');
      removed.push(r.backupId);
    }
    return removed;
  }
  async upload(file:{path:string;id:string;serverId:string;serverName:string;createdAt:string},progress:(bytes:number,total:number)=>void):Promise<DriveFile> {
    if(this.connecting)throw new Error('Finish Google sign-in before uploading backups.');
    const operation=this.operation();
    const stat=await fs.lstat(file.path);if(!stat.isFile()||stat.isSymbolicLink()||!stat.size||stat.size>128*1024**3)throw new Error('Select a valid local backup archive under 128 GiB.');
    this.check(operation);const hash=createHash('md5');for await(const chunk of createReadStream(file.path)){this.check(operation);hash.update(chunk);}this.check(operation);
    const checksum=hash.digest('hex');
    let parent:string|undefined;
    const verify=(remote:DriveFile)=>{this.check(operation);if(!remote?.id||Number(remote.size)!==stat.size||remote.md5Checksum?.toLowerCase()!==checksum)throw new Error('Google Drive backup verification failed. The original local archive is retained.');return {...remote,parents:parent?[parent]:remote.parents,webViewLink:`https://drive.google.com/file/d/${encodeURIComponent(remote.id)}/view`};};
    const existing=await this.find(`appProperties has { key='emberBackupId' and value='${quote(file.id)}' }`,operation);
    if(existing[0]){const verified=verify(existing[0]);progress(stat.size,stat.size);return verified;}
    parent=await this.folder(file.serverId,file.serverName,operation);
    const initial=await this.request(UPLOAD,{method:'POST',headers:{'Content-Type':'application/json','X-Upload-Content-Type':'application/zip','X-Upload-Content-Length':String(stat.size)},body:JSON.stringify({name:`${file.serverName.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,80)}-${file.createdAt.replaceAll(':','-')}.zip`,mimeType:'application/zip',parents:[parent],appProperties:{emberBackupId:file.id,emberServerId:file.serverId,emberCreatedAt:file.createdAt}})},false,operation);
    const location=initial.headers.get('location');await initial.body?.cancel();if(!location)throw new Error('Google Drive did not return a resumable upload session.');const session=validApiUrl(location);
    this.check(operation);const handle=await fs.open(file.path,'r');let offset=0,stalls=0;const block=8*1024*1024;progress(0,stat.size);
    try {
      while(offset<stat.size){
        this.check(operation);
        const length=Math.min(block,stat.size-offset);const bytes=Buffer.allocUnsafe(length);const read=await handle.read(bytes,0,length,offset);if(read.bytesRead!==length)throw new Error('The local backup changed during upload.');
        let response:Response;
        try {response=await this.request(session,{method:'PUT',headers:{'Content-Type':'application/zip','Content-Length':String(length),'Content-Range':`bytes ${offset}-${offset+length-1}/${stat.size}`},body:bytes as unknown as BodyInit},true,operation);}
        catch(error){
          if(error instanceof OAuthGrantError)throw error;
          this.check(operation);if(!(error instanceof DriveRequestError)||!error.recoverable)throw error;
          // Query acknowledged bytes after an interrupted request before sending more data.
          response=await this.request(session,{method:'PUT',headers:{'Content-Length':'0','Content-Range':`bytes */${stat.size}`}},true,operation);
        }
        if(response.status===308){const range=response.headers.get('range');await response.body?.cancel();this.check(operation);const match=range?.match(/^bytes=0-(\d+)$/);const next=match?Number(match[1])+1:0;if(range&&!match||next<offset||next>offset+length)throw new Error('Google Drive did not acknowledge the expected upload range. Retry this backup.');if(next===offset){if(++stalls>3)throw new Error('Google Drive did not acknowledge the expected upload range. Retry this backup.');await delay(250*2**(stalls-1),undefined,{signal:operation.signal});continue;}stalls=0;offset=next;progress(offset,stat.size);}
        else {const remote=verify(await json(response));progress(stat.size,stat.size);return remote;}
      }
      throw new Error('Google Drive did not confirm the completed backup.');
    } finally {await handle.close();}
  }
}
