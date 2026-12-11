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

it('needs schema 7 for earlier drafts, with or without citation pieces', () => {
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const current = { draft: { text: pieces, sources, forWording: 'current' } };
  expect(schemaOf('question', current)).toBe(6);
  for (const text of ['Prior term.', pieces]) {
    const earlier = { text, sources, forWording: 'prior' };
    const question = { draft: { ...current.draft, earlier } };
    expect(schemaOf('question', question)).toBe(7);
    expect(schemaOf('tombstone', { snapshot: question })).toBe(7);
    expect(schemaOf('op', { inverse: { input: { snapshot: question } } })).toBe(7);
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

it('rejects an out-of-range finding atom through restore or conflict choice', async () => {
  const shared = new Mem();
  const repo = new LogRepository({
    shared, local: new Mem(), label: 'writer', user: () => 'writer', clock: () => at, newId: () => 'writer',
  });
  const write = {
    kind: 'finding' as const, id: 'f1', expectedRev: null,
    data: { dealId: 'd1', body: [pieces], sources: [{ doc: 'Terms.pdf', docId: 'doc1', loc: 'p. 1' }] },
  };
  resultValue(await repo.transaction({ writes: [write] }));
  const before = [...shared.files.entries()];
  const head = resultValue(await repo.get('finding', 'f1'));
  const invalid = { ...write.data, body: [['Term.', { cite: 2 }]] };
  for (const change of [
    { ...write, expectedRev: 1, data: invalid, beside: true },
    { ...write, expectedRev: 1, data: write.data, alongside: [invalid] },
    { kind: 'tombstone' as const, id: 't1', expectedRev: null,
      data: { dealId: 'd1', kind: 'finding', snapshot: invalid } },
  ]) {
    expect((await repo.transaction({ writes: [change] })).ok).toBe(false);
    expect([...shared.files.entries()]).toEqual(before);
    expect(resultValue(await repo.get('finding', 'f1'))).toEqual(head);
  }
});

it.each(['finding', 'question'] as const)('%s converges for canonical equals and clashes for different points',
  async (kind) => {
    const shared = [new Mem(), new Mem()];
    const connect = (index: number) => new LogRepository({
      shared: shared[index], local: new Mem(), label: String(index), user: () => 'writer',
      clock: () => at, newId: () => String(index),
    });
    const [left, right] = [connect(0), connect(1)];
    const source = { doc: 'Terms.pdf', docId: 'doc1', loc: 'p. 1' };
    const write = { kind, id: 'record', expectedRev: null };
    const data = (text: unknown) => kind === 'finding'
      ? { dealId: 'd1', body: [text], sources: [source] }
      : { dealId: 'd1', response: text, provenance: { sources: [source] } };
    const put = (repo: LogRepository, text: unknown, expectedRev: number | null) =>
      repo.transaction({ writes: [{ ...write, expectedRev, data: data(text) }] });
    function carry() {
      const both = [...shared[0].files, ...shared[1].files];
      for (const folder of shared) for (const [name, file] of both) folder.files.set(name, file);
    }
    resultValue(await put(left, ['A', ' B ', { cite: 1 }], null));
    resultValue(await put(right, ['A B', { before: ' ', cite: 1 }], null));
    carry();
    resultValue(await left.sync());
    resultValue(await right.sync());
    const unified = resultValue(await left.get(kind, write.id))!;
    expect(unified.conflict).toBeUndefined();
    expect(unified.envelope.data).toMatchObject(data(['A B', { cite: 1, before: ' ' }]));

    const rightHead = resultValue(await right.get(kind, write.id))!;
    resultValue(await put(left, ['Changed text', { cite: 1, before: ' ' }], unified.rev));
    resultValue(await put(right, 'Changed text [^1]', rightHead.rev));
    carry();
    resultValue(await left.sync());
    expect(resultValue(await left.get(kind, write.id))?.conflict).toHaveLength(2);
  },
);

it.each(['finding', 'question'] as const)('%s undo and recovery keep the old local source mapping', async (kind) => {
  const shared = new Mem();
  const local = new Mem();
  const open = () => new LogRepository({
    shared, local, label: 'writer', user: () => 'writer', clock: () => at, newId: () => 'writer',
  });
  const repo = open();
  const sources = [{ doc: 'Terms.pdf', docId: 'doc1', loc: 'p. 1' }];
  const snapshot = kind === 'finding'
    ? { dealId: 'd1', body: [pieces], sources }
    : { dealId: 'd1', response: pieces, provenance: { sources }, draft: {
      text: ['Draft text', { cite: 1 }], sources: [{ doc: 'Draft terms.pdf', docId: 'doc2', loc: 'p. 3' }],
    } };
  const command = kind === 'finding' ? 'RestoreFindingSnapshot' : 'RestoreQuestionSnapshot';
  const write = { kind, id: 'record', expectedRev: null, data: snapshot };
  resultValue(await repo.transaction({ writes: [write] }));
  resultValue(await repo.transaction({
    writes: [{ kind: 'tombstone', id: write.id, expectedRev: null, data: { dealId: 'd1', kind, snapshot } }],
    deletes: [{ kind, id: write.id, expectedRev: 1 }],
  }));
  const op = { dealId: 'd1', state: 'pending', inverse: { command, input: { snapshot } } };
  resultValue(await repo.transaction({ writes: [{ kind: 'op', id: 'op1', expectedRev: null, data: op }] }));
  await repo.close();

  const reopened = open();
  expect(resultValue(await reopened.get('op', 'op1'))?.envelope).toMatchObject({ schema: 6, data: op });
  expect(resultValue(await reopened.get('tombstone', write.id))?.envelope)
    .toMatchObject({ schema: 6, data: { snapshot } });
  resultValue(await reopened.transaction({ writes: [write] }));
  expect(resultValue(await reopened.get(kind, write.id))?.envelope).toMatchObject({ schema: 6, data: snapshot });
});

it('rejects an out-of-range question atom through a kept choice or nested restore', async () => {
  const shared = new Mem();
  const repo = new LogRepository({
    shared, local: new Mem(), label: 'writer', user: () => 'writer', clock: () => at, newId: () => 'writer',
  });
  const responseSources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  const proposedSources = [{ doc: 'Draft terms.pdf', docId: 'draft-terms', loc: 'p. 3' }];
  const data = {
    dealId: 'd1', status: 'answered', response: pieces, provenance: { sources: responseSources },
    draft: { text: ['Draft', { cite: 1 }], sources: proposedSources },
  };
  const write = { kind: 'question' as const, id: 'q1', expectedRev: null, data };
  resultValue(await repo.transaction({ writes: [write] }));
  const head = resultValue(await repo.get('question', 'q1'));
  expect(head?.envelope.data).toEqual(data);
  const before = [...shared.files.entries()];
  const outOfRange = ['Unaffected wording', { cite: 2 }];
  const badResponse = { ...data, response: outOfRange };
  const badDraft = { ...data, draft: { ...data.draft, text: outOfRange } };
  const badEarlier = { ...data, draft: { ...data.draft, earlier: { text: pieces, sources: [], forWording: 'abc' } } };
  const note = { dealId: 'd1', kind: 'question', snapshot: data, copies: [{ snapshot: badDraft }] };
  const invalid = [
    { ...write, expectedRev: 1, beside: true, data: badDraft },
    { ...write, expectedRev: 1, alongside: [badResponse] },
    { ...write, expectedRev: 1, data: badEarlier },
    { kind: 'tombstone' as const, id: 'q1', expectedRev: null, data: note },
  ];
  for (const attempt of invalid) {
    expect(await repo.transaction({ writes: [attempt] }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining('source') } });
    expect([...shared.files.entries()]).toEqual(before);
  }
});

it('restores an answered question snapshot with an empty response', async () => {
  const repo = new LogRepository({
    shared: new Mem(), local: new Mem(), label: 'writer', user: () => 'writer', clock: () => at,
    newId: () => 'writer',
  });
  const snapshot = { dealId: 'd1', status: 'answered', response: '' };
  const restore = { kind: 'question' as const, id: 'q1', expectedRev: null, data: snapshot, beside: true };
  expect(await repo.transaction({ writes: [restore] })).toMatchObject({ ok: true });
  expect(resultValue(await repo.get('question', 'q1'))?.envelope.data).toEqual(snapshot);
});
