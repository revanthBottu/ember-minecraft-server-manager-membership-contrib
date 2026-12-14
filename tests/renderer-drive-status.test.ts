import { expect,it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BackupRecord, DriveBackupState } from '../src/shared/types';
import { AppContext, type AppContextValue } from '../src/renderer/context';
import { DriveBackupPanel, driveStateLabel } from '../src/renderer/Drive';
import { BackupList } from '../src/renderer/Pages';

it('distinguishes copied files from remotely uploaded backups',()=>{
  expect(driveStateLabel({serverId:'fixture',status:'sync-pending',destination:'desktop'},'desktop')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete',destination:'desktop'},'api')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete'},'desktop')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete',destination:'api'},'api')).toBe('Uploaded to Drive');
  expect(driveStateLabel({serverId:'fixture',status:'uploading',destination:'desktop'},'desktop')).toBe('Copying to Drive folder');
  expect(driveStateLabel({serverId:'fixture',status:'uploading',destination:'api'},'api')).toBe('Uploading to Drive');
});

function panel(status:DriveBackupState['status'], single=true, localBusy=false, multiple=false) {
  const serverId='fixture';
  const value={data:{
    servers:[{id:serverId,name:'Test world'},...(multiple?[{id:'second',name:'Second world'}]:[])],
    settings:{googleDriveBackupEnabled:true,googleDriveBackupIntervalMinutes:60},
    drive:{connected:true,mode:'desktop',backups:[{serverId,status,copyPath:'folder',error:status==='failed'?'Copy failed':undefined}]},
  }} as AppContextValue;
  return renderToStaticMarkup(createElement(AppContext.Provider,{value},
    createElement(DriveBackupPanel,{serverId:single?serverId:undefined,localBusy})));
}

it.each(['creating','uploading'] as const)('blocks duplicate Drive requests during %s',status=>{
  const single=panel(status);
  expect(single.match(/Back up to Drive/g)).toHaveLength(1);
  expect(single.match(/Open backup folder/g)).toHaveLength(1);
  expect(single).toMatch(/<button [^>]*disabled[^>]*>(?:(?!<\/button>)[\s\S])*Back up to Drive<\/button>/);
  const global=panel(status,false);
  expect(global).not.toContain('Back up all servers');
  expect(global.match(/<button [^>]*disabled/g)).toHaveLength(1);
  const multiple=panel(status,false,false,true);
  expect(multiple).toContain('Back up all servers');
  expect(multiple.match(/<button [^>]*disabled/g)).toHaveLength(2);
});

it('prevents restoring a running server or deleting a local copy during a transfer',()=>{
  const backup:BackupRecord={id:'in-use',serverId:'fixture',name:'Recovery point',createdAt:'2026-01-01T00:00:00Z',path:'backup.zip',size:10,reason:'cloud'};
  const value={data:{
    servers:[{id:backup.serverId,status:'running',name:'Test world'}],
    drive:{backups:[{serverId:backup.serverId,backupId:backup.id,status:'uploading'}]},
  }} as AppContextValue;
  const render=()=>renderToStaticMarkup(createElement(AppContext.Provider,{value},
    createElement(BackupList,{serverId:backup.serverId,backups:[backup]})));
  const active=render();
  expect(active).toContain('Stop the server before restoring.');
  expect(active.match(/<button [^>]*disabled/g)).toHaveLength(2);
  value.data.servers[0].status='stopped';
  value.data.drive.backups[0].status='failed';
  expect(render()).not.toMatch(/<button [^>]*disabled/);
});

it('blocks a simultaneous local backup and keeps retry available after failures and delays',()=>{
  expect(panel('idle',true,true)).toMatch(/<button [^>]*disabled/);
  expect(panel('failed')).toContain('Copy failed');
  expect(panel('failed')).toContain('Retry</button>');
  for (const status of ['failed','waiting','sync-pending','idle'] as const) {
    expect(panel(status)).not.toMatch(/<button [^>]*disabled/);
  }
});
