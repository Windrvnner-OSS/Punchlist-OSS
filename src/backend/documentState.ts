import type { DocumentState } from '../ports';
import type { DocRecord } from './documents';
import { unreadableMark } from './placeTimes';

export function documentState(record: DocRecord, present: boolean): DocumentState {
  const reason = unreadableMark(record)?.error ?? record.readError;
  if (reason) return { present, read: { kind: 'unreadable', reason } };
  if (record.undescribed) return { present, read: { kind: 'undescribed', tries: record.undescribed.tries } };
  return { present, read: { kind: 'read' } };
}
