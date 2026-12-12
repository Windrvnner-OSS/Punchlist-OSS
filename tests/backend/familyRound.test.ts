import { readRetryPolicy, familyReadRetries } from '../../src/backend/documentReadRetry';
import { expect, it } from 'vitest';
import { evidenceOf } from '../../src/backend/familyEvidence';
import {
  admittedFamilies, familyComponents, familyFingerprint, familyRound, familyScoreTrigger, familyViews,
} from '../../src/backend/familyRound';
import { documentJournal } from '../../src/backend/documentJournal';
import { families } from '../../src/backend/families';
import { Mem } from '../adapters/memRepo';
import { cleanFamilyDecision } from '../../src/backend/familySettlement';
import type { FamilyObservation, FamilyOutcome } from '../../src/backend/familyJournal';

function evidence(docId: string, name = 'Agreement.pdf') {
  return evidenceOf({ docId, name, hash: docId, folder: 'room', rel: name, size: 1 },
    { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!;
}

function outcome(...ids: string[]): FamilyOutcome {
  const component = familyComponents(ids.map((id) => evidence(id)))[0];
  return {
    kind: 'family', input: ids, fingerprint: familyFingerprint(component, []),
    families: [cleanFamilyDecision(ids.map((id) => [id]), ids.at(-1))], comparisons: [], scores: [],
    checkedMeaning: [[ids[0], ids[1]]], comparisonCandidates: [], gone: [],
  };
}

it.each([false, true])('admits the current superset regardless of obsolete subset arrival %s', (reverse) => {
  const components = familyComponents(['a', 'b', 'c'].map((id) => evidence(id)));
  const outcomes = [outcome('a', 'b'), outcome('a', 'b', 'c')];
  expect(admittedFamilies(components, reverse ? outcomes.reverse() : outcomes)).toEqual([outcome('a', 'b', 'c')]);
  expect(admittedFamilies(components, [outcome('a', 'b')])).toEqual([]);
});

it('admits the split component and expires only the outcome whose evidence changed', () => {
  const components = familyComponents([evidence('a'), evidence('b'), evidence('c', 'Schedule.pdf')]);
  expect(admittedFamilies(components, [outcome('a', 'b', 'c'), outcome('a', 'b')])).toEqual([outcome('a', 'b')]);
  const changed = familyComponents([evidence('a'), { ...evidence('b'), gone: true }]);
  expect(admittedFamilies(changed, [outcome('a', 'b')])).toEqual([]);
});

it('uses the settled score snapshot and reopens only across the provisional margin with checked guards', () => {
  const component = familyComponents([evidence('a'), evidence('b')])[0];
  const settled = { ...outcome('a', 'b'), families: [] };
  const pair = '["a","b"]';
  const scores = (score: number) => new Map([[pair, score]]);
  expect(admittedFamilies([component], [settled])).toEqual([settled]);
  expect(familyScoreTrigger(component, settled, scores(0.81))).toBe(false);
  expect(familyScoreTrigger(component, { ...settled, checkedMeaning: [] }, scores(0.99))).toBe(false);
  expect(familyScoreTrigger(component, settled, scores(0.99))).toBe(true);
  expect(familyScoreTrigger(component, outcome('a', 'b'), scores(0.99))).toBe(false);
  expect(familyScoreTrigger(component, outcome('a', 'b'), scores(0.5))).toBe(true);
});

it('keeps a checked rejection, defers a shut component and rechecks a contradictory shared score once', async () => {
  const { office, home, run, view, seen } = roundFixture();
  await run(office, false);
  expect(seen).toEqual([]);
  await run(office);
  expect(seen).toEqual(['slice']);
  const first = view(office.read('deal')).outcomes[0];
  expect(first.families).toEqual([]);

  home.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.82]] });
  await run(home);
  expect(view(home.read('deal')).outcomes[0].fingerprint).toBe(first.fingerprint);
  expect(seen).toEqual(['slice']);

  home.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  expect(view(office.read('deal')).decisions).toEqual([]);
  await run(office);
  await run(home);
  expect(seen).toEqual(['slice']);
  expect(view(office.read('deal')).decisions).toHaveLength(1);
  expect(view(home.read('deal')).decisions).toEqual(view(office.read('deal')).decisions);
});

