import { MemoryJournal } from '../adapters/memoryJournal';
// @vitest-environment node
// A build that predates the draft citation boundary (#287) reads a log written by this build. Only the records that
// carry pieces are kept from it; the regular questions around them, at deal scale, stay editable.
import { describe, it, expect, vi } from 'vitest';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import type { Line } from '../../src/backend/changeLines';
import { CITED_PIECES_SCHEMA, EARLIER_DRAFT_SCHEMA } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const build = vi.hoisted(() => ({ schema: 7 }));
vi.mock('../../src/domain/model', async (original) => ({
  ...(await original<typeof import('../../src/domain/model')>()),
  get CURRENT_SCHEMA() { return build.schema; },
}));

class Memory extends MemoryJournal implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(name: string) { const text = this.files.get(name); return text == null ? -1 : Buffer.byteLength(text); }
  read(name: string) { return this.files.get(name) ?? null; }
  append(name: string, text: string) { this.files.set(name, (this.files.get(name) ?? '') + text); }
  write(name: string, text: string) { this.files.set(name, text); }
}

const newer = 'This was last changed on a newer version of Punchlist. Update this PC to change it.';
const stamp = '2026-11-20T09:00:00.000Z';
const source = { doc: 'Credit Agreement.pdf', docId: 'doc1', loc: 'p. 14' };
const mixed = {
  id: 'q_mixed',
  dealId: 'd1',
  n: 1,
  text: 'Which lock-up ratio applies from financial close?',
  status: 'answered',
  response: [
    'The ratio is set in Schedule [^1] of the facility agreement.\n\nThe agreement prescribes 1.35x.',
    { cite: 1, before: ' ' },
  ],
  provenance: { origin: 'ai', sources: [source], actor: 'pc', at: stamp },
};
const regular = portfolioQuestions().map((text, index) => ({
  id: `q_${index}`,
  dealId: 'd1',
  n: index + 100,
  text,
  status: 'open',
  response: '',
}));

function repository(shared: Memory, label: string) {
  let counter = 0;
  const newId = () => `${label}${counter++}`;
  return new LogRepository({ shared, local: new Memory(), label, user: () => label, clock: () => stamp, newId });
}
const write = (data: { id: string; [field: string]: unknown }, expectedRev: number | null) =>
  ({ kind: 'question' as const, id: data.id, data, expectedRev });
const lineSchemas = (shared: Memory) => [...shared.files.values()].join('').split('\n').filter(Boolean)
  .map((text) => JSON.parse(text).schema);

describe('a build without citation pieces reading this build\'s log (#287)', () => {
  it('keeps the questions that carry pieces as they are and still edits every other question', async () => {
    const shared = new Memory();
    build.schema = EARLIER_DRAFT_SCHEMA;
    const writer = repository(shared, 'new');
    const add = (rows: { id: string }[]) =>
      ({ dealId: 'd1', add: rows.map(({ id }) => ({ kind: 'question' as const, id })) });
    await writer.transaction({ writes: regular.map((q) => write(q, null)), index: add(regular) });
    await writer.transaction({ writes: [write(mixed, null)], index: add([mixed]) });
    await writer.transaction({ writes: [write({ ...regular[5], response: 'Provided.' }, 1)] });
    expect(regular.length).toBeGreaterThan(2000);
    expect(lineSchemas(shared)).toEqual([1, 6, 1]);

    build.schema = 5;
    const older = repository(shared, 'old');
    await older.sync();
    const kept = await older.get('question', 'q_mixed');
    expect(kept.ok && kept.value?.envelope.schema).toBe(6);
    const edit = await older.transaction({ writes: [write({ ...mixed, response: 'edited' }, 1)] });
    expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
    const deletes = [{ kind: 'question' as const, id: 'q_mixed', expectedRev: 1 }];
    const removal = await older.transaction({ writes: [], deletes });
    expect(removal.ok).toBe(false);
    const plain = await older.get('question', 'q_7');
    const rev = plain.ok ? plain.value!.rev : 0;
    const edited = { ...regular[7], response: 'Done.' };
    const change = await older.transaction({ writes: [write(edited, rev)] });
    expect(change.ok).toBe(true);
    const unchanged = await older.get('question', 'q_mixed');
    expect(unchanged.ok && unchanged.value?.envelope.data).toEqual(mixed);
  });
});

it('a build without explicit restore choices cannot edit a question with a restored response', async () => {
  const shared = new Memory();
  build.schema = 3;
  const writer = repository(shared, 'new');
  const original = regular[0];
  const typed = { ...original, response: 'Typed answer' };
  const imported = { ...original, response: 'File answer' };
  resultValue(await writer.transaction({ writes: [write(original, null)] }));
  resultValue(await writer.transaction({ writes: [write(typed, 1)] }));
  resultValue(await writer.transaction({ writes: [write(imported, 2)] }));
  resultValue(await writer.transaction({ writes: [{ ...write(typed, 3), beside: true }] }));
  expect(lineSchemas(shared)).toEqual([1, 1, 1, 3]);
  const restored = resultValue(await writer.get('question', original.id));
  expect(restored?.envelope.schema).toBe(3);
  expect(restored?.conflict).toHaveLength(2);

  // Drop the flag at the read boundary to exercise the older build's normal same-draft folding.
  const read = shared.read.bind(shared);
  vi.spyOn(shared, 'read').mockImplementation((name) => {
    const raw = read(name);
    if (!name.endsWith('.jsonl') || !raw) return raw;
    return raw.split('\n').map((text) => {
      if (!text) return text;
      const line = JSON.parse(text) as Line;
      const recs = line.recs.map(({ beside: _beside, ...record }) => record);
      return JSON.stringify({ ...line, recs });
    }).join('\n');
  });
  build.schema = 2;
  const older = repository(shared, 'old');
  await older.sync();
  const folded = resultValue(await older.get('question', original.id))!;
  expect(folded.conflict).toBeUndefined();
  expect(folded.envelope).toMatchObject({ schema: 3, data: imported });
  const edit = await older.transaction({ writes: [write({ ...imported, response: 'Edited' }, folded.rev)] });
  expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
});

