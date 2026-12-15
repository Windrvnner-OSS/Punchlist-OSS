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

// Drafts that number their own versions settle without the model (#2098).
const numbered = (docId: string) => ({
  version: { quote: 'Draft ' + docId.split('').map((char) => char.charCodeAt(0) - 96).join('.'), page: 1 },
});

function evidence(docId: string, name = 'Agreement.pdf') {
  return evidenceOf({ docId, name, hash: docId, folder: 'room', rel: name, size: 1 },
    { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!;
}

function outcome(...ids: string[]): FamilyOutcome {
  const component = familyComponents(ids.map((id) => evidence(id)))[0];
  return {
    kind: 'family', input: ids, fingerprint: familyFingerprint(component, []),
    families: [cleanFamilyDecision(ids.map((id) => [id]), ids.at(-1))], comparisons: [], scores: [],
    checkedPairs: component.pairs.map(([left, right]) => [left, right]),
    checkedMeaning: [[ids[0], ids[1]]], comparisonCandidates: [], gone: [],
  };
}

it.each([false, true])('admits checked groups independently of arrival order %s', (reverse) => {
  const components = familyComponents(['a', 'b', 'c'].map((id) => evidence(id)));
  const outcomes = [outcome('a', 'b'), outcome('a', 'b', 'c')];
  expect(admittedFamilies(components, reverse ? outcomes.reverse() : outcomes)).toEqual(
    expect.arrayContaining([outcome('a', 'b'), outcome('a', 'b', 'c')]),
  );
  expect(admittedFamilies(components, [outcome('a', 'b')])).toEqual([outcome('a', 'b')]);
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
  expect(familyScoreTrigger(settled, scores(0.81))).toBe(false);
  expect(familyScoreTrigger({ ...settled, checkedMeaning: [] }, scores(0.99))).toBe(false);
  expect(familyScoreTrigger(settled, scores(0.99))).toBe(true);
  expect(familyScoreTrigger(outcome('a', 'b'), scores(0.99))).toBe(false);
  expect(familyScoreTrigger(outcome('a', 'b'), scores(0.5))).toBe(true);
});

it('keeps a checked rejection, defers a shut component and rechecks a contradictory shared score once', async () => {
  const { office, home, run, view, seen } = roundFixture();
  numberDrafts(office);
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

function roundFixture(
  output = 10_000, score?: Parameters<typeof familyRound>[0]['score'], reply?: (call: number, prompt: string) => string,
  stopped: () => boolean = () => false,
) {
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
  type Visibility = boolean | string | ((ids: string[]) => boolean);
  const run = (peer: typeof office, visible: Visibility = true, failed?: string, failure?: string) => familyRound({
    read: () => peer.read('deal'), append: (line) => {
      lines.push(line);
      peer.appendFamily('deal', line);
    },
    claim: async (keys) => keys, release: async () => {}, stopped, score,
    available: async (ids) => new Set(ids.filter((id) => typeof visible === 'function' ? visible([id])
      : visible !== false && (visible === true || id !== visible))),
    sources: {
      text: async (id) => {
        reads.push(id);
        if (id === failed && failure === 'text') throw new Error('PDF text read failed');
        if (id === failed && failure === 'blank') return { text: '', pages: [''] };
        return id === failed ? null : { text: 'A document with enough shared text for agreement', pages: null };
      },
      markup: async (id) => {
        if (id === failed && failure === 'markup') throw new Error('Word markup conversion failed');
        return null;
      },
    },
    model: async () => ({
      input: 100_000, output, retry: { sleep: async () => {} },
      recordInvented: (handle) => { throw new Error(handle); },
      send: async (prompt: string) => {
        seen.push('slice');
        return { text: reply?.(seen.length, prompt) ?? '{"decisions":{"families":[],"comparisons":[]}}' };
      },
    }),
  }, view);
  return { office, home, run, view, seen, lines, reads };
}

/** Give drafts a stated version, as a described document does, so code settles them without the model. */
function numberDrafts(office: ReturnType<typeof documentJournal>, ids: string[] = ['a', 'b']) {
  for (const [index, docId] of ids.entries()) {
    office.append('deal', { docId, summary: 'Agreement', stated: { version: { quote: 'Draft ' + (index + 1), page: 1 } } });
  }
}

function addMarch(office: ReturnType<typeof documentJournal>, name = 'Agreement.pdf', words?: string[]) {
  const b = office.read('deal').docs.get('b')!;
  office.append('deal', { ...b, docId: 'c', hash: 'c', folder: 'Mar', name, rel: name, words: words ?? b.words });
}

it('settles the paged drafts when a non-paged file shares their words', async () => {
  const { office, run, lines, reads } = roundFixture();
  addMarch(office, 'Agreement.xlsx');
  await run(office, 'c', 'c');
  expect(reads).toEqual(['a', 'b']);
  expect(lines).toMatchObject([{ kind: 'family', input: ['a', 'b'] }]);
});

it.each(['text', 'markup', 'null', 'blank'])(
  'retries only unsettled %s evidence across rounds and PCs',
  async (failure) => {
  const { office, home, run, view, lines, seen, reads } = roundFixture();
  numberDrafts(office);
  addMarch(office, failure === 'markup' ? 'Agreement.docx' : 'Agreement.pdf');
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office, true, 'c', failure);
  const [settled] = view(office.read('deal')).outcomes;
  expect(settled.families[0].versions.map(({ id }) => id)).toEqual(['a', 'b']);
  await run(home, 'c');
  await run(office, true, 'c', failure);
  expect(view(home.read('deal')).outcomes).toEqual([settled]);
  expect(lines).toHaveLength(1);
  expect(seen).toEqual([]);
  if (failure !== 'markup') expect(reads.filter((id) => id === 'c')).toHaveLength(2);
  await run(home);
  expect(view(office.read('deal')).settled).toContainEqual(settled);
  const after = lines.length;
  const calls = seen.length;
  await run(office);
  expect(lines).toHaveLength(after);
  expect(seen).toHaveLength(calls);
  },
);

it('preserves the complete decision across alternating PCs with different hidden members', async () => {
  const { office, home, run, view, lines } = roundFixture();
  addMarch(office);
  for (const [docId, month] of [['a', '01'], ['b', '02'], ['c', '03']]) {
    office.append('deal', { docId, summary: 'Agreement', stated: { ...numbered(docId), date: { quote: `2025-${month}-01`, page: 1 } } });
  }
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99], ['a', 'c', 0.99], ['b', 'c', 0.99]],
  });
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
  const schedule = { name: 'Schedule.pdf', rel: 'Schedule.pdf', words: ['schedule'] };
  office.append('deal', { ...a, ...schedule, docId: 'c', hash: 'c' });
  office.append('deal', { ...b, ...schedule, docId: 'd', hash: 'd' });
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
    office.append('deal', { docId, summary: 'Agreement', stated: { ...numbered(docId), date: { quote, page: 1 } } });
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
  expect(shown[0]).toMatchObject({ latestVersionId: 'a', missingLatestVersionId: 'b' });
});

