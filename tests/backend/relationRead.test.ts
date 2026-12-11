// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { control } from '../../src/control';
import { ok } from '../../src/domain/result';
import { type ErrorNote, installErrorNotes } from '../../src/ports/errorNotes';
import type { FailureLine } from '../../src/ports/failures';
import { checkedRelations, mergeRelations } from '../../src/backend/relationRead';
import { draftOf, families } from '../../src/backend/families';
import { relationPrompt } from '../../src/backend/fencedPrompts';
import { tokensOf } from '../../src/backend/limits';
import { currentStopSignal } from '../../src/backend/signInToken';
import { stopCut } from '../../src/backend/stopCut';
import { deferred } from '../fixtures/deferred';
import { clock, keepLines, pc, tmp } from './docsKit';
import { ask, sentNames, setup } from './aiKit';
import { affectedAs, affectsShown, checkLines, deal, doc, itemsIn, Mem, OK, val } from './reviewKit';

import { shownIn, subjectIn } from './relationReadFixture';

vi.setConfig(processDeadlines('hookTimeout'));

const isRelation = (prompt: string) => prompt.startsWith('Judge document relations.');
const independent = { same: [], reason: 'Distinct documents.' };
const none = { ...independent, comparison: null };

it('fences undescribed candidate evidence after the background description', async () => {
  const subject = doc(1, 'A.pdf');
  const peer = doc(2, 'B.pdf', { words: ['available evidence'] });
  const recs = { d1: [subject, peer] };
  const fixture = setup(() => ({ ...none, same: [peer.docId, subject.docId, 'unknown'] }), recs, {
    describes: true, relate: true, describe: () => ({ summary: 'Read evidence', keywords: ['draft'] }),
  });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(recs.d1[0]).toMatchObject({
    summary: 'Read evidence', relations: { same: [peer.docId], reason: none.reason },
  });
  const prompt = fixture.calls.find((call) => isRelation(call.prompt))?.prompt;
  expect(prompt).toContain(`BEGIN DOCUMENT TEXT ${peer.docId}\n`);
  expect(prompt).toContain('available evidence');
});

it('keeps a negative relation read after the arrival description without describing the file again', async () => {
  const recs = { d1: [doc(1, 'A.pdf', { summary: 'Earlier', relations: { same: [], reason: 'Earlier read' } })] };
  const fixture = setup((call) => isRelation(call.prompt)
    ? none : { items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) }, recs, {
    describes: true, relate: true,
    checklist: () => ({ broad: [{ id: 'b1', text: 'The agreement is available.' }], product: [], sector: [] }),
    affects: (call) => ({
      descriptions: affectsShown(call).docs.map((docId) => ({ docId, summary: 'Arrival', keywords: [] })),
      ...affectedAs(call, 'C1 N1'),
    }),
  });
  await deal(fixture.repo);
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.settled();
  recs.d1.push(doc(2, 'B.pdf'));
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.described('d1');
  expect(recs.d1[1]).toMatchObject({ summary: 'Arrival', relations: { same: [], reason: none.reason } });
  expect(fixture.calls.filter((call) => isRelation(call.prompt))).toHaveLength(1);
  expect(fixture.describeCalls).toHaveLength(0);
});

it('replays a failure without erasing the prior proposal, then resets attempts on success', () => {
  const root = tmp();
  const subject = doc(1, 'A.pdf', { summary: 'Kept' });
  keepLines(root, [{ ...subject, v: 1, pc: 'office', at: clock() }]);
  const { docs } = pc(root, 'office');
  docs.relate?.('d1', subject.docId, {
    same: [], comparison: { revised: null, original: null }, reason: 'Marked',
  }, ['arrival']);
  docs.unrelated?.('d1', subject.docId);
  expect(pc(root, 'home').docs.records('d1')[0]).toMatchObject({
    summary: 'Kept', relations: { reason: 'Marked' }, relationAttempt: { tries: 1 }, relationRound: ['arrival'],
  });
  docs.relate?.('d1', subject.docId, { same: [], reason: 'Ordinary' });
  const replay = pc(root, 'home').docs.records('d1')[0];
  expect(replay.relations).toEqual({ same: [], reason: 'Ordinary' });
  expect(replay.relationAttempt).toBeUndefined();
});