function roundFixture() {
  const shared = new Mem();
  const clock = () => '2026-12-09T00:00:00Z';
  const office = documentJournal({ shared, local: new Mem(), installId: 'office', clock });
  const home = documentJournal({ shared, local: new Mem(), installId: 'home', clock });
  const words = ['one', 'two', 'three', 'four', 'five', 'six'];
  office.append('deal', { docId: 'a', hash: 'a', name: 'Agreement.pdf', folder: 'Jan', rel: 'Agreement.pdf', words });
  office.append('deal', {
    docId: 'b', hash: 'b', name: 'Agreement.pdf', folder: 'Feb', rel: 'Agreement.pdf', words: [...words, 'seven'],
  });
  const view = familyViews();
  const seen: string[] = [];
  const lines: FamilyObservation[] = [];
  const reads: string[] = [];
  let now = Date.parse(clock());
  const retries = new Map([office, home].map((peer) => [peer, familyReadRetries(() => now)]));
  const advanceRetry = (attempt = 1) => { now += readRetryPolicy.baseDelayMs * 5 ** (attempt - 1); };
  const restart = (peer: typeof office) => retries.set(peer, familyReadRetries(() => now));
  type Visibility = boolean | string | ((ids: string[]) => boolean);
  const run = (peer: typeof office, visible: Visibility = true, failed?: string, failure?: string) => familyRound({
    read: () => peer.read('deal'), retries: retries.get(peer)!, append: (line) => {
      lines.push(line);
      peer.appendFamily('deal', line);
    },
    claim: async (keys) => keys, release: async () => {}, stopped: () => false,
    visible: async (ids) => typeof visible === 'function' ? visible(ids)
      : visible !== false && (visible === true || !ids.includes(visible)),
    sources: {
      text: async (id) => {
        reads.push(id);
        if (id === failed && failure === 'text') throw new Error('PDF text read failed');
        return id === failed ? null : { text: 'A document with enough shared text for agreement', pages: null };
      },
      markup: async (id) => {
        if (id === failed && failure === 'markup') throw new Error('Word markup conversion failed');
        return null;
      },
    },
    model: async () => ({
      input: 100_000, output: 10_000,
      recordInvented: (handle) => { throw new Error(handle); },
      send: async () => {
        seen.push('slice');
        return { text: '{"decisions":{"families":[],"comparisons":[]}}' };
      },
    }),
  }, view);
  return { office, home, run, view, seen, lines, reads, advanceRetry, restart };
}

function addMarch(office: ReturnType<typeof documentJournal>, name = 'Agreement.pdf') {
  const b = office.read('deal').docs.get('b')!;
  office.append('deal', { ...b, docId: 'c', hash: 'c', folder: 'Mar', name, rel: name });
}

it('settles the paged drafts when a non-paged file shares their words', async () => {
  const { office, run, lines, reads } = roundFixture();
  addMarch(office, 'Agreement.xlsx');
  await run(office, 'c', 'c');
  expect(reads).toEqual(['a', 'b']);
  expect(lines).toMatchObject([{ kind: 'family', input: ['a', 'b'] }]);
});