it('preserves a checked latest after all copies of that revision depart', async () => {
  const { office, run, view } = roundFixture();
  numberDrafts(office);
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
  const checked = {
    ...outcome('a', 'b', 'c'), families: [cleanFamilyDecision([['a', 'b'], ['c']], 'c')],
    checkedMeaning: [['a', 'c'], ['b', 'c']] as [string, string][],
  };
  const scores = new Map([['["a","c"]', 0.50], ['["b","c"]', 0.90]]);
  expect(familyScoreTrigger(checked, scores)).toBe(false);
});

it('narrows nomination when a folder is removed from the shared deal', () => {
  const { office, view } = roundFixture();
  const b = office.read('deal').docs.get('b')!;
  office.append('deal', { ...b, docId: 'c', hash: 'c', folder: 'Removed' });
  const journal = office.read('deal');
  expect(view(journal, ['Jan', 'Feb', 'Removed']).components[0].input).toEqual(['a', 'b', 'c']);
  expect(view(journal, ['Jan', 'Feb']).components[0].input).toEqual(['a', 'b']);
});

it.each(['hidden', 'text', 'gone'])('settles readable pairs with a %s neighbor', async (kind) => {
  const { office, home, run, view, lines, seen } = roundFixture();
  addMarch(office);
  if (kind === 'gone') office.append('deal', { docId: 'c', left: { folder: 'Mar', rel: 'Agreement.pdf' } });
  await run(office, kind === 'hidden' ? 'c' : true, kind === 'text' ? 'c' : undefined, 'text');
  const settled = view(office.read('deal')).outcomes.find(({ input }) => input.join() === 'a,b');
  expect(settled).toBeDefined();
  await run(home, 'c');
  expect(view(home.read('deal')).outcomes).toContainEqual(settled);
  expect(lines).toHaveLength(1);
  expect(seen).toHaveLength(1);
});

