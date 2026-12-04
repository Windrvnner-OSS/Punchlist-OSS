// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { allowedPaths, checkHistory, key, type AllowanceGroup } from '../../scripts/ui-operation-allowance.mjs';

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

function allowance(chains: number[][], { group = records, source = 'run()', column = 3 } = {}): AllowanceGroup {
  return {
    group,
    symbols: ['oldCaller', 'newCaller', 'otherCaller', 'root', 'newRoot'],
    files: { 'src/ui/example.tsx': [{ source, column, chains }] },
  };
}

describe('operation history re-keying', () => {
  it('accepts a replacement chain to the same root at the same site', () => {
    const prior = allowance([[0, 0, 3]]);
    const current = allowance([[0, 1, 3]]);
    expect(checkHistory([current], [prior])).toEqual([]);
  });

  it('spends each prior chain only once when accepting replacements', () => {
    const prior = allowance([[0, 0, 3], [0, 2, 3]]);
    const current = allowance([[0, 1, 3], [1, 1, 3], [2, 1, 3]]);
    expect(checkHistory([current], [prior])).toHaveLength(1);
  });

  it('reserves allowance for exact chains before accepting replacements', () => {
    const prior = allowance([[0, 0, 3]]);
    const current = allowance([[0, 1, 3], [0, 0, 3]]);
    expect(checkHistory([current], [prior])).toEqual([
      "Temporary operation is above main's allowance: src/ui/example.tsx newCaller -> root",
    ]);
  });

  it.each([
    ['root', allowance([[0, 1, 4]])],
    ['source', allowance([[0, 1, 3]], { source: 'start()' })],
    ['column', allowance([[0, 1, 3]], { column: 4 })],
    ['group', allowance([[0, 1, 3]], { group: drafts })],
  ])('refuses a replacement chain with a different %s', (_field, current) => {
    expect(checkHistory([current], [allowance([[0, 0, 3]])])).toHaveLength(1);
  });
});

describe('temporary operation ownership (#1739)', () => {
  const migrations = [records, lifecycle, drafts, files];

  it.each(migrations)('can delete only the entry for %s at its merge turn', (group) => {
    const turn = migrations.indexOf(group);
    const earlier = new Set(migrations.slice(0, turn));
    const mergeBase = baseline.filter((entry) => !earlier.has(entry.group));
    const committed = mergeBase.filter((entry) => entry.group !== group);
    expect(mergeBase.map((entry) => entry.group)).toEqual(migrations.slice(turn));
    expect(committed.map((entry) => entry.group)).toEqual(migrations.slice(turn + 1));

    const removed = new Set(baseline.filter((entry) => !committed.includes(entry)).flatMap(allowedPaths).map(key));
    const retained = committed.flatMap(allowedPaths).map(key);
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
    const paths = baseline.flatMap(allowedPaths).map(key).sort();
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
