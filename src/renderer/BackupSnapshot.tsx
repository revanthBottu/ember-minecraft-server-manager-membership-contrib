import { TriangleAlert } from 'lucide-react';
import type { BackupRecord } from '../shared/types';
import { Badge } from './ui';

export function BackupSnapshot({snapshot}:{snapshot?:BackupRecord['snapshot']}) {
  if(!snapshot)return null;
  const live=snapshot.mode!=='offline';
  return <div className="backup-snapshot">
    <div className="backup-snapshot-mode"><Badge tone={snapshot.mode==='live-files'?'amber':live?'accent':'neutral'}>{live?'Live backup':'Offline backup'}</Badge>{live&&<span>{snapshot.mode==='live-save'?'World saving coordinated':'Files copied while running'}</span>}</div>
    {snapshot.warnings.length>0&&<details className="backup-snapshot-notes"><summary><TriangleAlert size={13}/>{snapshot.warnings.length} consistency {snapshot.warnings.length===1?'note':'notes'}</summary><ul>{snapshot.warnings.map((warning,index)=><li key={index}>{warning}</li>)}</ul></details>}
  </div>;
}