it.each(['input', 'output'])('fits all 500 candidates under the %s budget in stable batches', async (limit) => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Comparison.' });
  const evidence = 'Complete candidate evidence. '.repeat(limit === 'input' ? 50 : 1);
  const peers = Array.from({ length: 500 }, (_, index) =>
    doc(index + 2, `Evidence ${index}.pdf`, { summary: evidence, relations: independent }));
  const recs = { d1: [subject, ...peers] };
  const output = limit === 'output' ? 1_000 : control.limits.outputTokens;
  const fixture = setup((call, index) => {
    const same = shownIn(call.prompt);
    const [first, second] = same;
    const result = { same, comparison: { revised: first, original: index === 1 ? null : second },
      reason: 'Compared evidence.' };
    expect(tokensOf(JSON.stringify(result))).toBeLessThan(output);
    return result;
  }, recs, { describes: true, relate: true });
  fixture.svc.outputLimit = () => output;
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls.length).toBeGreaterThan(1);
  for (const call of fixture.calls) {
    expect(tokensOf(`${call.system}\n${call.prompt}`)).toBeLessThan(control.limits.inputTokens);
  }
  expect(recs.d1[0].relations?.same).toHaveLength(500);
  expect(new Set(recs.d1[0].relations?.same)).toEqual(new Set(peers.map(({ docId }) => docId)));
  expect(recs.d1[0].relations?.comparison).toEqual({
    revised: shownIn(fixture.calls[0].prompt)[0], original: shownIn(fixture.calls[1].prompt)[1],
  });
});

it.each([
  ['empty', ''],
  ['malformed', 'not JSON'],
  ['unknown candidate', { ...none, same: ['doc_unknown'] }],
  ['duplicate comparison sides', { ...none, comparison: { revised: 'peer', original: 'peer' } }],
  ['unknown comparison sides with a valid draft', {
    ...none, same: ['peer'], comparison: { revised: 'unshown', original: null },
  }],
  ['duplicate comparison sides with a valid draft', {
    ...none, same: ['peer'], comparison: { revised: 'peer', original: 'peer' },
  }],
])('does not save a negative relation for a %s reply', async (_label, reply) => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Prior description.' });
  const recs = { d1: [subject, doc(2, 'Peer.pdf', { docId: 'peer' })] };
  const fixture = setup(() => reply, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls).toHaveLength(3);
  expect(recs.d1[0].relations).toBeUndefined();
  expect(recs.d1[0].relationAttempt?.tries).toBe(1);
});