it('keeps a settled pair fingerprint when another readable file changes its evidence', async () => {
  const { office, run, view, lines } = roundFixture();
  addMarch(office, 'Agreement.pdf', ['schedule', 'appendix']);
  numberDrafts(office);
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office);
  const pair = view(office.read('deal')).settled.find(({ input }) => input.join() === 'a,b');
  expect(pair?.families[0].versions.map(({ id }) => id)).toEqual(['a', 'b']);
  office.append('deal', { docId: 'c', summary: 'Changed appendix' });
  expect(view(office.read('deal')).outcomes).toContainEqual(pair);
  await run(office, 'c');
  expect(lines.filter((line) => line.kind === 'family' && line.input.join() === 'a,b')).toHaveLength(1);
});

it('batches a nomination that exceeds the model reply budget without dropping pairs', async () => {
  const { office, run, view, seen, lines } = roundFixture(180);
  const template = office.read('deal').docs.get('b')!;
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (const docId of ids.slice(2)) office.append('deal', { ...template, docId, hash: docId, folder: docId });
  const pairs = ids.flatMap((left, index) => ids.slice(index + 1).map((right): [string, string] => [left, right]));
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: pairs.map(([left, right]) => [left, right, 0.5]),
  });
  await run(office);
  const checked = view(office.read('deal')).settled.flatMap(({ checkedPairs }) => checkedPairs);
  expect(checked.sort()).toEqual(pairs);
  const calls = seen.length;
  const appends = lines.length;
  expect(calls).toBeGreaterThan(1);
  await run(office);
  expect(seen).toHaveLength(calls);
  expect(lines).toHaveLength(appends);
});

it('preserves a checked family when a newly readable neighbor leaves the larger group unresolved', async () => {
  const { office, run, view } = roundFixture();
  numberDrafts(office);
  addMarch(office);
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99], ['b', 'c', 1]],
  });
  await run(office, 'c');
  const before = view(office.read('deal')).decisions;
  expect(before[0].versions.map(({ id }) => id)).toEqual(['a', 'b']);
  await run(office);
  expect(view(office.read('deal')).decisions).toEqual(before);
});

it('scores only pairs whose text can support a revision despite a shared nomination', async () => {
  const scored: (readonly string[])[] = [];
  const { office, run } = roundFixture(10_000, async (pairs) => {
    scored.push(...pairs);
    return { model: 'small', scores: new Map([['["a","b"]', 0.99]]) };
  });
  addMarch(office, 'Agreement.pdf', ['schedule', 'appendix']);
  await run(office);
  expect(scored).toEqual([['a', 'b']]);
});

