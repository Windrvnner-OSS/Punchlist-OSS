import { firstReadableVersionData } from '../domain/versions';
import type { Conflict, State } from './state';

/** A finding named in a sentence. Findings have no number; they are named by their title. */
export const findingName = (title: string | undefined): string => (title ? `The finding “${title.length > 60 ? title.slice(0, 59).trimEnd() + '…' : title}”` : 'This finding');

/** What a record in a clash is called when the app has to name it. */
export function conflictLabel(s: State, c: Conflict): string {
  const d = firstReadableVersionData(c.versions) as any;
  if (c.kind === 'item') { const t: string = s.items[c.id]?.text ?? d?.text ?? ''; return t ? `The checklist item “${t.length > 60 ? t.slice(0, 59).trimEnd() + '…' : t}”` : 'This checklist item'; }
  if (c.kind === 'firmList') { const l = s.firmList[c.id] ?? d; return l?.layer === 'broad' || !l?.name ? 'The general list' : `The ${l.name} list`; }
  return c.kind === 'question' ? `Q${s.questions[c.id]?.n ?? d?.n ?? ''}` : c.kind === 'finding' ? findingName(s.findings[c.id]?.title ?? d?.title) : (s.deals[c.id]?.name ?? d?.name ?? 'This deal');
}
