import { expect, test, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { setup } from './runnerHarness';

const catalog = { rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS };

test.each([
  ['log', '--retry', '--adopt'],
  ['log', '--retry', '--folder /logs'],
  ['log', '--adopt', '--folder /logs'],
  ['items', '--standing', '--offered'],
  ['items', 'item_1', '--offered'],
  ['items', '--item item_1', '--standing'],
  ['deals', 'Atlas', '--available'],
  ['deals', '--available', '--deal 1'],
  ['undo imports', '--checklist', '--deal 1'],
  ['docs', 'doc_1', '--query tax'],
  ['docs', 'doc_1', '--page 2'],
  ['questions', '1', '--status open'],
  ['questions', '1', '--question 2'],
  ['findings', 'f_1', '--finding f_2'],
  ['add unresolved', '--preview', '--points []'],
  ['deals', 'Atlas', '--deal 1'],
  ['undo imports', '--preview', '--checklist'],
  ['undo imports', '--preview', 'import_1'],
  ['mark questions', '--seen', '--set []'],
  ['mark questions', 'q_1', '--set []'],
  ['mark questions', '--seen', '--status closed'],
  ['close questions', '--seen', 'q_1', 'close questions'],
  ['close questions', '--status open', 'q_1', 'close questions'],
  ['join deals', '--on=false', '--deal 1', 'join deals'],
  ['import items', '--read', '--review'],
  ['import items --preview', '--preview-handle review_1', '--file items.xlsx'],
  ['import items --preview', '--preview-handle review_1', '--path items.xlsx'],
  ['import items --preview', '--preview-handle review_1', '--text Item'],
  ['import items --read', '--text Item', '--file items.xlsx'],
  ['import items --read', '--text Item', '--path items.xlsx'],
  ['import issues --preview', '--text Claim', '--path issues.xlsx'],
  ['log --adopt --deal 1', '--file a.txt', '--file b.txt'],
  ['import questions', '--rows []', '--file questions.xlsx'],
  ['import issues --preview', '--text Claim', '--file issues.xlsx'],
  ['import items', '--read', '--preview'],
  ['import items', '--review', '--preview'],
  ['search', '--all', '--deal 1'],
  ['login', '--sso', '--logout'],
  ['ask', '--stop', '--retry'],
  ['ask', '--deal 1', '--all-deals'],
  ['ask', '-c', '-s 1'],
  ['ask', '--question 1', '--finding f_1'],
  ['ask', '--retry', '--file notes.pdf'],
  ['chats', '--deal 1', '--all-deals'],
  ['chats', '--chat 1', '--text tax'],
  ['chats', '1', '--text tax'],
  ['chats', '1', '--chat 2'],
  ['ask', '--question 1', '-c'],
  ['ask', '--finding f_1', '-s 1'],
  ['ask', '--stop', '-m fast'],
  ['ask', '--retry', '--message test'],
  ['ask', '--retry', '--attachments []'],
  ['chats', '--chat 1', '--all-deals'],
  ['chats', '--chat 1', '--page 2'],
  ['open', '1', '--deal 2'],
  ['log --adopt', '--file a.txt', '--path b.txt'],
])('%s refuses conflicting choices %s and %s before dispatch', async (command, first, second, secondLabel?) => {
  const connect = vi.fn();
  const { go, calls, err, staged } = setup({ ...catalog, onConnect: connect });
  expect(await go(...command.split(' '), ...first.split(' '), ...second.split(' '))).toBe(2);
  expect(err.join('')).toContain(first.split(/[ =]/)[0]);
  expect(err.join('')).toContain(secondLabel ?? second.split(/[ =]/)[0]);
  expect(connect).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
  expect(staged).toEqual([]);
});

test('a false retry input reaches ask as a Boolean', async () => {
  const { go, calls } = setup(catalog);
  expect(await go('ask', '--all-deals', '--message', 'What changed?', '--retry=false')).toBe(0);
  expect(calls.at(-1)).toMatchObject({ name: 'Chat', input: { retry: false } });
});

test.each([
  { words: ['status', '--indexing', '--deal', '1'], entry: 'IndexingProgress' },
  { words: ['mark', 'questions', 'q_1', 'q_2', '--seen', '--deal', '1'], entry: 'MarkQuestionsSeen' },
  { words: ['undo', 'imports', '--checklist', 'import_1'], entry: 'UndoChecklistImport' },
  { words: ['log', '--retry=false', '--deal', '1'], entry: 'QaLogStatus' },
])('compatible choices $words dispatch $entry', async ({ words, entry }) => {
  const { go, calls } = setup(catalog);
  expect(await go(...words)).toBe(0);
  expect(calls.at(-1)?.name).toBe(entry);
});