it('shows no family when two PCs verified overlapping groups that neither contains', async () => {
  const { office, home, run, view } = roundFixture();
  addMarch(office);
  for (const [index, docId] of ['a', 'b', 'c'].entries()) {
    office.append('deal', {
      docId, summary: 'Agreement', stated: { ...numbered(docId), date: { quote: `2025-0${index + 1}-01`, page: 1 } },
    });
  }
  const rows = [['a', 'b', 0.99], ['a', 'c', 0.99], ['b', 'c', 0.99]] as [string, string, number][];
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: rows });
  await run(office, 'c');
  await run(home, 'a');
  const shown = families(
    ['a', 'b', 'c'].map((docId) => ({ docId, path: `${docId}/Agreement.pdf` })) as never, [],
    view(office.read('deal')).decisions);
  expect(shown.filter(({ drafts }) => drafts.some(({ docId }) => docId === 'b'))).toEqual([]);
  await run(office);
  const whole = view(office.read('deal')).decisions;
  expect(whole.flatMap(({ versions }) => versions.flatMap(({ renditions }) => renditions)).sort())
    .toEqual(['a', 'b', 'c']);
});

function eightDrafts(output: number, reply?: (call: number) => string, stopped?: () => boolean) {
  const fixture = roundFixture(output, undefined, reply, stopped);
  const { office } = fixture;
  const template = office.read('deal').docs.get('b')!;
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (const docId of ids.slice(2)) office.append('deal', { ...template, docId, hash: docId, folder: docId });
  const pairs = ids.flatMap((left, index) => ids.slice(index + 1).map((right): [string, string] => [left, right]));
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: pairs.map(([left, right]) => [left, right, 0.5]),
  });
  return { ...fixture, pairs };
}

it('keeps sending the other oversized batches when the model cannot answer one, then reports the failure', async () => {
  const { office, run, view, seen, pairs } = eightDrafts(180, (call) =>
    call <= 3 ? 'not json' : '{"decisions":{"families":[],"comparisons":[]}}');
  await expect(run(office)).rejects.toThrow();
  const checked = view(office.read('deal')).settled.flatMap(({ checkedPairs }) => checkedPairs);
  expect(seen.length).toBeGreaterThan(3);
  expect(checked.length).toBeGreaterThan(0);
  expect(checked.length).toBeLessThan(pairs.length);
});

it('stops sending slices at once when the service is unreachable', async () => {
  const unreachable = Object.assign(new Error('Waiting for someone to sign in.'), { code: 'unreachable' });
  const { office, run, seen } = eightDrafts(180, () => {
    throw unreachable;
  });
  await expect(run(office)).rejects.toThrow('sign in');
  expect(seen).toHaveLength(1);
});

it('reports a slice failure even when the host is stopped before the next slice', async () => {
  let stop = false;
  const { office, run, seen } = eightDrafts(180, (call) => {
    if (call === 3) stop = true;
    return 'not json';
  }, () => stop);
  await expect(run(office)).rejects.toThrow('Invalid JSON');
  expect(seen).toHaveLength(3);
});

it('keeps settling a second oversized group when the first group fails', async () => {
  const { office, run, view } = eightDrafts(180, (call) =>
    call <= 3 ? 'not json' : '{"decisions":{"families":[],"comparisons":[]}}');
  const template = office.read('deal').docs.get('b')!;
  const others = ['p', 'q', 'r', 's', 't', 'u', 'v', 'w'];
  for (const docId of others) {
    office.append('deal', { ...template, docId, hash: docId, folder: docId, name: 'Lease.pdf', rel: 'Lease.pdf' });
  }
  const pairs = others.flatMap((left, index) => others.slice(index + 1).map((right): [string, string] =>
    [left, right]));
  office.appendFamily('deal', {
    kind: 'familyScores', model: 'small', scores: pairs.map(([left, right]) => [left, right, 0.5]),
  });
  await expect(run(office)).rejects.toThrow('Invalid JSON');
  const checked = view(office.read('deal')).settled.flatMap(({ checkedPairs }) => checkedPairs);
  expect(checked.some(([id]) => others.includes(id))).toBe(true);
});

