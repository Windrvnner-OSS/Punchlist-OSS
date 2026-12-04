import { KeepQaLog, RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { qaLogVersion } from '../../src/app/qaLogVersion';
import type { Store } from '../../src/app/store';
import { suggestMapping } from '../../src/domain/importExport';
import { resultValue } from '../../src/domain/result';

export const logMarker = '2026-11-20T11:00:00.000Z';

export async function keepResponseLog(store: Store, dealId: string, questionId: string) {
  const columns = ['Number', 'Question', 'Response', 'Submitted by'];
  resultValue(await store.dispatch(KeepQaLog, { dealId, log: {
    name: 'QA', file: 'QA.csv', folder: 'X:\\Deals', sheet: 'Log', headerRow: 1,
    mapping: suggestMapping(columns), headers: columns.map((label, column) => ({ label, column })),
  } }));
  resultValue(await store.dispatch(RecordQaLogExport, {
    dealId, name: 'QA', last: { archive: 'Archive.csv', at: logMarker, by: 'Deal team', sent: {},
      kept: { [questionId]: { response: 'Log text' } } },
  }));
  const seen = qaLogVersion(store.get().deals[dealId].qaLogs[0].last) ?? null;
  return { dealId, questionId, seen, rev: store.get().questions[questionId].rev };
}
