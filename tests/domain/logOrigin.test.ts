import { describe, expect, it } from 'vitest';
import { suggestMapping } from '../../src/domain/importExport';
import { logHolds, logWrite } from '../../src/domain/logWrite';
import type { Question } from '../../src/domain/model';

const question = (values: Partial<Question>) => ({
  id: 'q1', n: 1, text: 'Terms?', askedBy: '', ...values,
}) as Question;

describe('the existing Response origin column', () => {
  const columns = ['Question', 'Response', 'Response origin'];
  const mapping = suggestMapping(columns);
  const origin = 'AI draft, accepted on 2025-01-01';
  const draft = question({
    response: 'Draft', provenance: { origin: 'ai', at: '2025-01-01T00:00:00Z', actor: '', sources: [] },
  });
  const log = { columns, cols: [0, 1, 4], rows: [['Terms?', 'Draft', origin]], lines: [2], lastRow: 2 };

  it('clears the accepted draft label when human wording replaces it', () => {
    const sent = new Map(Object.entries(logHolds(log, mapping, [draft])));
    const human = question({ response: 'New wording' });
    expect(logWrite(log, mapping, [human], sent).steps).toEqual([
      { kind: 'cell', row: 1, col: 1, value: 'New wording' },
      { kind: 'cell', row: 1, col: 4, value: '' },
    ]);
  });

  it('keeps the label if the answer cannot be withdrawn while Answered', () => {
    const answered = { ...draft, status: 'answered' as const };
    const sent = new Map(Object.entries(logHolds(log, mapping, [answered])));
    const cleared = { ...log, rows: [['Terms?', '', origin]] };
    expect(logWrite(cleared, mapping, [answered], sent).steps).toEqual([]);
  });

  it('writes the export origin on appended rows', () => {
    const empty = { ...log, rows: [], lines: [], lastRow: 1 };
    expect(logWrite(empty, mapping, [draft]).steps).toContainEqual({ kind: 'cell', row: 1, col: 4, value: origin });
  });

  it('leaves the origin alone when the response is unchanged', () => {
    const blank = { ...log, rows: [['Terms?', 'Draft', '']] };
    expect(logWrite(blank, mapping, [draft]).steps).toEqual([]);
  });

  it('projects the new origin over any old label when the workbook response changes', () => {
    const sent = new Map(Object.entries(logHolds(log, mapping, [draft])));
    const edited = (label: string) => ({ ...log, rows: [['Terms?', 'New wording', label]] });
    expect(logWrite(edited(origin), mapping, [draft], sent).steps).toEqual([
      { kind: 'cell', row: 1, col: 4, value: '' },
    ]);
    expect(logWrite(edited('External'), mapping, [draft], sent).steps).toEqual([
      { kind: 'cell', row: 1, col: 4, value: '' },
    ]);
  });
});
