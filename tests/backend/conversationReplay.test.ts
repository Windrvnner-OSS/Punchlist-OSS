// @vitest-environment node
import { expect, it } from 'vitest';
import { nextConversationOrder, projectConversation } from '../../src/backend/conversationReplay';
import type { ConversationVersion } from '../../src/backend/conversationReplay';

function version(id: string, digest: string, order: number, text: string): ConversationVersion {
  return { event: { id, digest }, order, message: { id: 'reply', role: 'ai', state: 'done', text, at: '2099' } };
}

const original = version('original', 'exact', 1, 'Original');
const wrong = version('original', 'wrong', 1, 'Other bytes');
const edit = { ...version('edit', 'edit', 2, 'Correction'), replaces: original.event };
const sibling = { ...version('sibling', 'sibling', 2, 'Correction'), replaces: original.event };

it('withholds supersession until the exact predecessor arrives and retains identical siblings', () => {
  expect(projectConversation([edit, wrong])).toMatchObject({ visible: [wrong, edit], incomplete: true });
  for (const rows of [[edit, sibling, wrong, original], [original, wrong, sibling, edit]]) {
    const replay = projectConversation(rows);
    expect(replay).toMatchObject({ visible: [wrong, edit, sibling], incomplete: false });
    expect(replay.superseded.get(original)).toEqual([edit, sibling]);
  }
});

it('ignores cyclic and cross-message links without hiding verified text', () => {
  const loop = { ...original, replaces: edit.event };
  const unrelated = { ...edit, message: { ...edit.message, id: 'other' } };
  expect(projectConversation([edit, loop]).visible).toEqual([loop, edit]);
  expect(projectConversation([original, unrelated]).visible).toEqual([original, unrelated]);
});

it('orders a deal-scale stream by counters, keeps invalid orders visible, and rejects exhaustion', () => {
  const rows = Array.from({ length: 2500 }, (_, index) =>
    version('message', String(index), index + 1, String(index)));
  const invalid = version('invalid', 'invalid', Number.MAX_SAFE_INTEGER + 1, 'Invalid order');
  expect(projectConversation([invalid, ...[...rows].reverse()]).visible).toEqual([invalid, ...rows]);
  expect(nextConversationOrder([invalid, ...rows, wrong])).toBe(2501);
  expect(() => nextConversationOrder([version('last', 'last', Number.MAX_SAFE_INTEGER, '')])).toThrow(/exhausted/i);
});
