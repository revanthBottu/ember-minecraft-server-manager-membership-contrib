import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const safe=vi.hoisted(()=>({available:true,counter:0,values:new Map<string,string>(),encrypt:vi.fn<(value:string)=>Buffer>(),decrypt:vi.fn<(value:Buffer)=>string>()}));
vi.mock('electron',()=>({safeStorage:{isEncryptionAvailable:()=>safe.available,getSelectedStorageBackend:()=> 'os_crypt',encryptString:safe.encrypt,decryptString:safe.decrypt}}));
vi.mock('../src/main/atomic-rename',async()=>{const actual=await vi.importActual<typeof import('../src/main/atomic-rename')>('../src/main/atomic-rename');return{...actual,renameWithRetrySync:vi.fn(actual.renameWithRetrySync)};});
import { Credentials } from '../src/main/credentials';
import { randomBytes } from 'node:crypto';
import { renameWithRetrySync } from '../src/main/atomic-rename';

let root:string;
const value={clientId:'audit.apps.googleusercontent.com',clientSecret:'fixture-client-secret',refreshToken:'fixture-refresh-token',accessToken:'fixture-access-token',expiresAt:123456789,folderId:'fixture-folder'};
beforeEach(async()=>{
  await fs.mkdir('.local/tests',{recursive:true});root=await fs.mkdtemp(path.resolve('.local/tests/credentials-drive-'));
  safe.available=true;safe.counter=0;safe.values.clear();safe.encrypt.mockReset();safe.decrypt.mockReset();
  safe.encrypt.mockImplementation(plaintext=>{const opaque=`encrypted-fixture-${++safe.counter}`;safe.values.set(opaque,plaintext);return Buffer.from(opaque);});
  safe.decrypt.mockImplementation(ciphertext=>{const plaintext=safe.values.get(ciphertext.toString());if(!plaintext)throw new Error('Fixture decryption failed');return plaintext;});
  vi.stubEnv('CURSEFORGE_API_KEY','');vi.stubEnv('EMBER_NO_BOOTSTRAP_KEY','1');
});
afterEach(async()=>{vi.unstubAllEnvs();await fs.rm(root,{recursive:true,force:true});});

describe('playit.gg local agent key protection',()=>{
  it('persists encrypted bytes independently of the other services, redacts and unlinks',async()=>{
    const key=randomBytes(32).toString('hex'),code=randomBytes(8).toString('hex');
    const c=new Credentials(root);c.setDrive(value);c.setPlayitKey(key);
    expect((await fs.readFile(path.join(root,'playit.enc'))).includes(key)).toBe(false);
    const next=new Credentials(root);await next.initialize(false);
    expect(next.getPlayitKey()===key).toBe(true);
    expect(next.redact(key+' https://playit.gg/claim/'+code)).toBe('[redacted] https://playit.gg/claim/[redacted]');
    next.setPlayitKey(undefined);
    expect(next.getPlayitKey()).toBeUndefined();expect(next.getDrive()).toEqual(value);
    expect(await fs.readdir(root)).toEqual(['google-drive.enc']);
  });
  it('refuses plaintext and never lets an unreadable link disable local servers',async()=>{
    const c=new Credentials(root);safe.available=false;
    expect(()=>c.setPlayitKey(randomBytes(32).toString('hex'))).toThrow(/secure/i);
    expect(await fs.readdir(root)).toEqual([]);
    await fs.writeFile(path.join(root,'playit.enc'),randomBytes(10));
    await c.initialize(false);expect(c.getPlayitKey()).toBeUndefined();
  });
});

describe('encrypted Google Drive credential integration',()=>{
  it('persists only the safeStorage ciphertext and restores tokens on application reopen',async()=>{
    const credentials=new Credentials(root);credentials.setDrive(value);
    const disk=await fs.readFile(path.join(root,'google-drive.enc'));
    expect(safe.encrypt).toHaveBeenCalledWith(JSON.stringify(value));expect(disk.toString()).toBe('encrypted-fixture-1');
    for(const secret of [value.clientSecret,value.refreshToken,value.accessToken])expect(disk.toString()).not.toContain(secret);
    const reopened=new Credentials(root);await reopened.initialize(false);expect(reopened.getDrive()).toEqual(value);expect(safe.decrypt).toHaveBeenCalledWith(disk);
  });
  it('does not expose a mutable reference to stored authorization',()=>{
    const credentials=new Credentials(root);credentials.setDrive(value);const copy=credentials.getDrive()!;copy.refreshToken='modified';copy.folderId='changed';expect(credentials.getDrive()).toEqual(value);
  });
  it('redacts all active OAuth secrets while leaving public client and folder identifiers usable',()=>{
    const credentials=new Credentials(root);credentials.setDrive(value);const redacted=credentials.redact([value.clientId,value.clientSecret,value.refreshToken,value.accessToken,value.folderId].join(' '));
    expect(redacted).toContain(value.clientId);expect(redacted).toContain(value.folderId);for(const secret of [value.clientSecret,value.refreshToken,value.accessToken])expect(redacted).not.toContain(secret);expect(redacted.match(/\[redacted\]/g)).toHaveLength(3);
  });
  it('preserves prior ciphertext and memory when the atomic replacement fails',async()=>{
    const credentials=new Credentials(root);credentials.setDrive(value);const before=await fs.readFile(path.join(root,'google-drive.enc'));
    vi.mocked(renameWithRetrySync).mockImplementationOnce(()=>{throw Object.assign(new Error('simulated full disk'),{code:'ENOSPC'});});
    expect(()=>credentials.setDrive({...value,refreshToken:'replacement-token'})).toThrow('full disk');expect(credentials.getDrive()).toEqual(value);expect(await fs.readFile(path.join(root,'google-drive.enc'))).toEqual(before);expect(await fs.readdir(root)).toEqual(['google-drive.enc']);
  });
  it('refuses plaintext fallback when operating system encryption is unavailable',async()=>{
    const credentials=new Credentials(root);safe.available=false;expect(()=>credentials.setDrive(value)).toThrow('credential storage is unavailable');expect(credentials.getDrive()).toBeUndefined();expect(await fs.readdir(root)).toEqual([]);expect(safe.encrypt).not.toHaveBeenCalled();
  });
  it('clears stored authorization without deleting the independent CurseForge credential',async()=>{
    const credentials=new Credentials(root);credentials.set('fixture-curseforge');credentials.setDrive(value);credentials.setDrive(undefined);expect(credentials.getDrive()).toBeUndefined();expect(await fs.readdir(root)).toEqual(['credentials.enc']);expect(credentials.get()).toBe('fixture-curseforge');
  });
});
