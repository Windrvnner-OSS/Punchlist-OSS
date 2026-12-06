// The Q&A list's marks and filters: which questions are in two versions, which were changed in the Q&A log and not yet
// opened, and which a filter lists.
import { describe, expect, it } from 'vitest';
import { qaChanged, qaListed } from '../../src/app/state';
import type { Question } from '../../src/domain/model';

const q = (id: string, status: string) => ({ id, dealId: 'd', n: 1, text: 'Lock-up ratio?', response: '', askedBy: '', workstream: 'Legal', status }) as unknown as Question;
const at = 'op_01HZZZZZZZZZZZZZZZZ0000001';
const state = (qaSeen: Record<string, string> = {}) => ({
  conflicts: { pc: { kind: 'question', id: 'pc', dealId: 'd', versions: [{ data: { status: 'open' } }, { data: { status: 'answered' } }] } },
  deals: { d: { qaLogs: [{ last: { version: at, changed: { chg: { response: '1.25x' } } } }] } },
  prefs: { qaSeen },
}) as never;
const F = (status: string) => ({ status, workstream: '', text: '' }) as never;

describe('Q&A marks', () => {
  it('Changed lists the fields taken in from the log until the question is opened after that update', () => {
    expect(qaChanged(state(), q('chg', 'open'))).toEqual(['response']);
    expect(qaChanged(state({ chg: at }), q('chg', 'open'))).toEqual([]);
    // seen after an earlier update only
    expect(qaChanged(state({ chg: 'op_earlier_update' }), q('chg', 'open'))).toEqual(['response']);
  });
  it('a question in two versions is listed under either version’s status, and Changed lists unseen log edits', () => {
    const s = state(); const pc = q('pc', 'answered'), chg = q('chg', 'open'), plain = q('plain', 'closed');
    const listed = (f: string) => [pc, chg, plain].filter((r) => qaListed(s, r, F(f))).map((r) => r.id);
    expect(listed('open')).toEqual(['pc', 'chg']);
    expect(listed('answered')).toEqual(['pc']);
    expect(listed('closed')).toEqual(['plain']);
    expect(listed('changed')).toEqual(['chg']);
    expect(listed('all')).toEqual(['pc', 'chg', 'plain']);
  });
});
