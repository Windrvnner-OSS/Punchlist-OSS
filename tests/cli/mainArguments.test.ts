// @vitest-environment node
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { action, setup } from './runnerHarness';

test('--approve with --deal or --base is refused, never half applied', async () => {
  const { go, confirms } = setup();
  expect(await go('--approve', 'R1', '--deal', 'd_a')).toBe(2);
  expect(await go('--approve', 'R1', '--base', '999')).toBe(2);
  expect(confirms).toHaveLength(0);
});

test('a valued flag typed before the command is not mistaken for a boolean of another command', async () => {
  const { go, calls } = setup();
  expect(await go('--on', 'i_1', 'enable', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'Enable', input: { dealId: 'd_a', on: ['i_1'] } });
});

test('an entry with its own base input takes --base as that input, not as a revision', async () => {
  const { go, calls } = setup();
  const snapshot = '{"title":"Old"}';
  expect(await go('edit', '--deal', '1', '--finding-id', 'f_1', '--base', snapshot)).toBe(0);
  const input = { dealId: 'd_a', findingId: 'f_1', base: { title: 'Old' } };
  expect(calls.at(-1)).toEqual({ name: 'EditThing', input });
});

test('--file stages the file with the host and sends its grant with the request', async () => {
  const { go, calls, staged, home } = setup();
  const file = path.join(home, 'plan.pdf');
  writeFileSync(file, 'pdf bytes');
  expect(await go('add', 'docs', '--deal', '1', '--file', file)).toBe(0);
  expect(staged).toEqual([{ name: 'plan.pdf', size: 9 }]);
  expect(calls.at(-1)).toEqual({ name: 'AttachSelectedFile', input: { dealId: 'd_a' }, fileGrant: 'grant_1' });
});

test('a file command asks for --file when none is given, and a command with no file refuses it', async () => {
  const { go, err, wrote, staged, home } = setup();
  expect(await go('add', 'docs', '--deal', '1')).toBe(2);
  expect(err.join('')).toContain('--file');
  expect(wrote('AttachSelectedFile')).toHaveLength(0);
  const file = path.join(home, 'x.txt');
  writeFileSync(file, 'x');
  expect(await go('questions', '--deal', '1', '--file', file)).toBe(2);
  expect(staged).toHaveLength(0);
  expect(await go('add', 'docs', '--deal', '1', '--file', file + '.missing')).toBe(1);
});

test('arguments a command cannot use are refused instead of ignored', async () => {
  const { go, calls, confirms, home } = setup();
  const file = path.join(home, 'a.txt');
  writeFileSync(file, 'a');
  expect(await go('--approve', 'R1', '--file', file)).toBe(2);
  expect(await go('open', '1', 'extra')).toBe(2);
  expect(await go('open', '1', '--base', '3')).toBe(2);
  expect(await go('undo', 'op_1', '--deal', '1')).toBe(2);
  expect(confirms).toHaveLength(0);
  expect(calls.filter((call) => call.name !== 'ListDeals')).toHaveLength(0);
});

test('a deal slot inside an anyOf is filled from the opened deal', async () => {
  const { go, calls } = setup();
  expect(await go('anyof', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'DealInAnyOf', input: { deal: 'd_a' } });
});

test('--file and --path naming different files are refused, and a false selector selects nothing', async () => {
  const { go, staged, home } = setup();
  const file = path.join(home, 'a.txt');
  writeFileSync(file, 'a');
  expect(await go('add', 'docs', '--deal', '1', '--file', file, '--path', 'other.txt')).toBe(2);
  expect(staged).toHaveLength(0);
  expect(await go('questions', '--deal', '1', '--preview=false')).toBe(2);
  expect(await go('questions', 'by', '--deal', '1', '--preview=false')).toBe(0);
});

test('login and open take no stray arguments, and --deal is refused where no deal applies', async () => {
  const { go, calls } = setup({ stdin: 'sk-1\n' });
  expect(await go('login', 'extra')).toBe(2);
  expect(await go('login', '--deal', '1')).toBe(2);
  expect(await go('open', '1', '--deal', '2')).toBe(2);
  expect(await go('undo', 'op_1', '--deal', '1')).toBe(2);
  expect(calls.filter((call) => call.name === 'SignIn' || call.name === 'Undo')).toHaveLength(0);
});

test('an issues-list file is staged before it is dispatched, with --file or --path', async () => {
  const { go, calls, staged, home } = setup();
  const file = path.join(home, 'issues.xlsx');
  writeFileSync(file, 'x');
  expect(await go('import', 'issues', '--file', file)).toBe(0);
  expect(await go('import', 'issues', '--path', file)).toBe(0);
  expect(staged).toHaveLength(2);
  expect(calls.at(-1)).toMatchObject({ name: 'PreviewIssuesList', fileGrant: 'grant_1' });
});

test('a command whose deal is optional runs with no deal chosen', async () => {
  const { go, calls } = setup();
  expect(await go('optional')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'OptionalDeal', input: {} });
});

