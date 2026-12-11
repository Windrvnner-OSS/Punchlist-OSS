// @vitest-environment node
import { it, expect } from 'vitest';
import { sweep } from '../../src/backend/reports';
import { citePresentFinding } from '../../src/backend/reportsKit';
import { memRepo } from '../adapters/memRepo';
import { clock, deal, finding } from './reviewKit';
import { memoWithPresentSources, presentFindingCopies } from '../../src/backend/presentCitations';
import { read } from '../../src/backend/reportRead';
import { confirmPrepared, sourceKey } from '../../src/backend/presentSources';
import { prepareSources } from '../../src/backend/presentSources';
import { kit, room } from './reportsFixtures';

it('passes the path sources with the report sort request', async () => {
  const docs = [room()[0]];
  const { k } = kit(docs);
  const inputs: unknown[] = [];
  const ask = k.ask;
  k.ask = async (input, keys, back) => {
    inputs.push(input);
    return ask(input, keys, back);
  };

  await sweep(k);

  const preparation = (inputs[0] as { preparation?: { sources: { rec: { docId: string } }[] } })
    .preparation;
  expect(preparation?.sources.map(({ rec }) => rec.docId)).toEqual([docs[0].docId]);
});

it('passes the sent report preparation with the report read request', async () => {
  const docs = [room().find(({ name }) => name === 'Independent Engineer Report.pdf')!];
  const { k } = kit(docs);
  const inputs: unknown[] = [];
  const ask = k.ask;
  const send = k.send;
  k.ask = async (input, keys, back) => {
    inputs.push(input);
    return ask(input, keys, back);
  };
  k.send = async (rec, share) => {
    const sent = await send(rec, share, k.models.standard);
    if (!sent) return null;
    return { ...sent, preparation: prepareSources([
      { dealId: 'd1', rec, file: sent.files[0] },
    ]) };
  };

  await sweep(k);

  const read = inputs.map((input) => input as { kind: string; preparation?: {
    sources: { rec: { docId: string }; file?: string }[];
  } }).find(({ kind }) => kind === 'report');
  expect(read?.preparation?.sources.map(({ rec, file }) => [rec.docId, file]))
    .toEqual([[docs[0].docId, `file:${docs[0].docId}`]]);
});


it('does not record a family’s selected draft after dispatch withholds it', async () => {
  const [record, gone] = room().slice(0, 2);
  const { k } = kit([record, gone]);
  const send = k.send;
  const text = `Current draft: ${gone.docId}`;
  k.family = () => ({
    text, selected: gone.docId, handles: [gone.docId],
    prepared: {
      sources: [{ dealId: k.dealId, rec: gone }],
      part: { text, project: (keys) => keys.has(sourceKey(k.dealId, gone.docId)) ? '' : text },
    },
  });
  k.send = async (rec, share, model) => {
    const sent = await send(rec, share, model);
    if (!sent) return null;
    const preparation = prepareSources([{ dealId: k.dealId, rec, file: sent.files[0] }]);
    return { ...sent, preparation };
  };
  k.ask = async (input) => {
    const dispatch = await confirmPrepared(input, async () => ({
      present: [record.docId], missing: [{ docId: gone.docId, reason: 'Current draft is unavailable.' }],
    }), () => {});
    expect(dispatch.prompt).not.toContain(gone.docId);
    return { advisor: 'Test advisor', issues: [] };
  };
  const result = await read(k, record, [], false);
  expect(result).toMatchObject({ doc: record.docId, issues: [] });
  expect(result).not.toHaveProperty('current');
});

it('does not copy a report citation after its file leaves', async () => {
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Report issue');
  const [report] = room();
  const missing: string[] = [];
  const copied = await citePresentFinding({ repo, clock }, 'f_1', 'd1',
    [{ doc: report.name, docId: report.docId, loc: 'p. 1' }],
    async () => ({ present: [], missing: [{ docId: report.docId, reason: 'Report is unavailable.' }] }),
    (_, reason) => missing.push(reason));
  expect(copied).toBe(true);
  const saved = await repo.get('finding', 'f_1');
  expect(saved.ok && saved.value?.envelope.data).toMatchObject({ sources: [] });
  expect(missing).toEqual(['Report is unavailable.']);
});

it('copy renumber leaves literal and stored pieces untouched', () => {
  const sources = [
    { docId: 'a', doc: 'A.pdf', loc: 'p. 1' },
    { docId: 'b', doc: 'B.pdf', loc: 'p. 2' },
  ];
  const body = [['Literal [^2] evidence', { cite: 1, before: ' ' }, { cite: 2, before: ' ' }]];
  const copies = presentFindingCopies('d1', [{ body, sources }], new Set([sourceKey('d1', 'a')]));
  expect(copies).toEqual([{ body: [['Literal [^2] evidence', { cite: 1, before: ' ' }]], sources: [sources[1]] }]);
  expect(body[0]).toEqual(['Literal [^2] evidence', { cite: 1, before: ' ' }, { cite: 2, before: ' ' }]);
  expect(sources).toHaveLength(2);
});

it('risk write-up renumbers after losing the first source', async () => {
  const sources = [
    { docId: 'a', doc: 'A.pdf', loc: 'p. 1' },
    { docId: 'b', doc: 'B.pdf', loc: 'p. 2' },
  ];
  const memo = { risks: [{ title: 'Risk', findings: ['f1'], body: ['X [^2]'], sources }] };
  const copy = await memoWithPresentSources(async () => ({
    present: ['b'], missing: [{ docId: 'a', reason: 'Removed' }],
  }), () => {}, 'd1', memo);
  expect(copy.risks[0]).toMatchObject({ body: ['X [^1]'], sources: [sources[1]] });
  expect(memo.risks[0]).toMatchObject({ body: ['X [^2]'], sources });
});