it.each(['text', 'markup', 'null'])('shares exhausted %s evidence and retries it on restart', async (failure) => {
  const { office, home, run, view, lines, seen, advanceRetry, restart } = roundFixture();
  addMarch(office, failure === 'markup' ? 'Agreement.docx' : 'Agreement.pdf');
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(home, 'a');
  const beforeExhaustion = () => lines.every(({ kind }) => kind !== 'familyReadFailure');
  for (let attempt = 1; attempt <= readRetryPolicy.maxAttempts; attempt++) {
    expect(lines).toEqual([]);
    expect(seen).toEqual([]);
    await run(office, beforeExhaustion, 'c', failure);
    advanceRetry(attempt);
  }
  expect(lines.map(({ kind }) => kind)).toEqual(['familyReadFailure']);
  for (let round = 0; round < 5; round++) {
    await run(round % 2 ? office : home, round % 2 ? true : 'c', 'c', failure);
  }
  expect(lines.map(({ kind }) => kind)).toEqual(['familyReadFailure', 'family']);
  expect(seen).toEqual([]);
  const [settled] = view(office.read('deal')).outcomes;
  expect(settled.families).toHaveLength(1);
  expect(settled.families[0].versions.map(({ id }) => id)).toEqual(['a', 'b']);
  expect(view(home.read('deal')).outcomes).toEqual([settled]);

  restart(home);
  await run(home, true, 'c', failure);
  expect(view(home.read('deal')).outcomes).toEqual([settled]);
  expect(lines).toHaveLength(2);
  restart(home);
  await run(home);
  expect(lines.filter(({ kind }) => kind === 'family')).toHaveLength(2);
  expect(view(office.read('deal')).outcomes).not.toEqual([settled]);
});

it('reads changed shared evidence after the previous fingerprint exhausted its attempts', async () => {
  const { office, home, run, lines, reads, advanceRetry } = roundFixture();
  addMarch(office);
  for (let attempt = 1; attempt <= readRetryPolicy.maxAttempts; attempt++) {
    await run(office, true, 'c', 'text');
    advanceRetry(attempt);
  }
  expect(lines.map(({ kind }) => kind)).toEqual(['familyReadFailure', 'family']);
  const before = reads.filter((id) => id === 'c').length;
  home.append('deal', { docId: 'c', summary: 'Reindexed agreement' });
  await run(office);
  expect(reads.filter((id) => id === 'c')).toHaveLength(before + 1);
  expect(lines.map(({ kind }) => kind)).toEqual(['familyReadFailure', 'family', 'family']);
});

it.each(['hidden', 'transient', 'shared'])('settles unchanged %s evidence at most once', async (kind) => {
  const { office, home, run, seen, lines, reads } = roundFixture();
  addMarch(office);
  if (kind === 'shared') {
    const c = office.read('deal').docs.get('c')!;
    office.append('deal', { ...c, readError: 'Invalid PDF' });
  }
  for (let round = 0; round < 5; round++) {
    await run(round % 2 ? home : office, kind === 'hidden' ? 'c' : true, kind === 'hidden' ? undefined : 'c');
  }
  const settled = kind === 'shared' ? 1 : 0;
  expect(seen).toHaveLength(settled);
  expect(lines).toHaveLength(settled);
  expect(reads.filter((id) => id === 'c')).toHaveLength(kind === 'transient' ? 2 : 0);
  if (kind === 'hidden') {
    await run(office);
    expect(seen).toHaveLength(1);
    expect(lines).toHaveLength(1);
  }
});

it.each(['deadline', 'fingerprint'])('retries a local read after the %s changes', async (trigger) => {
  const { office, run, seen, lines, reads, advanceRetry } = roundFixture();
  addMarch(office);
  await run(office, true, 'c');
  await run(office, true, 'c');
  expect(reads.filter((id) => id === 'c')).toHaveLength(1);
  expect(lines).toEqual([]);
  expect(seen).toEqual([]);

  if (trigger === 'deadline') advanceRetry();
  else office.append('deal', { docId: 'c', summary: 'Updated agreement' });
  await run(office);
  await run(office);
  expect(reads.filter((id) => id === 'c')).toHaveLength(2);
  expect(seen).toEqual(['slice']);
  expect(lines).toHaveLength(1);
});