it.each([11, 12, 30])('settles %i identical revisions into one family with no model call', async (count) => {
  const { office, run, view, seen } = roundFixture();
  const template = office.read('deal').docs.get('b')!;
  const ids = ['a', 'b', ...Array.from({ length: count - 2 }, (_, index) => 'd' + String(index).padStart(2, '0'))];
  // Each draft adds two words of its own, so word agreement is 0.8: enough only with a meaning score.
  const shared = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  for (const docId of ids) {
    const words = [...shared, docId + 'x', docId + 'y'];
    const folder = template.folder + (docId.length > 1 ? docId : '');
    office.append('deal', { ...template, docId, hash: docId, folder, words });
  }
  numberDrafts(office, ids);
  const rows = ids.flatMap((left, index) =>
    ids.slice(index + 1).map((right): [string, string, number] => [left, right, 0.99]));
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: rows });
  await run(office);
  const settled = view(office.read('deal')).decisions.flatMap(({ versions }) => versions.map(({ id }) => id));
  expect([...settled].sort()).toEqual(ids);
  expect(seen).toEqual([]);
});

// #2098 Documents that share a template agree in text whether they are revisions or separate documents, so only a
// stated version sequence settles them without the model.
it('sends two documents that share a template and state no version order to the model', async () => {
  const { office, run, view, seen } = roundFixture();
  // A monthly report series: dated, but no document numbers its versions.
  for (const [docId, quote] of [['a', '2025-01-01'], ['b', '2025-02-01']]) {
    office.append('deal', { docId, summary: 'Report', stated: { date: { quote, page: 1 } } });
  }
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office);
  expect(seen).toEqual(['slice']);
  expect(view(office.read('deal')).decisions).toEqual([]);
});

it('settles two documents that share a template without the model when they state a version order', async () => {
  const { office, run, view, seen } = roundFixture();
  numberDrafts(office);
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: [['a', 'b', 0.99]] });
  await run(office);
  expect(seen).toEqual([]);
  expect(view(office.read('deal')).decisions[0].versions.map(({ id }) => id)).toEqual(['a', 'b']);
});

/** A model that confirms every two-document group it is shown and no other. */
const confirmPairs = (_call: number, prompt: string) => {
  const components: { docs: { handle: string }[] }[] = JSON.parse(prompt.split('\nComponents:\n')[1]);
  const handles = components.flatMap(({ docs }) => docs.map(({ handle }) => handle));
  return JSON.stringify({ decisions: { families: handles.length === 2 ? [handles] : [], comparisons: [] } });
};

// #2098 Pairs a model confirmed one at a time, because the whole group did not fit a reply, are one family in the end.
it('keeps one family when the model confirmed each pair of an oversized group separately', async () => {
  const { office, run, view } = roundFixture(100, undefined, confirmPairs);
  addMarch(office);
  for (const [index, docId] of ['a', 'b', 'c'].entries()) {
    office.append('deal', { docId, summary: 'Agreement', stated: { date: { quote: `2025-0${index + 1}-01`, page: 1 } } });
  }
  const rows = [['a', 'b', 0.99], ['a', 'c', 0.99], ['b', 'c', 0.99]] as [string, string, number][];
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: rows });
  await run(office);
  const shown = view(office.read('deal')).decisions;
  expect(shown.flatMap(({ versions }) => versions.flatMap(({ renditions }) => renditions)).sort())
    .toEqual(['a', 'b', 'c']);
});

// #2098 A pair batch the model could not answer leaves the group pending, so a later round asks again.
it('keeps an oversized group pending when one of its pair batches failed', async () => {
  const answers = (call: number, prompt: string) => call === 1 ? confirmPairs(call, prompt) : 'not json';
  const { office, run, view } = roundFixture(100, undefined, answers);
  addMarch(office);
  for (const [index, docId] of ['a', 'b', 'c'].entries()) {
    office.append('deal', { docId, summary: 'Agreement', stated: { date: { quote: `2025-0${index + 1}-01`, page: 1 } } });
  }
  const rows = [['a', 'b', 0.99], ['a', 'c', 0.99], ['b', 'c', 0.99]] as [string, string, number][];
  office.appendFamily('deal', { kind: 'familyScores', model: 'small', scores: rows });
  await expect(run(office)).rejects.toThrow();
  expect(view(office.read('deal')).settled.filter(({ input }) => input.length === 3)).toEqual([]);
});
