// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  allowedPaths, checkHistory, compareHits, entryKey, key, numberedPaths, type AllowanceGroup,
} from '../../scripts/ui-operation-allowance.mjs';

const baseline: AllowanceGroup[] = JSON.parse(readFileSync('scripts/ui-operations-baseline.json', 'utf8'));
const lifecycle = 'Install, preferences and window lifecycle';
const drafts = 'Conversations, diligence and durable drafts';
const files = 'File workflows, imports, logs and exports outside the migrated recovery path';

function owners(file: string, symbol: string) {
  return baseline.filter((group) => group.files[file]?.some(({ chains }) =>
    chains.some(([, ...ids]) => ids.some((id) => group.symbols[id].endsWith('#' + symbol)))))
    .map(({ group }) => group);
}

describe('temporary operation ownership (#1739)', () => {
  const migrations = [drafts, files];

  it.each(migrations)('can delete only the entry for %s at its merge turn', (group) => {
    const turn = migrations.indexOf(group);
    const earlier = new Set(migrations.slice(0, turn));
    const mergeBase = baseline.filter((entry) => !earlier.has(entry.group));
    const committed = mergeBase.filter((entry) => entry.group !== group);
    expect(mergeBase.map((entry) => entry.group)).toEqual(migrations.slice(turn));
    expect(committed.map((entry) => entry.group)).toEqual(migrations.slice(turn + 1));

    const removed = new Set(numberedPaths(baseline).filter((entry) => entry.group === group).map(key));
    const retained = numberedPaths(committed).map(key);
    expect(retained.filter((path) => removed.has(path))).toEqual([]);
    expect(checkHistory(committed, mergeBase)).toEqual([]);
    expect(checkHistory(committed, baseline)).toEqual([]);
  });

  it('lets a deleted group hand its paths to a later group without widening the union', () => {
    const [retired, later] = baseline;
    const handedOver = { ...retired, group: later.group };
    expect(checkHistory([handedOver], baseline)).toEqual([]);
  });

  it('retires the lifecycle group and the old starter and pagehide paths', () => {
    expect(baseline.map(({ group }) => group)).not.toContain(lifecycle);
    expect(owners('src/shell/desktop.tsx', 'run')).toEqual([]);
    expect(owners('src/shell/main.tsx', 'run')).toEqual([]);
    expect(owners('src/ui/editField.tsx', 'flushFieldDrafts')).toEqual([]);
  });

  it('pins the remaining operation paths after the conversation and draft migration', () => {
    const paths = baseline.flatMap(allowedPaths).map(entryKey).sort();
    // Refresh the decoded snapshot as later migrations remove allowances (#1739).
    const digest = createHash('sha256').update(paths.join('\n')).digest('hex');
    expect(paths).toHaveLength(1432);
    expect(digest).toBe('a4b32d1c1f776ed4a1f083edef7311cdab3ba420291cad9f4d65f418031a0041');
  });

  it('keeps exactly the live draft Discard paths in the first group', () => {
    const [retained] = baseline;
    expect(retained.group).toBe(drafts);
    expect(Object.keys(retained.files)).toEqual(['src/ui/qa.tsx']);
    const sites = retained.files['src/ui/qa.tsx'];
    const lines = new Set(sites.map(({ source }) => source));
    expect(lines.size).toBe(5);
    for (const source of lines) {
      const columns = sites.filter((site) => site.source === source);
      expect(source).toMatch(/[Dd]iscard/);
      expect(columns.flatMap(({ chains }) => chains)).toHaveLength(2);
    }
  });

  it.each([
    ['composerParts.tsx', 'Store.setPrefs', []],
    ['qa.tsx', 'keepOpenQuestion', []],
    ['qa.tsx', 'markQaLogSeen', files],
    ['qa.tsx', 'UndoLastImport', files],
    ['qa.tsx', 'Store.setPrefs', files],
  ])('assigns %s %s to its migration', (file, symbol, expected) => {
    expect(owners('src/ui/' + file, symbol)).toEqual(Array.isArray(expected) ? expected : [expected]);
  });
});

