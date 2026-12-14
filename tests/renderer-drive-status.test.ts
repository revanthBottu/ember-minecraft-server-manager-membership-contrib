import { expect,it } from 'vitest';
import { driveStateLabel } from '../src/renderer/Drive';

it('distinguishes copied files from remotely uploaded backups',()=>{
  expect(driveStateLabel({serverId:'fixture',status:'sync-pending',destination:'desktop'},'desktop')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete',destination:'desktop'},'api')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete'},'desktop')).toBe('Copied / sync pending');
  expect(driveStateLabel({serverId:'fixture',status:'complete',destination:'api'},'api')).toBe('Uploaded to Drive');
  expect(driveStateLabel({serverId:'fixture',status:'uploading',destination:'desktop'},'desktop')).toBe('Copying to Drive folder');
  expect(driveStateLabel({serverId:'fixture',status:'uploading',destination:'api'},'api')).toBe('Uploading to Drive');
});
