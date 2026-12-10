// @vitest-environment node
import { expect, test } from 'vitest';
import { EXIT, render } from '../../src/cli/output';
import { reporter } from '../../src/cli/report';
import { fail, type Failure } from '../../src/domain/result';
import { setup } from './runnerHarness';

const conflictDetails = {
  recordId: 'q_42',
  expected: 0,
  actual: 2,
  current: { id: 'q_42', rev: 2, text: 'Current\ntext' },
  versionConflict: {
    recordId: 'q_42',
    versions: [
      { id: 'v_1', by: 'A', from: 'PC A', at: '2026-01-01', data: { text: 'First' }, here: true },
      { id: 'v_2', by: 'B', from: 'PC B', at: '2026-01-02', data: null, deleted: true,
        held: { text: 'Held\u2028text' }, drafts: ['Draft'] },
    ],
  },
};
const conflict: Failure = { kind: 'conflict', message: 'The record changed.', ...conflictDetails };

function expectDetail(text: string, field: string, value: unknown) {
  const prefix = `${field}: `;
  const line = text.split('\n').find((entry) => entry.startsWith(prefix));
  expect(line).toBeDefined();
  expect(typeof value === 'string' ? line?.slice(prefix.length) : JSON.parse(line?.slice(prefix.length) ?? 'null'))
    .toEqual(value);
}

test.each(Object.entries(conflictDetails))('approval shows conflict %s in JSON and text', async (field, value) => {
  const json = setup({ confirm: () => fail(conflict) });
  expect(await json.go('--approve', 'R1', '--format', 'json')).toBe(EXIT.failed);
  expect(JSON.parse(json.out.join('')).error[field]).toEqual(value);

  const plain = setup({ confirm: () => fail(conflict) });
  expect(await plain.go('--approve', 'R1')).toBe(EXIT.failed);
  expectDetail(plain.err.join(''), field, value);
});

const fields = { 'folders.0.path': 'Required', 'folders.1.label': 'Expected a string' };
const stale = { recordId: 'q_42', intent: 'Edit question', base: 'Old', current: 'New' };
const matches = [{ id: 'd_1', name: 'Atlas' }];
const meaningIndex = { serving: null, indexed: 0, total: 1, unembedded: 1 };
const validation: Failure = { kind: 'invalid', message: 'Invalid folder rows', fields };
const cases: { failure: Failure; field: string; value: unknown }[] = [
  { failure: validation, field: 'fields', value: fields },
  { failure: { ...conflict, stale }, field: 'stale', value: stale },
  { failure: { kind: 'rejected', message: 'Choose a version', versions: true }, field: 'versions', value: true },
  { failure: { kind: 'notFound', message: 'No such question', recordId: 'q_42' }, field: 'recordId', value: 'q_42' },
  { failure: { kind: 'rejected', message: 'Choose a deal', matches }, field: 'matches', value: matches },
  { failure: { kind: 'unreachable', message: 'No answer', reason: 'quota' }, field: 'reason', value: 'quota' },
  { failure: { kind: 'failed', message: 'Index failed', meaningIndex }, field: 'meaningIndex', value: meaningIndex },
  { failure: { kind: 'storageFull', message: 'Disk full' }, field: 'code', value: 'storageFull' },
];

test.each(cases)('shows $field on a $failure.kind failure in both formats', ({ failure, field, value }) => {
  expectDetail(render('add deal', null, fail(failure), 'text').text, field, value);
  expect(JSON.parse(render('add deal', null, fail(failure), 'json').text).error[field]).toEqual(value);
});

test('hosted validation keeps the original message as well as the text flag hint', () => {
  expect(JSON.parse(render('add deal', null, fail(validation), 'json').text).error.message).toBe(validation.message);
  const text = render('add deal', null, fail(validation), 'text').text;
  expect(text).toContain('--folders (0.path): Required');
  expect(text.split('\n')).toContain(validation.message);
});

test('input usage keeps the original validation failure and exits 2', () => {
  const stdout = { write: (text: string) => lines.push(text) };
  const lines: string[] = [];
  const report = reporter({ stdout, stderr: stdout }, 'json');
  const error = { ...validation, cause: 'Parser detail' };
  expect(report.inputFailure('add deal', null, error)).toBe(EXIT.usage);
  expect(JSON.parse(lines.join('')).error).toMatchObject({ message: validation.message, fields, cause: error.cause });
});

test('a missing flag value preserves parser details in CLI usage output', async () => {
  const cli = setup();
  expect(await cli.go('--format=json', 'questions', '--deal')).toBe(EXIT.usage);
  expect(JSON.parse(cli.out.at(-1) ?? '').error.fields).toEqual({ flag: 'deal', typed: '--deal' });
});

test('correcting an unknown flag diagnostic keeps the original parser fields', async () => {
  const cli = setup();
  expect(await cli.go('deals', '--format=json', '--from')).toBe(EXIT.usage);
  expect(JSON.parse(cli.out.at(-1) ?? '').error.fields).toEqual({
    command: 'deals', flag: 'from', typed: '--from',
  });
});

test('text usage output shows every unknown flag field', async () => {
  const cli = setup();
  expect(await cli.go('deals', '--from')).toBe(EXIT.usage);
  expectDetail(cli.err.join(''), 'fields', { command: 'deals', flag: 'from', typed: '--from' });
});
