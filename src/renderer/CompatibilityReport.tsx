import { AlertTriangle, ChevronRight, Info } from 'lucide-react';
import type { CompatibilityIssue } from '../shared/types';
import { Badge, SectionTitle, titleCase } from './ui';

export function CompatibilityReport({ issues }: { issues: CompatibilityIssue[] }) {
  if (!issues.length) return null;
  const errors = issues.filter(issue => issue.severity === 'error');
  const notes = issues.filter(issue => issue.severity !== 'error');
  const warnings = notes.filter(issue => issue.severity === 'warning').length;
  return <section className="compatibility-report">
    <SectionTitle title="Compatibility report" caption={errors.length ? `${errors.length} blocking ${errors.length === 1 ? 'issue needs' : 'issues need'} attention.` : 'Review the available mod metadata and installation notes.'}/>
    {errors.length > 0 && <div className="compatibility-errors">{errors.map((issue,index) => <div className="error-box" key={`${issue.code}-${issue.modId}-${index}`}><AlertTriangle size={19}/><div><strong>{issue.modId ? `${issue.modId} · ${titleCase(issue.code)}` : titleCase(issue.code)}</strong><p>{issue.message}</p></div></div>)}</div>}
    {notes.length > 0 && <details className="panel compatibility-details"><summary><Info size={18}/><span><strong>{notes.length} compatibility {notes.length === 1 ? 'note' : 'notes'}</strong><small>{warnings ? `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}` : 'Additional information'} · Expand to review</small></span><ChevronRight size={18}/></summary><div className="compatibility-note-list">{notes.map((issue,index) => <article key={`${issue.code}-${issue.modId}-${index}`}><div><strong>{issue.modId || titleCase(issue.code)}</strong><Badge tone={issue.severity === 'warning' ? 'amber' : 'neutral'}>{titleCase(issue.severity)}</Badge></div><p>{issue.message}</p></article>)}</div></details>}
  </section>;
}