// #1739: An allowance is the group, file, symbol chain and occurrence; the text and column of its line never matter.
describe('operation allowances ignore line text', () => {
  const entry = (source: string, column: number, count: number) => ({
    source, column, chains: Array.from({ length: count }, (_, index) => [index + 1, 0]),
  });
  const group = (name: string, source = 'old text', count = 1): AllowanceGroup => ({
    group: name, symbols: ['chain'], files: { 'src/ui/screen.tsx': [entry(source, 3, count)] },
  });
  const hit = (line: number, occurrence: number, source = 'new text') => ({
    file: 'src/ui/screen.tsx', line, column: 9, source, chain: 'chain', occurrence,
  });

  it('matches a hit whose line was edited', () => {
    expect(compareHits([hit(4, 1)], [group('first')])).toEqual([]);
  });

  it('reports every line of a chain that has more hits than allowed', () => {
    const problems = compareHits([hit(4, 1), hit(9, 2)], [group('first')]);
    expect(problems).toEqual(['src/ui/screen.tsx:4,9 chain: 2 hits, 1 allowed']);
  });

  it('reports an allowance with no hit left as stale', () => {
    const problems = compareHits([hit(4, 1)], [group('first', 'old text', 2)]);
    expect(problems).toEqual(['Stale operation allowance in src/ui/screen.tsx: old text (chain)']);
  });

  it('numbers a chain shared by two groups so that the earlier group leaving never moves the later one', () => {
    const both = numberedPaths([group('first'), group('second')]);
    const later = numberedPaths([group('second')]);
    expect(new Set(both.map(key)).size).toBe(2);
    expect(both.filter(({ group: name }) => name === 'second').map(key)).toEqual(later.map(key));
  });

  it('allows a later group to drop a path of a chain that an earlier group also holds', () => {
    const prior = [group('first', 'old text', 2), group('second', 'old text', 2)];
    expect(checkHistory([group('first', 'old text', 2), group('second', 'old text', 1)], prior)).toEqual([]);
  });

  // #1739: Only the route to a call changes; the group keeps one allowance for the line and the call.
  const routed = (name: string, route: string, source = 'old text'): AllowanceGroup => ({
    group: name, symbols: ['start', route, 'call'], files: { 'src/ui/screen.tsx': [{
      source, column: 3, chains: [[1, 0, route === 'start' ? 2 : 1, 2]],
    }] },
  });

  it('covers a new route to the same call on the same line by the route it replaces', () => {
    const prior = [{ ...routed('first', 'old route'), symbols: ['start', 'old route', 'call'] }];
    const current = [{ ...routed('first', 'new route'), symbols: ['start', 'new route', 'call'] }];
    expect(checkHistory(current, prior)).toEqual([]);
  });

  it('refuses a new route when the line or the call differs from the removed one', () => {
    const prior = [{ ...routed('first', 'old route'), symbols: ['start', 'old route', 'call'] }];
    const otherLine = [{ ...routed('first', 'new route', 'other text'), symbols: ['start', 'new route', 'call'] }];
    const otherCall = [{ ...routed('first', 'new route'), symbols: ['start', 'new route', 'other call'] }];
    expect(checkHistory(otherLine, prior)).toHaveLength(1);
    expect(checkHistory(otherCall, prior)).toHaveLength(1);
  });

  it('refuses a new route on a line other than the one whose chain was removed', () => {
    const entries = (...sources: string[]) => sources.map((source) => ({ source, column: 3, chains: [[1, 0, 1, 2]] }));
    const withRoute = (route: string, ...sources: string[]): AllowanceGroup => ({
      group: 'first', symbols: ['start', route, 'call'], files: { 'src/ui/screen.tsx': entries(...sources) },
    });
    const prior = [withRoute('old route', 'line ten', 'line twenty')];
    const moved = [{
      group: 'first', symbols: ['start', 'old route', 'new route', 'call'],
      files: { 'src/ui/screen.tsx': [
        { source: 'line twenty', column: 3, chains: [[1, 0, 1, 3]] },
        { source: 'line twenty', column: 3, chains: [[1, 0, 2, 3]] },
      ] },
    }];
    expect(checkHistory(moved, prior)).toHaveLength(1);
  });

  it('covers only as many new routes as routes were removed', () => {
    const prior = [{ ...routed('first', 'old route'), symbols: ['start', 'old route', 'call'] }];
    const current = [{
      group: 'first', symbols: ['start', 'new route', 'second route', 'call'],
      files: { 'src/ui/screen.tsx': [{ source: 'old text', column: 3, chains: [[1, 0, 1, 3], [1, 0, 2, 3]] }] },
    }];
    expect(checkHistory(current, prior)).toHaveLength(1);
  });

  it('refuses a group that gains a path of a chain it already holds', () => {
    const prior = [group('first', 'old text', 2), group('second')];
    expect(checkHistory([group('first', 'old text', 2), group('second', 'old text', 2)], prior)).toHaveLength(1);
  });

  it('refuses a path added to a later group while the earlier group still exists', () => {
    expect(checkHistory([group('first'), group('second')], [group('first')])).toHaveLength(1);
  });

  const empty = (name: string): AllowanceGroup => ({ ...group(name), files: {} });

  it('lets a deleted group hand an exact entry to an existing later group once', () => {
    const prior = [group('first'), empty('second')];
    expect(checkHistory([group('second')], prior)).toEqual([]);
    expect(checkHistory([group('second', 'old text', 2)], prior)).toHaveLength(1);
  });

  it('refuses new source text that reaches the same chain after the owning group is deleted', () => {
    const prior = [group('first'), empty('second')];
    const current = [group('second', 'new text')];
    expect(compareHits([hit(4, 1)], current)).toEqual([]);
    expect(checkHistory(current, prior)).toHaveLength(1);
  });

  it('refuses a replacement UI line even when the receiving group keeps the old baseline text', () => {
    const prior = [group('first'), empty('second')];
    const current = [group('second')];
    const original = { ...hit(4, 1, 'old text'), column: 3 };
    const replacement = { ...original, source: 'new text' };
    expect(checkHistory(current, prior, [original])).toEqual([]);
    expect(compareHits([replacement], current)).toEqual([]);
    expect(checkHistory(current, prior, [replacement])).toHaveLength(1);
  });

  it('allows only one of two later groups competing for the same deleted entry', () => {
    const prior = [group('first'), empty('second'), empty('third')];
    expect(checkHistory([group('second'), group('third')], prior)).toHaveLength(1);
  });

  it.each([
    ['file', { files: { 'src/ui/other.tsx': [entry('old text', 3, 1)] } }],
    ['chain', { symbols: ['other chain'] }],
    ['column', { files: { 'src/ui/screen.tsx': [entry('old text', 4, 1)] } }],
  ])('refuses a handover with a different %s', (_field, change) => {
    const prior = [group('first'), empty('second')];
    expect(checkHistory([{ ...group('second'), ...change }], prior)).toHaveLength(1);
  });

  it('refuses a rename into a brand-new group', () => {
    expect(checkHistory([group('renamed')], [group('first')])).toHaveLength(1);
  });

  it('refuses a handover to an earlier group in the prior baseline', () => {
    expect(checkHistory([group('first')], [empty('first'), group('second')])).toHaveLength(1);
  });
});