test('--deal picks the deal entry of a name that also has an app entry, and -s names a chat', async () => {
  const { go, calls } = setup();
  expect(await go('stat', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'DealStat', input: { dealId: 'd_a' } });
  expect(await go('stat')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AppStat', input: {} });
  expect(await go('ask', '--deal', '1', '-s', '3', '--message', 'Continue')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AskThing', input: { dealId: 'd_a', chat: '3', message: 'Continue' } });
});

test('an all-deals question does not pick up the opened deal', async () => {
  const { go, calls } = setup();
  expect(await go('open', '1')).toBe(0);
  expect(await go('ask', '--all-deals', '--message', 'What changed?')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'AskThing', input: { allDeals: true, message: 'What changed?' } });
});

test('a selector flag is judged against its own command only, not every command in the catalog', async () => {
  const { go, calls } = setup();
  expect(await go('log', '--retry')).toBe(0);
  expect(calls.at(-1)).toEqual({ name: 'LogRetry', input: {} });
});

test('ask --file stages each file, attaches it once, and sends every reference with one chat request', async () => {
  let attached = 0;
  const { go, calls, staged, home } = setup({
    reply: (request) => request.name === 'AttachChatFile'
      ? action({ doc: `f${++attached}.pdf`, docId: `doc_${attached}` }) : undefined,
  });
  const first = path.join(home, 'a.pdf');
  const second = path.join(home, 'b.pdf');
  writeFileSync(first, 'a');
  writeFileSync(second, 'bb');
  expect(await go('tell', '--deal', '1', '--message', 'Summarize', '-f', first, '-f', second)).toBe(0);
  expect(staged.map((file) => file.name)).toEqual(['a.pdf', 'b.pdf']);
  const sent = calls.filter((call) => call.name === 'AttachChatFile');
  expect(sent).toEqual([
    { name: 'AttachChatFile', input: { dealId: 'd_a' }, fileGrant: 'grant_1' },
    { name: 'AttachChatFile', input: { dealId: 'd_a' }, fileGrant: 'grant_1' },
  ]);
  expect(calls.at(-1)).toEqual({
    name: 'Chat',
    input: {
      dealId: 'd_a', message: 'Summarize',
      attachments: [{ doc: 'f1.pdf', docId: 'doc_1' }, { doc: 'f2.pdf', docId: 'doc_2' }],
    },
  });
});

test('ask --file keeps attachments already named, and a one-file command refuses a second file', async () => {
  const { go, calls, home } = setup({
    reply: (request) => request.name === 'AttachChatFile' ? action({ doc: 'new.pdf', docId: 'doc_new' }) : undefined,
  });
  const first = path.join(home, 'a.pdf');
  const second = path.join(home, 'b.pdf');
  writeFileSync(first, 'a');
  writeFileSync(second, 'b');
  const old = JSON.stringify([{ doc: 'old.pdf', docId: 'doc_old' }]);
  expect(await go('tell', '--deal', '1', '--message', 'Hi', '--attachments', old, '-f', first)).toBe(0);
  expect((calls.at(-1)?.input as { attachments: unknown[] } | undefined)?.attachments).toEqual([
    { doc: 'old.pdf', docId: 'doc_old' },
    { doc: 'new.pdf', docId: 'doc_new' },
  ]);
  expect(await go('add', 'docs', '--deal', '1', '-f', first, '-f', second)).toBe(2);
});

test('an identifier typed as a flag picks the same entry as the word that would fill it', async () => {
  const word = setup({});
  const flagged = setup({});
  expect(await word.go('questions', 'by', 'q_1', '--deal', '1')).toBe(0);
  expect(await flagged.go('questions', 'by', '--question-id', 'q_1', '--deal', '1')).toBe(0);
  expect(flagged.calls.at(-1)?.name).toBe('DeleteQuestion');
  expect(flagged.calls.at(-1)).toEqual(word.calls.at(-1));
});

test('a flag the table picks an entry by is not counted as an identifier', async () => {
  const search = setup({});
  expect(await search.go('notes', '--deal', '1', '--query', 'covenants')).toBe(0);
  expect(search.calls.at(-1)?.name).toBe('RankNotes');
  const get = setup({});
  expect(await get.go('notes', '--deal', '1', '--note', 'n_1')).toBe(0);
  expect(get.calls.at(-1)?.name).toBe('GetNote');
});

test('conflicts accepts no deal and still accepts an explicit deal number', async () => {
  const { go, wrote } = setup({ rows: TYPED_NAMES, descriptions: describeCatalog() });
  expect(await go('conflicts', '--kind', 'firmList', '--format', 'json')).toBe(0);
  expect(await go('conflicts', '--deal', '1')).toBe(0);
  expect(wrote('Conflicts')).toEqual([
    { name: 'Conflicts', input: { kind: 'firmList' }, includeActionPaths: true },
    { name: 'Conflicts', input: { deal: 'd_a' }, includeActionPaths: true },
  ]);
});

test.each([['--deal', ''], ['--file', ''], ['--base', '0']])('open refuses a supplied %s', async (flag, value) => {
  const { go, calls } = setup();
  expect(await go('open', '1', flag, value)).toBe(2);
  expect(calls).toEqual([]);
});
