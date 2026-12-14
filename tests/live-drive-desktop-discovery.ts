/** Read-only public installation/mount discovery. Does not launch Drive or read account databases. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DriveFolderClient } from '../src/main/cloud/drive-folder';

const client=new DriveFolderClient({protectedRoots:()=>[path.resolve('.local')]});
try {
  const status=await client.status();
  const evidence={checkedAt:new Date().toISOString(),operation:'Read-only installation/process/mounted-volume discovery',...status,accountFilesRead:false,clientLaunched:false,destinationModified:false,remoteSyncVerified:false,sources:[
    {url:'https://support.google.com/drive/answer/13470231?hl=en',finding:'Windows streaming can use a chosen drive letter or folder. Sync can be paused.'},
    {url:'https://support.google.com/drive/answer/13401938?hl=en',finding:'Mirrored folders remain on disk after switching modes and no longer sync. Existence does not prove cloud synchronization.'},
    {url:'https://knowledge.workspace.google.com/admin/drive/advanced-drive-for-desktop-configuration?hl=en',finding:'DefaultMountPoint is a configurable hint. My Drive names may be localized. The DriveFS cache is not a handoff destination.'},
    {url:'https://support.google.com/drive/answer/10838124?hl=en',finding:'Drive for desktop exposes Sync status and detailed recent sync activity in its own UI.'},
  ]};
  await fs.mkdir('.local/qa',{recursive:true});await fs.writeFile('.local/qa/drive-desktop-discovery.json',JSON.stringify(evidence,null,2));
  console.log(JSON.stringify(evidence,null,2));
} finally {client.shutdown();}
