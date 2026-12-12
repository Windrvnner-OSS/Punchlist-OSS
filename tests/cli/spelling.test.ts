// @vitest-environment node
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { action, setup } from './runnerHarness';

const catalog = { rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS };

function exampleWords(name: string) {
  const description = catalog.descriptions.find((entry) => entry.name === name)!.description;
  const example = description.split(/example[:,]? /i)[1].split(/\.(?: |$)/)[0];
  return example.split(' ');
}

test('finding edit usage allows any single field', async () => {
  const { go, out } = setup(catalog);
  expect(await go('edit', 'findings', '--help')).toBe(0);
  const [usage] = out.join('').split('\n');
  expect(usage).toContain('--finding-id <text>');
  for (const field of ['title', 'workstream', 'body']) expect(usage).toContain(`[--${field} `);
});

test.each([
  ['join deals', 'SetDealMember', 'on', true, undefined],
  ['leave deal', 'SetDealMember', 'on', false, undefined],
  ['close findings', 'SetFindingStatus', 'status', 'closed', 'f_1'],
  ['reopen finding', 'SetFindingStatus', 'status', 'open', 'f_1'],
  ['close questions', 'SetQuestionStatus', 'status', 'closed', 'q_1'],
  ['reopen question', 'SetQuestionStatus', 'status', 'open', 'q_1'],
] as const)('%s supplies its preset without asking for it in usage', async (spelling, name, flag, value, id) => {
  const { go, out, calls } = setup(catalog);
  const words = spelling.split(' ');
  expect(await go(...words, '--help')).toBe(0);
  const usage = out.join('').split('\n').filter((line) => line.includes(': punchlist ')).join('\n');
  expect(usage).toContain(`punchlist ${spelling}`);
  expect(usage).not.toContain(`--${flag}`);
  expect(await go(...words, ...(id ? [id] : []), '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toMatchObject({ name, input: { dealId: 'd_a', [flag]: value } });
});

test.each([['enable items', 'on'], ['disable item', 'off']])('%s shows the ids it accepts', async (spelling, flag) => {
  const { go, out, calls } = setup(catalog);
  const words = spelling.split(' ');
  expect(await go(...words, '--help')).toBe(0);
  expect(out.join('')).toContain(`punchlist ${spelling} [${flag}]`);
  expect(await go(...words, 'i_1', 'i_2', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toMatchObject({ name: 'SetItemsOff', input: { [flag]: ['i_1', 'i_2'] } });
});

test.each([
  ['KeepImportedLog', 'Questions.xlsx'],
  ['PreviewIssuesList', 'Issues.pdf'],
  ['ApplyIssuesList', 'Issues.pdf'],
  ['PreviewQaImport', 'QA.xlsx'],
  ['ApplyQaImport', 'QA.xlsx'],
  ['PreviewChecklistImport', 'Checklist.txt'],
])('the %s help example dispatches the named file', async (name, file) => {
  const { go, home, calls, err } = setup(catalog);
  const path = join(home, file);
  writeFileSync(path, 'contents');
  const words = exampleWords(name).map((word) => word.includes(file) ? path : word);
  const scope = name === 'PreviewChecklistImport' ? [] : ['--deal', '1'];
  expect(await go(...words, ...scope), err.join('')).toBe(0);
  const fields = scope.length ? { dealId: 'd_a' } : { layer: 'broad' };
  const input = name.endsWith('QaImport') ? fields : { ...fields, path };
  expect(calls.at(-1)).toMatchObject({ name, input, fileGrant: 'grant_1' });
});

test('close questions shows the bulk ids it accepts without the mark-only selectors', async () => {
  const { go, out, calls } = setup(catalog);
  expect(await go('close', 'questions', '--help')).toBe(0);
  expect(out.join('')).toContain('punchlist close questions <questionId> <questionId>');
  expect(out.join('')).not.toMatch(/--seen|--set/);
  expect(await go('close', 'questions', 'q_1', 'q_2', '--deal', '1')).toBe(0);
  expect(calls.at(-1)).toMatchObject({
    name: 'SetQuestionsStatus',
    input: { set: [{ questionId: 'q_1', status: 'closed' }, { questionId: 'q_2', status: 'closed' }] },
  });
});

test.each([
  ['RemoveIssuesList', { dealId: 'd_a', list: 1 }],
  ['UndoLastImport', { dealId: 'd_a' }],
  ['PreviewUndoLastImport', { dealId: 'd_a' }],
  ['SetQaLogFolder', { dealId: 'd_a', folder: 'C:\\Deal\\Questions' }],
  ['RetryQaLog', { dealId: 'd_a' }],
  ['QaLogStatus', { deal: 'd_a' }],
  ['MarkQuestionsSeen', { dealId: 'd_a', questions: ['q_4', 'q_9'] }],
  ['ApplyChecklistImport', { previewHandle: '<preview>' }],
  ['UndoChecklistImport', { handle: '<handle>' }],
] as const)('the %s help example dispatches its arguments', async (name, input) => {
  const { go, calls, err } = setup({
    ...catalog,
    pathStyle: 'win32',
    reply(request) {
      if (request.name !== 'GetQuestion') return;
      return action({ id: `q_${(request.input as { question: string }).question}` });
    },
  });
  const scope = 'deal' in input || 'dealId' in input ? ['--deal', '1'] : [];
  expect(await go(...exampleWords(name), ...scope), err.join('')).toBe(0);
  expect(calls.at(-1)).toMatchObject({ name, input });
});