it('does not commit a partial replacement when a later batch fails', async () => {
  const subject = doc(1, 'Subject.pdf', {
    summary: 'Marked comparison',
    relationRound: [doc(1, 'Subject.pdf').docId, doc(2, 'Peer.pdf').docId],
    relations: { same: [], comparison: { revised: null, original: null }, reason: 'Kept evidence' },
  });
  const peer = doc(2, 'Peer.pdf', { summary: 'First batch' });
  const arrival = doc(3, 'Arrival.pdf', { summary: 'Long complete evidence. '.repeat(100_000) });
  const recs = { d1: [subject, peer] };
  let sent = 0;
  const fixture = setup((call) => {
    sent++;
    return shownIn(call.prompt).includes(arrival.docId) ? 'not JSON' : {
      ...none, comparison: { revised: peer.docId, original: null },
    };
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(sent).toBe(0);
  recs.d1.push(arrival);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(sent).toBeGreaterThan(1);
  expect(recs.d1[0].relations?.reason).toBe('Kept evidence');
  expect(recs.d1[0].relationAttempt?.tries).toBe(1);
  const attempts = sent;
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(sent).toBe(attempts);
});

it('discards a candidate that leaves before the reply commits', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Draft' });
  const peer = doc(2, 'Peer.pdf');
  const kept = doc(3, 'Kept.pdf', { relations: independent });
  const recs = { d1: [subject, peer, kept] };
  const fixture = setup(() => {
    recs.d1 = [subject, kept];
    return { ...none, same: [peer.docId, kept.docId] };
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(recs.d1[0].relations?.same).toEqual([kept.docId]);
});

it('does not dispatch evidence that becomes shut after the first batch', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Read' });
  const first = doc(2, 'A.pdf', { summary: 'First batch.', relations: independent });
  const later = doc(3, 'B.pdf', { summary: 'Metadata before closure. '.repeat(50_000) });
  const recs = { d1: [subject, first, later] };
  const fixture = setup((call) => {
    if (shownIn(call.prompt).includes(first.docId)) recs.d1 = [subject, first];
    return none;
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.calls[0].prompt).not.toContain('Metadata before closure.');
  expect(recs.d1[0].relations).toEqual({ same: [], reason: none.reason });
});

it('retries an exhausted relation in a subsequent eligible run without rereading the document', async () => {
  const subject = doc(1, 'Subject.pdf', {
    summary: 'Already read', relationAttempt: { tries: 3, at: clock() },
  });
  const recs = { d1: [subject] };
  const fixture = setup(() => none, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.described('d1');
  expect(recs.d1[0].relations).toEqual({ same: [], reason: none.reason });
  expect(recs.d1[0].relationAttempt).toBeUndefined();
  expect(fixture.describeCalls).toHaveLength(0);
});

it('keeps an outage pending for the next eligible run without charging a failed document attempt', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Already described' });
  const recs = { d1: [subject] };
  let online = false;
  const fixture = setup(() => {
    if (!online) throw Object.assign(new Error('Service unavailable'), { code: 'unreachable' });
    return none;
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(recs.d1[0].relationAttempt).toBeUndefined();
  online = true;
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.described('d1');
  expect(recs.d1[0].relations).toBeUndefined();
  fixture.ai.watchDeals();
  await fixture.ai.settled();
  expect(recs.d1[0].relations).toEqual({ same: [], reason: none.reason });
  await fixture.ai.close();
});

it('splits a provider refusal into smaller batches without losing a candidate', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Agreement' });
  const peers = [doc(2, 'A.pdf', { relations: independent }), doc(3, 'B.pdf', { relations: independent })];
  const recs = { d1: [subject, ...peers] };
  const fixture = setup((call) => {
    const same = shownIn(call.prompt);
    if (same.length > 1) throw Object.assign(new Error('Request too large'), { code: 'toolong' });
    return { ...none, same };
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls.map((call) => shownIn(call.prompt).length)).toEqual([2, 1, 1]);
  expect(recs.d1[0].relations?.same).toEqual(peers.map(({ docId }) => docId));
});

it.each([
  ['timeout', () => new Error('Model read timed out'), 3],
  ['refusal', () => Object.assign(new Error('Provider rejected the request'), { status: 400 }), 1],
])('retains a %s as a failed read', async (_label, error, calls) => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Existing description' });
  const failures: FailureLine[] = [];
  const fixture = setup(() => { throw error(); }, { d1: [subject] }, {
    describes: true, relate: true,
    failures: {
      record: (line) => {
        failures.push(line);
        return ok(undefined);
      },
      read: () => failures,
    },
  });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls).toHaveLength(calls);
  expect(fixture.recs.d1[0]).toMatchObject({ summary: subject.summary, relationAttempt: { tries: 1 } });
  expect(fixture.recs.d1[0].relations).toBeUndefined();
  expect(failures[0].cause).toContain(error().message);
  expect(failures[0].cause).toContain(fixture.calls[0].model);
  expect(failures[0].cause).toContain(control.models.service);
});

it('a competing PC skips a held read, while host stop releases the claim without recording a failure', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Existing description' });
  const recs = { d1: [subject] };
  const shared = new Mem();
  const entered = deferred<void>();
  const stopping = new AbortController();
  const first = setup(() => none, recs, {
    describes: true, relate: true, shared, installId: 'first', stopping: stopping.signal,
  });
  const second = setup(() => none, recs, { describes: true, relate: true, shared, installId: 'second' });
  await deal(first.repo);
  await deal(second.repo);
  first.svc.script = async () => {
    const stop = currentStopSignal();
    const done = new Promise<void>((resolve) => stop?.addEventListener('abort', () => resolve(), { once: true }));
    entered.resolve();
    await done;
    throw stopCut(undefined, stop?.reason);
  };
  first.ai.describeSoon('d1', [subject.docId]);
  await entered.promise;
  second.ai.describeSoon('d1', [subject.docId]);
  await second.ai.described('d1');
  expect(second.calls).toHaveLength(0);
  stopping.abort(new Error('Host stopping'));
  await first.ai.settled();
  expect(recs.d1[0].relationAttempt).toBeUndefined();
  expect(recs.d1[0].relations).toBeUndefined();
  expect(checkLines(shared).some((line) => line.release?.keys.includes(`relate:${subject.docId}`))).toBe(true);
  second.ai.describeSoon('d1', [subject.docId]);
  await second.ai.described('d1');
  expect(second.calls).toHaveLength(0);
  second.ai.watchDeals();
  await second.ai.settled();
  expect(recs.d1[0].relations).toEqual({ same: [], reason: none.reason });
  await second.ai.close();
  await first.ai.close();
});

it('retries an unresolved comparison on another host only when the roster gained an ID', async () => {
  const subject = doc(1, 'Subject.pdf', {
    summary: 'Comparison',
    relations: { same: [], comparison: { revised: null, original: null }, reason: 'Unresolved' },
  });
  const earlier = doc(2, 'Earlier.pdf');
  const departure = doc(3, 'Departure.pdf');
  const arrival = doc(4, 'Arrival.pdf');
  const recs = { d1: [{ ...subject, relationRound: [subject.docId, earlier.docId, departure.docId] }, earlier] };
  const fixture = setup(() => ({
    ...none, comparison: { revised: arrival.docId, original: earlier.docId },
  }), recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.calls).toHaveLength(0);
  recs.d1.push(arrival);
  const next = setup(() => ({
    ...none, comparison: { revised: arrival.docId, original: earlier.docId },
  }), recs, { describes: true, relate: true });
  await deal(next.repo);
  next.ai.describeSoon('d1', [subject.docId]);
  await next.ai.described('d1');
  expect(recs.d1[0].relations?.comparison).toEqual({ revised: arrival.docId, original: earlier.docId });
});

it('does not expose a hidden family key or machine identifiers in candidate evidence', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Draft' });
  const peer = doc(2, 'Peer.pdf', { times: { 'machine-private': { modified: 17 } } });
  const date = '2026-01-01T00:00:00.000Z';
  const fixture = setup(() => none, { d1: [subject, peer] }, {
    describes: true, relate: true,
    linksNow: () => [{
      inConflict: false,
      link: {
        id: 'link', rev: 0, createdAt: date, updatedAt: date, dealId: 'd1', docId: peer.docId,
        mode: 'linked', family: 'doc_hidden_family_key', current: false,
      },
    }],
  });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  const prompt = fixture.calls[0].prompt;
  expect(prompt).toContain('"mode":"linked"');
  expect(prompt).toContain('"modified":17');
  expect(prompt).not.toContain('doc_hidden_family_key');
  expect(prompt).not.toContain('machine-private');
});

it('chooses the next checked comparison if the first batch’s endpoints departed', async () => {
  const subject = doc(1, 'Subject.pdf', { summary: 'Comparison' });
  const earlier = doc(2, 'A.pdf', { summary: 'First evidence' });
  const later = doc(3, 'B.pdf', { summary: 'Second complete evidence. '.repeat(50_000) });
  const recs = { d1: [subject, earlier, later] };
  const fixture = setup((call) => {
    const [revised] = shownIn(call.prompt);
    if (revised === later.docId) recs.d1 = [subject, later];
    return { ...none, comparison: { revised, original: null } };
  }, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(recs.d1[0].relations?.comparison).toEqual({ revised: later.docId, original: null });
});

it('waits for a usable base description even when description attempts are exhausted', async () => {
  const subject = doc(1, 'Subject.pdf', { undescribed: { tries: control.limits.describeTries, at: clock() } });
  const root = tmp();
  keepLines(root, [{ ...subject, pc: 'office', v: 1, at: clock(), tried: control.limits.describeTries }]);
  const { docs } = pc(root, 'office');
  const recs = { d1: docs.records('d1') };
  const fixture = setup(() => none, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(fixture.describeCalls).toHaveLength(0);
  expect(fixture.calls).toHaveLength(0);
  docs.describe('d1', subject.docId, { summary: 'Description kept by another reader.', keywords: [] });
  recs.d1 = pc(root, 'home').docs.records('d1');
  fixture.ai.describeSoon('d1', [subject.docId]);
  await fixture.ai.described('d1');
  expect(recs.d1[0].relations).toEqual({ same: [], reason: none.reason });
  expect(fixture.describeCalls).toHaveLength(0);
});

it('tells the model to consider the folder path alongside document evidence', () => {
  const prompt = relationPrompt('Subject evidence', ['Candidate evidence']);
  expect(prompt).toMatch(/folder path.*file name.*dates.*description.*similar documents/i);
  expect(prompt).toMatch(/different parties stay separate even when they share a template/i);
  expect(prompt).toMatch(/reports for different periods are separate/i);
  expect(prompt).toContain('Subject:\nSubject evidence');
  expect(prompt).toContain('Candidates:\nCandidate evidence');
});

it('keeps look-alike names ordinary without relation evidence', async () => {
  const names = [
    'Services Agreement - Doe.pdf', 'Services Agreement - Roe.pdf',
    'March Budget.pdf', 'March Actual.pdf', 'Peer comparison.pdf', 'Agreement redline.pdf',
  ];
  const records = names.map((name, index) => doc(index + 1, name, { summary: 'Document available.' }));
  const recs = { d1: records };
  const fixture = setup(() => none, recs, { describes: true, relate: true });
  await deal(fixture.repo);
  expect(families(records.map((record) => draftOf(record)))).toEqual([]);

  fixture.ai.describeSoon('d1', records.map(({ docId }) => docId));
  await fixture.ai.described('d1');

  expect(new Set(fixture.calls.map(({ prompt }) => subjectIn(prompt)))).toEqual(
    new Set(records.map(({ docId }) => docId)),
  );
  expect(recs.d1.map(({ relations }) => relations)).toEqual(
    names.map(() => ({ same: [], reason: none.reason })),
  );
  expect(families(recs.d1.map((record) => draftOf(record)))).toEqual([]);
});

it('sends both documents’ locations, dates and stated versions as relation evidence', async () => {
  const places = [
    { folder: 'Room Alpha', rel: 'Legal/Subject.pdf', name: 'Subject.pdf', times: [{ created: 101, modified: 102 }] },
    { folder: 'Room Beta', rel: 'Contracts/Peer.pdf', name: 'Peer.pdf', times: [{ created: 201, modified: 202 }] },
  ];
  const stated = [
    { version: { page: 1, quote: 'Revision A' }, date: { page: 1, quote: '2026-01-04' } },
    { version: { page: 2, quote: 'Revision B' }, date: { page: 2, quote: '2026-02-08' } },
  ];
  const records = places.map(({ times: [times], ...place }, index) =>
    doc(index + 1, place.name, { ...place, times: { pc: times }, stated: stated[index], summary: 'Read' }));
  const fixture = setup(() => none, { d1: records }, { describes: true, relate: true });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', [records[0].docId]);
  await fixture.ai.described('d1');

  const [, subject, candidate] = fixture.calls[0].prompt.split(/\n(?:Subject|Candidates):\n/);
  for (const [index, block] of [subject, candidate].entries()) {
    const { docId } = records[index];
    const [start, json, end] = block.trim().split('\n');
    expect(start).toBe(`BEGIN DOCUMENT TEXT ${docId}`);
    expect(end).toBe(`END DOCUMENT TEXT ${docId}`);
    expect(JSON.parse(json)).toMatchObject({ places: [places[index]], stated: stated[index] });
  }
});

it.each([
  ['empty input', ''],
  ['malformed JSON', '{broken'],
  ['unshown draft', { ...none, same: ['outside'] }],
  ['non-string draft ID', { ...none, same: [3] }],
  ['unshown comparison', { ...none, same: ['peer'], comparison: { revised: 'outside', original: null } }],
  ['equal comparison sides', { ...none, same: ['peer'], comparison: { revised: 'peer', original: 'peer' } }],
])('checkedRelations rejects %s', (_label, raw) => {
  expect(checkedRelations(raw, new Set(['peer']))).toBeNull();
});

const marked = { revised: null, original: null };
const identified = { revised: 'revised', original: 'original' };

it.each([
  { name: 'null then both', first: marked, second: identified, expected: identified },
  { name: 'both then null', first: identified, second: marked, expected: identified },
  {
    name: 'one side from each batch',
    first: { revised: 'revised', original: null },
    second: { revised: null, original: 'original' },
    expected: identified,
  },
  {
    name: 'conflicting sides',
    first: identified,
    second: { revised: 'other-revised', original: 'other-original' },
    expected: identified,
  },
  {
    name: 'the same ID on opposite sides',
    first: { revised: null, original: 'original' },
    second: { revised: 'original', original: null },
    expected: { revised: null, original: 'original' },
  },
])('merges validated comparison endpoints with $name', ({ first, second, expected }) => {
  const proposals = [first, second].map((comparison, index) => ({
    same: [], candidates: Object.values(comparison).filter((id) => id !== null),
    comparison, reason: `Batch ${index + 1} evidence`,
  }));
  const shown = new Set(proposals.flatMap(({ candidates }) => candidates));
  expect(mergeRelations(proposals, shown)).toEqual({
    same: [], comparison: expected, reason: 'Batch 1 evidence\nBatch 2 evidence',
  });
});

it('notes conflicting validated endpoints without replacing the first answers', () => {
  const notes: ErrorNote[] = [];
  const candidates = ['revised', 'original', 'other-revised', 'other-original'];
  installErrorNotes((note) => notes.push(note));
  try {
    const proposals = [
      { ...none, comparison: identified, candidates: candidates.slice(0, 2) },
      {
        ...none,
        comparison: { revised: 'other-revised', original: 'other-original' },
        candidates: candidates.slice(2),
      },
    ];
    expect(mergeRelations(proposals, new Set(candidates))?.comparison).toEqual(identified);
    expect(notes.map(({ text }) => text)).toEqual([
      expect.stringContaining('other-revised'),
      expect.stringContaining('other-original'),
    ]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps only shown IDs and accepts an explicitly unknown comparison', () => {
  const shown = new Set(['peer']);
  const comparison = { revised: null, original: null };
  expect(checkedRelations({ ...none, same: ['outside', 'peer', 'peer'], comparison }, shown)).toEqual({
    same: ['peer'], comparison, reason: none.reason,
  });
  expect(checkedRelations({ ...none, comparison: { revised: 'peer', original: 'outside' } }, shown))
    .toMatchObject({ comparison: { revised: 'peer', original: null } });
});

function agreementRoom() {
  const folder = 'Supply agreements';
  return ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((label, index) => {
    const name = `${label}.pdf`;
    return doc(index + 1, name, { rel: `${folder}/${name}`, summary: 'Supply agreement evidence' });
  });
}

it('groups separate agreements in one folder and sends the comparison with its clean draft', async () => {
  const records = agreementRoom();
  const [first, middle, revised, earlierOther, laterOther, finalOther, comparison] = records;
  const firstAgreement = [first, middle, revised].map(({ docId }) => docId);
  const secondAgreement = [earlierOther, laterOther, finalOther].map(({ docId }) => docId);
  const parent = new Map(records.map(({ docId }, index) => [docId, index < 3 ? firstAgreement : secondAgreement]));
  const recs = { d1: records };
  const fixture = setup((call) => {
    const id = subjectIn(call.prompt);
    expect(shownIn(call.prompt)).toEqual(records.map(({ docId }) => docId).filter((peer) => peer !== id));
    if (id === comparison.docId) {
      return { ...none, comparison: { revised: revised.docId, original: middle.docId } };
    }
    return { ...none, same: parent.get(id)!.filter((peer) => peer !== id) };
  }, recs, {
    describes: true, relate: true,
    turn: () => ({ text: 'Read the evidence.', sources: [] }),
  });
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', records.map(({ docId }) => docId));
  await fixture.ai.described('d1');

  const groups = families(recs.d1.map((record) => draftOf(record)));
  expect(groups.map(({ drafts }) => drafts.map(({ docId }) => docId))).toEqual([firstAgreement, secondAgreement]);
  expect(recs.d1[0].relations?.candidates).toEqual(records.slice(1).map(({ docId }) => docId));
  val(await fixture.ai.answer(ask('Read the comparison', {
    attachments: [{ doc: comparison.name, docId: comparison.docId }],
  })));
  expect(sentNames(fixture.turns.at(-1)!)).toEqual([revised.name, comparison.name]);
});