it('preserves the complete decision across alternating PCs with different hidden members', async () => {
  const { office, home, run, view, lines } = roundFixture();
  addMarch(office);
  for (const [docId, month] of [['a', '01'], ['b', '02'], ['c', '03']]) {
    office.append('deal', { docId, summary: 'Agreement', stated: { date: { quote: `2025-${month}-01`, page: 1 } } });
  }
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99], ['a', 'c', 0.99], ['b', 'c', 0.99]],
  });
  await run(office, 'c');
  await run(home, 'a');
  await run(office, 'c');
  expect(lines).toEqual([]);
  await run(office);
  const complete = view(office.read('deal')).outcomes[0];
  expect(complete.families[0]).toMatchObject({ latestVersionId: 'c' });
  expect(complete.families[0].versions.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  home.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.5], ['a', 'c', 0.5], ['b', 'c', 0.5]],
  });

  for (const [peer, hidden] of [[office, 'c'], [home, 'a'], [office, 'c']] as const) {
    await run(peer, hidden);
    expect(view(peer.read('deal')).outcomes).toEqual([complete]);
  }
  expect(lines).toHaveLength(1);
});

it('settles only the changed component and ignores time-only sightings with unchanged parsed dates', async () => {
  const { office, run, view, seen } = roundFixture();
  const [a, b] = ['a', 'b'].map((id) => office.read('deal').docs.get(id)!);
  office.append('deal', { ...a, docId: 'c', hash: 'c', name: 'Schedule.pdf', rel: 'Schedule.pdf' });
  office.append('deal', { ...b, docId: 'd', hash: 'd', name: 'Schedule.pdf', rel: 'Schedule.pdf' });
  await run(office);
  const outcomes = new Map(view(office.read('deal')).outcomes.map((entry) => [entry.input[0], entry]));
  expect([...outcomes.keys()].sort()).toEqual(['a', 'c']);
  expect(seen).toEqual(['slice']);

  office.append('deal', { ...a, created: Date.parse('2024-01-01') });
  await run(office);
  expect(seen).toEqual(['slice']);
  expect(view(office.read('deal')).outcomes).toEqual([...outcomes.values()]);

  office.append('deal', { docId: 'a', summary: 'A new summary' });
  await run(office);
  expect(seen).toEqual(['slice', 'slice']);
  const latest = new Map(view(office.read('deal')).outcomes.map((entry) => [entry.input[0], entry]));
  expect(latest.get('a')?.fingerprint).not.toBe(outcomes.get('a')?.fingerprint);
  expect(latest.get('c')?.fingerprint).toBe(outcomes.get('c')?.fingerprint);
});

it('keeps a valid same-key outcome when a stale race arrives last', () => {
  const component = familyComponents([evidence('a'), evidence('b')])[0];
  const accepted = outcome('a', 'b');
  const rejection = { ...accepted, families: [] };
  const stale = { ...accepted, fingerprint: 'outdated' };
  expect(admittedFamilies([component], [accepted, rejection, stale])).toEqual([rejection]);
  expect(admittedFamilies([component], [rejection, accepted, stale])).toEqual([accepted]);
});

it('retains the checked family when its latest version goes and rechecks the shared departure', async () => {
  const { office, run, view } = roundFixture();
  for (const [docId, quote] of [['a', '2025-01-01'], ['b', '2025-02-01']]) {
    office.append('deal', { docId, summary: 'Agreement', stated: { date: { quote, page: 1 } } });
  }
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office);
  const before = view(office.read('deal')).outcomes[0];
  expect(before.families[0].latestVersionId).toBe('b');
  office.append('deal', { docId: 'b', left: { folder: 'Feb', rel: 'Agreement.pdf' } });
  expect(view(office.read('deal')).outcomes).toEqual([]);
  expect(view(office.read('deal')).decisions).toEqual(before.families);
  await run(office);
  const after = view(office.read('deal')).outcomes[0];
  expect(after.families).toEqual(before.families);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  const shown = families([
    { docId: 'a', path: 'Jan/Agreement.pdf' }, { docId: 'b', path: 'Feb/Agreement.pdf', gone: true },
  ], [], after.families);
  expect(shown[0].drafts.map(({ docId }) => docId)).toEqual(['a', 'b']);
  expect(shown[0].latestVersionId).toBeUndefined();
});

