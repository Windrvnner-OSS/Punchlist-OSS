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

  it('pins the remaining temporary operation paths', () => {
    const paths = baseline.flatMap(allowedPaths).map(key).sort();
    // Snapshot of the decoded union. Refresh as migrations remove allowances (#1739).
    const digest = createHash('sha256').update(paths.join('\n')).digest('hex');
    expect(paths).toHaveLength(2616);
    expect(digest).toBe('e283e56487c3939ae2233ef8688decb6889c52b41a8e3d22737c7eeb9b8744b8');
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
