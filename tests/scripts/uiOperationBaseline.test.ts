// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  allowedPaths, checkHistory, compareHits, entryKey, key, numberedPaths, type AllowanceGroup,
} from '../../scripts/ui-operation-allowance.mjs';

const baseline: AllowanceGroup[] = JSON.parse(readFileSync('scripts/ui-operations-baseline.json', 'utf8'));
const records = 'Raw record commands, deal load/check/index and on-demand reads';
const lifecycle = 'Install, preferences and window lifecycle';
const drafts = 'Conversations, diligence and durable drafts';
const files = 'File workflows, imports, logs and exports outside the migrated recovery path';

function owners(file: string, symbol: string) {
  return baseline.filter((group) => group.files[file]?.some(({ chains }) =>
    chains.some(([, ...ids]) => ids.some((id) => group.symbols[id].endsWith('#' + symbol)))))
    .map(({ group }) => group);
}

describe('temporary operation ownership (#1739)', () => {
  const migrations = [records, lifecycle, drafts, files];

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

  it('rejects a path moved to a later group even when the path itself is unchanged', () => {
    const [owner, later] = baseline;
    const transferred = { ...owner, group: later.group };
    expect(checkHistory([transferred], baseline)).toHaveLength(allowedPaths(owner).length);
  });

  it('preserves every operation path from before the 4d-1 regrouping', () => {
    const paths = baseline.flatMap((entry) => allowedPaths(entry)).map(entryKey).sort();
    // Snapshot of the decoded union before regrouping. Refresh as later migrations remove allowances (#1739).
    const digest = createHash('sha256').update(paths.join('\n')).digest('hex');
    expect(paths).toHaveLength(2647);
    expect(digest).toBe('af61c8eff4b587a98ff08a242bcf0d260468effda113d8620bdd20a516c3488c');
  });

  it.each([
    ['src/ui/app.tsx', 'Toast.action.run', records],
    ['src/ui/deal.tsx', 'resumeIndexing', records],
    ['src/shell/common.tsx', 'startKeepingDrafts', records],
    ['src/shell/common.tsx', 'followDealRoute', records],
    ['src/shell/common.tsx', 'startUnattended', records],
    ['src/shell/desktop.tsx', 'run', records],
    ['src/shell/desktop.tsx', 'startApp', records],
    ['src/shell/main.tsx', 'run', records],
  ])('assigns all paths through %s %s to its first migration', (file, symbol, group) => {
    expect(owners(file, symbol)).toEqual([group]);
  });

  it.each([
    ['checklist.tsx', 'Store.loadAudit', records],
    ['findings.tsx', 'SetFindingStatus', records],
    ['docPanel.tsx', 'loadPage', records],
    ['addUnresolved.tsx', 'remaining', drafts],
    ['conversation.tsx', 'sendTyped', drafts],
    ['conversationParts.tsx', 'retry', drafts],
    ['composerParts.tsx', 'attachFiles', drafts],
    ['composerParts.tsx', 'Store.setPrefs', lifecycle],
    ['qa.tsx', 'keepOpenQuestion', drafts],
    ['qa.tsx', 'draftAll', drafts],
    ['qa.tsx', 'markQaLogSeen', files],
    ['qa.tsx', 'UndoLastImport', files],
    ['qa.tsx', 'Store.setPrefs', [lifecycle, drafts, files]],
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

  it('refuses a group that gains a path of a chain it already holds', () => {
    const prior = [group('first', 'old text', 2), group('second')];
    expect(checkHistory([group('first', 'old text', 2), group('second', 'old text', 2)], prior)).toHaveLength(1);
  });

  it('still refuses a path moved to a later group', () => {
    expect(checkHistory([group('second')], [group('first')])).toHaveLength(1);
  });
});