it('schema-5 writer cannot update or delete a schema-6 record', async () => {
  const shared = new Memory();
  const data = {
    ...regular[0], response: ['The ratio is 1.35x.', { cite: 1, before: ' ' }], provenance: mixed.provenance,
  };
  const line: Line = {
    v: 1, pc: 'fixture', seq: 1, at: stamp, by: 'pc', from: 'fixture', schema: 6,
    recs: [
      { kind: 'question', id: data.id, ver: 'fixture.1.0', base: [], data, schema: 6 },
      { kind: 'question', id: regular[1].id, ver: 'fixture.1.1', base: [], data: regular[1], schema: 1 },
    ],
  };
  shared.write('changes-fixture-d1-0001.jsonl', JSON.stringify(line) + '\n');

  build.schema = 5;
  const older = repository(shared, 'old');
  const before = [...shared.files];
  const edit = await older.transaction({ writes: [write({ ...data, response: 'Changed.' }, 1)] });
  expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
  const deletes = [{ kind: 'question' as const, id: data.id, expectedRev: 1 }];
  const deletion = await older.transaction({ writes: [], deletes });
  expect(!deletion.ok && deletion.error).toEqual({ kind: 'rejected', message: newer });
  expect([...shared.files]).toEqual(before);
  resultValue(await older.transaction({ writes: [write({ ...regular[1], response: 'Confirmed.' }, 1)] }));
  expect(resultValue(await older.get('question', data.id))?.envelope).toMatchObject({ schema: 6, data });

  build.schema = EARLIER_DRAFT_SCHEMA;
  const current = repository(shared, 'current');
  resultValue(await current.transaction({ writes: [write({ ...data, text: 'Does the lock-up ratio apply?' }, 1)] }));
  expect(resultValue(await current.get('question', data.id))?.envelope).toMatchObject({
    schema: 6, data: { response: data.response },
  });
});

it('schema-6 writer cannot change an earlier draft or its snapshots', async () => {
  const shared = new Memory();
  const local = new Memory();
  const open = (label: string) => new LogRepository({
    shared, local, label, user: () => label, clock: () => stamp, newId: () => label,
  });
  build.schema = EARLIER_DRAFT_SCHEMA;
  const writer = open('writer');
  const data = {
    ...regular[0], draft: { status: 'none', text: '', sources: [], forWording: 'abc',
      earlier: { text: 'Prior draft.', sources: [source], forWording: 'abc' } },
  };
  resultValue(await writer.transaction({ writes: [write(data, null), write(mixed, null)] }));
  const tombstone = { kind: 'question', dealId: 'd1', snapshot: data };
  const op = { state: 'succeeded', inverse: { command: 'RestoreQuestionSnapshot', input: { snapshot: data } } };
  const tombWrite = { kind: 'tombstone' as const, id: 't1', data: tombstone, expectedRev: null };
  const opWrite = { kind: 'op' as const, id: 'op1', data: op, expectedRev: null };
  resultValue(await writer.transaction({ writes: [tombWrite] }));
  resultValue(await writer.transaction({ writes: [opWrite] }));
  await writer.close();
  expect(lineSchemas(shared)).toEqual([7, 7]);

  build.schema = CITED_PIECES_SCHEMA;
  const older = open('older');
  const protectedWrites = [write(data, 1), { ...tombWrite, expectedRev: 1 }, { ...opWrite, expectedRev: 1 }];
  for (const { kind, id } of protectedWrites) {
    expect(resultValue(await older.get(kind, id))?.envelope.schema).toBe(7);
    const edit = await older.transaction({ writes: [{ kind, id, expectedRev: 1, data: {} }] });
    expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
    const removal = await older.transaction({ writes: [], deletes: [{ kind, id, expectedRev: 1 }] });
    expect(!removal.ok && removal.error).toEqual({ kind: 'rejected', message: newer });
  }
  resultValue(await older.transaction({ writes: [write({ ...mixed, text: 'Which ratio applies?' }, 1)] }));
  expect(resultValue(await older.get('question', data.id))?.envelope.data).toEqual(data);
});

it('schema-6 writer cannot strip newly kept draft citation metadata before a redraft', async () => {
  const shared = new Memory();
  build.schema = EARLIER_DRAFT_SCHEMA;
  const writer = repository(shared, 'writer');
  const sources = [{ ...source, draftCitationPrefixLength: 12 }];
  const data = {
    ...regular[0], draft: { status: 'found', text: 'The ratio is 1.35x.', sources, forWording: 'abc' },
  };
  resultValue(await writer.transaction({ writes: [write(data, null)] }));

  build.schema = CITED_PIECES_SCHEMA;
  const older = repository(shared, 'older');
  const unrecognized = { ...data, draft: { ...data.draft, sources: [source] } };
  const edit = await older.transaction({ writes: [write(unrecognized, 1)] });
  expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
  expect(resultValue(await older.get('question', data.id))?.envelope.data).toEqual(data);
});
