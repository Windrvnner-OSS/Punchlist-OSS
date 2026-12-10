import { expect, it } from 'vitest';
import type { Line } from '../../src/backend/changeLines';
import { LogRepository } from '../../src/backend/logRepository';
import { recordChangeForWrite } from '../../src/backend/logRepositoryRecords';
import { Journal } from '../../src/backend/operationJournal';
import { schemaOf, type AuditEntry } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { Mem } from '../adapters/memRepo';

const at = '2026-11-20T09:00:00.000Z';
const pieces = ['Term.', { cite: 1, spelling: '01', before: '\t' }, { absent: true }];
const audit: AuditEntry = {
  at, actor: 'pc', kind: 'response', opId: 'op_01HZZZZZZZZZZZZZZZZZZZZ110', recordId: 'q1', dealId: 'd1',
  from: 'Earlier term.', to: pieces,
};

it('finds a strict atom in every durable citation path', () => {
  const paths = {
    finding: [{ body: [pieces] }],
    question: [{ draft: { text: pieces } }, { response: pieces, answerOrigin: 'answer_1' }],
    tombstone: [{ before: { response: pieces } }],
    op: [{ input: { body: [pieces] } }, { inverse: { write: { response: pieces } } }],
    audit: [{ from: pieces }, { to: pieces }],
  };
  for (const [kind, values] of Object.entries(paths)) {
    for (const data of values) expect(schemaOf(kind, data), JSON.stringify(data)).toBe(6);
  }
});

it('does not gate literal text, lone atoms, malformed arrays or unrelated records', () => {
  const literals = ['[^1]', ['[^1]'], { cite: 1 }, [{ cite: 1 }, null], [{ cite: 1 }, { absent: false }]];
  const invalid = [
    { cite: 1, extra: true }, { cite: 0 }, { cite: 2 ** 53 }, { cite: 1.5 }, { cite: '1' },
    { cite: 1, spelling: '2' }, { cite: 1, spelling: '01\n' }, { cite: 1, before: 'text' },
    { absent: false }, { absent: true, cite: 1 }, { absent: true, before: 1 },
  ];
  for (const response of [...literals, ...invalid.map((atom) => ['Term.', atom])]) {
    expect(schemaOf('question', { response }), JSON.stringify(response)).toBe(1);
  }
  expect(schemaOf('deal', { other: pieces })).toBe(1);
});

it('keeps earlier schema floors and combines restore and content floors', () => {
  expect(schemaOf('question', { draft: { text: '[^1]' }, answerOrigin: 'answer_1' })).toBe(5);
  expect(schemaOf('op', { inverse: { qaLogs: [{ last: { version: 'op1' } }] } })).toBe(4);
  const restore = { kind: 'question' as const, id: 'q1', beside: true, expectedRev: 1, data: { response: '' } };
  expect(recordChangeForWrite(restore, 'v2', []).schema).toBe(3);
  expect(recordChangeForWrite({ ...restore, data: { response: pieces } }, 'v2', []).schema).toBe(6);
});

it('audit-only change is tagged and round-trips', async () => {
  const shared = new Mem();
  const open = (label: string) => new LogRepository({
    shared, local: new Mem(), label, user: () => label, clock: () => at, newId: () => label,
  });
  const writer = open('writer');
  const plain = { kind: 'question' as const, id: 'q1', expectedRev: null, data: { dealId: 'd1', response: '' } };
  resultValue(await writer.transaction({ writes: [plain] }));
  resultValue(await writer.transaction({ writes: [], audit: [audit] }));
  const mixedAudit = { ...audit, from: pieces, to: 'Corrected term.' };
  resultValue(await writer.transaction({ writes: [{ ...plain, expectedRev: 1 }], audit: [mixedAudit] }));
  const lines: Line[] = [...shared.files.values()].flatMap((file) =>
    file.trim().split('\n').map((text) => JSON.parse(text)));
  expect(lines.map(({ schema, recs }) => [schema, recs.map((rec) => rec.schema)]))
    .toEqual([[1, [1]], [6, []], [6, [1]]]);
  const reader = open('reader');
  expect(resultValue(await reader.audit('q1'))).toEqual(expect.arrayContaining([audit, mixedAudit]));
  expect(resultValue(await reader.get('question', 'q1'))?.envelope.schema).toBe(1);
});

it('stores schema 6 on operation writes and recovered receipts', async () => {
  const local = new Mem();
  const journal = new Journal(local, () => at);
  const data = { state: 'pending', input: { body: [pieces] }, inverse: { response: pieces } };
  const write = { kind: 'op' as const, id: 'op1', expectedRev: null, data };
  resultValue(await journal.transaction({ writes: [write] }));
  expect(resultValue(await journal.get('op1'))?.envelope).toMatchObject({ schema: 6, data });
  journal.landed(['op1']);
  const reopened = new Journal(local, () => at);
  expect(resultValue(await reopened.get('op1'))?.envelope)
    .toMatchObject({ schema: 6, rev: 2, data: { ...data, state: 'succeeded' } });
  resultValue(await reopened.transaction({
    writes: [{ ...write, data: { ...data, input: { body: ['literal'] }, inverse: { response: '' } },
      expectedRev: 2, keepsSchema: true }],
  }));
  expect(resultValue(await reopened.get('op1'))?.envelope.schema).toBe(6);
});
