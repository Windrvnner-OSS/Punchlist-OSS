// @vitest-environment node
import { expect, test } from 'vitest';
import { fail, notFound, ok, signedOut, type Failure } from '../../src/domain/result';
import { render, type DealLabel } from '../../src/cli/output';

const deal: DealLabel = { number: 2, name: 'Project Atlas', id: 'd_1' };
const json = (outcome: Parameters<typeof render>[2], label: DealLabel | null = deal) =>
  JSON.parse(render('questions', label, outcome, 'json').text);

test('a success is the envelope with command, deal and data', () => {
  const outcome = ok({ kind: 'action' as const, data: { items: [{ number: 1 }], page: 1, pages: 3, total: 60 } });
  expect(json(outcome)).toEqual({
    ok: true, command: 'questions', deal,
    data: { items: [{ number: 1 }], page: 1, pages: 3, total: 60 },
  });
});

test('a write returns the Undo handle inside data', () => {
  expect(json(ok({ kind: 'command' as const, opId: 'op_1' })).data).toEqual({
    opId: 'op_1', undo: { command: 'undo', handle: 'op_1' },
  });
});

test('a confirmation carries the receipt, every affected record and how to approve, and needs exit 3', () => {
  const affected = [{ kind: 'question' as const, id: 'q_1', label: 'Q1', rev: 1 }];
  const preview = { kind: 'confirmation' as const, receipt: 'R1', stage: 'approve' as const, affected };
  const rendered = render('delete questions', deal, ok(preview), 'json');
  const body = JSON.parse(rendered.text);
  expect(body.data).toMatchObject({ kind: 'confirmation', receipt: 'R1', affected });
  expect(body.data.fix).toContain('--approve R1');
  expect(rendered.code).toBe(3);
});

test('a failure says what went wrong and what to pass instead, in JSON and in text', () => {
  const failure = fail(notFound('Deal not found'));
  const body = json(failure);
  expect(body).toMatchObject({ ok: false, error: { code: 'notFound', message: 'Deal not found' } });
  expect(body.error.fix).toContain('punchlist deals');
  const text = render('questions', null, failure, 'text');
  expect(text.text).toContain('Deal not found');
  expect(text.text).toContain(body.error.fix);
  expect(text.code).toBe(1);
});

test('an ambiguous deal lists its matches', () => {
  const failure: Failure = {
    kind: 'rejected', reason: 'ambiguous', message: 'More than one deal', matches: [{ id: 'd_1', name: 'Atlas' }],
  };
  const body = json(fail(failure));
  expect(body.error.matches).toEqual([{ id: 'd_1', name: 'Atlas' }]);
  expect(body.error.fix).toContain('number');
});

test('signed out points to login', () => {
  expect(json(fail(signedOut('Signed out'))).error.fix).toContain('punchlist login');
});

test('text output starts with the deal number and name and a page says where it is', () => {
  const data = { items: [{ number: 7, text: 'Lease' }], page: 2, pages: 3, total: 60 };
  const outcome = ok({ kind: 'action' as const, data });
  const lines = render('questions', deal, outcome, 'text').text.split('\n');
  expect(lines[0]).toBe('Deal 2: Project Atlas');
  expect(lines).toContain('Page 2 of 3 (60 in all)');
  expect(lines).toContain('number=7 text=Lease');
});