it('preserves a checked latest after all copies of that revision depart', async () => {
  const { office, run, view } = roundFixture();
  const b = office.read('deal').docs.get('b')!;
  office.append('deal', { ...b, folder: 'Copy' });
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office);
  const checked = view(office.read('deal')).decisions;
  expect(checked).toHaveLength(1);
  office.append('deal', { docId: 'b', left: { folder: 'Feb', rel: b.rel } });
  office.append('deal', { docId: 'b', left: { folder: 'Copy', rel: b.rel } });
  expect(view(office.read('deal')).decisions).toEqual(checked);
  await run(office);
  expect(view(office.read('deal')).outcomes[0]?.gone).toEqual(['b']);
});

it('does not reopen an accepted revision while another rendition still supports it', () => {
  const component = familyComponents(['a', 'b', 'c'].map((id) => evidence(id)))[0];
  const checked = {
    ...outcome('a', 'b', 'c'), families: [cleanFamilyDecision([['a', 'b'], ['c']], 'c')],
    checkedMeaning: [['a', 'c'], ['b', 'c']] as [string, string][],
  };
  const scores = new Map([['["a","c"]', 0.50], ['["b","c"]', 0.90]]);
  expect(familyScoreTrigger(component, checked, scores)).toBe(false);
});

it('narrows nomination when a folder is removed from the shared deal', () => {
  const { office, view } = roundFixture();
  const b = office.read('deal').docs.get('b')!;
  office.append('deal', { ...b, docId: 'c', hash: 'c', folder: 'Removed' });
  const journal = office.read('deal');
  expect(view(journal, ['Jan', 'Feb', 'Removed']).components[0].input).toEqual(['a', 'b', 'c']);
  expect(view(journal, ['Jan', 'Feb']).components[0].input).toEqual(['a', 'b']);
});

it.each([130, 200])('notes every member when a work limit leaves %i documents separate', async (length) => {
  const { installErrorNotes } = await import('../../src/ports/errorNotes');
  const notes: string[] = [];
  const docs = Array.from({ length }, (_, index) => evidence('member-' + index, index + '/Agreement.pdf'));
  installErrorNotes(({ text }) => notes.push(text));
  try {
    familyComponents(docs);
    familyComponents([...docs].reverse());
  } finally {
    installErrorNotes(undefined);
  }
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain('work limit');
  for (const { docId } of docs) expect(notes[0]).toContain('"' + docId + '"');
});

it('notes each oversized term once and retains structural and affordable word pairs', async () => {
  const { installErrorNotes } = await import('../../src/ports/errorNotes');
  const notes: string[] = [];
  const docs = Array.from({ length: 1000 }, (_, index) => ({
    ...evidence(String(index), index < 2 ? 'Shared.pdf' : `File${index}.pdf`),
    words: index < 160 ? ['dense', 'frequent'] : [],
  }));
  docs[1].words.push('rare');
  docs[2].words.push('rare');
  installErrorNotes(({ text }) => notes.push(text));
  try {
    const groups = familyComponents(docs);
    familyComponents([...docs].reverse());
    expect(groups.map(({ pairs }) => pairs)).toEqual([[['0', '1'], ['1', '2']]]);
  } finally {
    installErrorNotes(undefined);
  }
  expect(notes).toHaveLength(2);
  for (const term of ['dense', 'frequent']) {
    expect(notes.some((note) => note.includes(term) && note.includes('160'))).toBe(true);
  }
});
