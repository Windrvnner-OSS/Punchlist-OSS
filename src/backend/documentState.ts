import type { DocumentState } from '../ports';
import type { DocRecord } from './documents';
import { unreadableMark } from './placeTimes';

export function documentState(document: DocRecord, present: boolean): DocumentState {
  const reason = unreadableMark(document)?.error ?? document.readError
    ?? (document.words?.length === 0 ? 'No readable text' : undefined);
  if (reason) return { present, read: { kind: 'unreadable', reason } };
  if (document.undescribed) return { present, read: { kind: 'undescribed', tries: document.undescribed.tries } };
  if (!document.words) return { present, read: { kind: 'unreadable', reason: 'Text has not been read' } };
  return { present, read: { kind: 'read' } };
}
