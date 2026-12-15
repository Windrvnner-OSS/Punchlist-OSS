// The Q&A log at the size of a real deal: 2,000 questions, of which 150 were changed in the file by someone
// else, 100 changed in the app and 50 the log lacks. Read, worked out, written and checked, each step timed.
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import { expectOk } from '../expectOk';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { priorResponse, SCALE_COLUMNS, scaleAnswer, scaleQuestion, scaleWorkbook } from './qaLogScaleWorkbook';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { logWrite } from '../../src/domain/logWrite';
import { suggestMapping } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { hasOffice as has, soffice } from './officePrerequisites';
import { processTimeout } from '../deadlines';

const N = 2000;
const COLS = SCALE_COLUMNS;
const text = scaleQuestion;
const answer = scaleAnswer;

/** a 2,000-row log as Excel would keep it: one sheet, a header row, text cells */
function bigLog(dir: string): string {
  fs.writeFileSync(path.join(dir, 'Proseware Q&A.xlsx'), scaleWorkbook(N));
  return dir;
}

describe('a Q&A log of 2,000 questions', () => {
  it.skipIf(!has)('is read, brought up to date and saved in place in well under a minute, with everyone\'s edits kept', async () => {
    const folder = bigLog(fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-scale-')));
    const files = nodeQaLogs({ convert: libreOfficeConverter({ soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-scale-lo-')) }) });
    const t: Record<string, number> = {}; let at = Date.now(); const lap = (k: string) => { t[k] = Date.now() - at; at = Date.now(); };
    const r = await files.read({ folder, file: 'Proseware Q&A.xlsx' }, { sheet: 'Log', headerRow: 1 });
    lap('read');
    expectOk(r);
    expect(r.value.rows).toHaveLength(N);
    // the app's questions: what it sent last time for each, then 100 answers changed in the app and 50 questions the log lacks
    const qs = Array.from({ length: N + 50 }, (_, k) => { const i = k + 1; return { id: `q${i}`, n: i, text: text(i), askedBy: i % 2 ? 'Lender A' : 'Bidder C', response: i > 150 && i <= 250 ? `${answer(i)}, updated` : i % 3 ? answer(i) : '', status: i % 3 ? 'answered' : 'open' } as unknown as Question; });
    // Rows outside the first 150 are unchanged in the log, including the cells that were already blank.
    const sent = new Map(qs.slice(0, N).map((q) => [q.id, { response: priorResponse(q.n) }]));
    const w = logWrite(r.value, suggestMapping(COLS), qs, sent); lap('work out');
    expect(w.added).toBe(50);
    expect(Object.keys(w.displaced)).toHaveLength(50);
    expect(Object.keys(w.taken)).toHaveLength(150);
    const s = await files.save({ folder, file: 'Proseware Q&A.xlsx', sheet: 'Log', steps: w.steps, stamp: r.value.stamp }); lap('write, check and save');
    expect(s.ok && s.value.status).toBe('written');
    const again = await files.read({ folder, file: 'Proseware Q&A.xlsx' }, { sheet: 'Log', headerRow: 1 }); expect(again.ok && again.value.rows).toHaveLength(N + 50);
    if (again.ok) {
      expect(again.value.rows.slice(150, 250).map((row) => row[3]))
        .toEqual(Array.from({ length: 100 }, (_, at) => `${answer(151 + at)}, updated`));
    }
    console.log('2,000-question log, ms:', JSON.stringify(t));
    expect(t.read + t['work out'] + t['write, check and save']).toBeLessThan(60_000);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
