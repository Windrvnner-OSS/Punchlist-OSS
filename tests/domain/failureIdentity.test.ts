import { expect, it } from 'vitest';
import { chained } from '../../src/domain/errors';
import {
  errorChainText, failedAs, failedWith, fail, failureText, invalid, rejected, resultError, resultValue, type Failure,
} from '../../src/domain/result';

const recordId = 'record-01JZZZZZZZZZZZZZZZZZZZZZZZ';
const cause = 'Service (model): exact refusal\nsecond line';
const stale = { recordId, intent: 'edit', base: 'before', current: 'after' };
const versionConflict = {
  recordId,
  versions: [{ id: 'version-kept', by: 'editor', from: 'other PC', at: 'now', data: { text: 'other' } }],
};

it.each<Failure>([
  { kind: 'invalid', message: 'invalid', recordId, fields: { text: 'required' }, cause },
  { kind: 'conflict', message: 'conflict', recordId, stale, versionConflict, expected: 4, actual: 7 },
  { kind: 'notFound', message: 'missing', recordId },
  { kind: 'rejected', message: 'refused', recordId, matches: [{ id: 'copy-id', name: 'Copy' }], reason: 'quota' },
  { kind: 'storageFull', message: 'disk full', recordId },
  { kind: 'unreachable', message: 'capped', recordId, reason: 'quota', cause },
  { kind: 'unreachable', message: 'stopped', recordId, reason: 'stopped', stopCut: true, cause },
  { kind: 'failed', message: 'failed', recordId, cause },
])('D1 thrown Failure keeps fields ($message)', (failure) => {
  expect(() => resultValue(fail(failure))).toThrow(expect.objectContaining({ ...failure, code: failure.kind }));
});

it('D2 failure text carries cause and identity', () => {
  const error = Object.assign({ kind: 'conflict', message: 'Save refused', cause }, {
    recordId, expected: 4, actual: 7, versionConflict,
  });
  const text = failureText(error);
  for (const detail of [recordId, 'expected: 4', 'actual: 7', 'version-kept', cause]) {
    expect(text).toContain(detail);
  }
});

it('D3 chained keeps identity and cause', () => {
  const original = Object.assign(new Error(cause), {
    recordId, dealId: 'deal-1', requestId: 'request-1', versionConflict, code: 'unreachable',
    status: 429, provider: 'Service', model: 'model', reason: 'quota', stopCut: true,
  });
  const first = chained('Reading', original);
  const outer = chained('Checking', first);
  expect(outer).toMatchObject({
    recordId, dealId: 'deal-1', requestId: 'request-1', code: 'unreachable', status: 429,
    provider: 'Service', model: 'model', reason: 'quota', stopCut: true,
  });
  expect(outer.versionConflict).toBe(versionConflict);
  expect(outer.cause).toBe(first);
  expect(first.cause).toBe(original);
});

it('D4 equal messages with different ids survive', () => {
  const data = { bytes: 9007199254740993n, self: {} };
  data.self = data;
  const inner = Object.assign(new Error('Refused'), { recordId, requestId: 'request-inner' });
  const outer = Object.assign(new Error('Refused', { cause: inner }), {
    recordId: 'record-other', requestId: 'request-outer', versionConflict: {
      recordId: 'record-other', versions: [{ ...versionConflict.versions[0], data }],
    },
  });
  const text = errorChainText(chained('Refused', outer));
  expect(text).not.toContain('9007199254740993');
  expect(text.match(/Refused/g)).toHaveLength(2);
  for (const detail of [recordId, 'record-other', 'request-inner', 'request-outer']) {
    expect(text).toContain(detail);
  }
});

it('D5 result conversions retain named context without replacing validation fields', () => {
  const fields = { text: 'required' };
  const context = { recordId, dealId: 'deal-1' };
  expect(invalid('Invalid', fields, context)).toEqual({ kind: 'invalid', message: 'Invalid', fields, ...context });
  expect(rejected('Rejected', context)).toEqual({ kind: 'rejected', message: 'Rejected', ...context });
  const error = Object.assign(new Error(cause), context);
  expect(failedAs('invalid', 'Reading', error)).toMatchObject({ error: { kind: 'invalid', ...context } });
  expect(failedWith('Reading', error, { requestId: 'request-1' }))
    .toMatchObject({ error: { kind: 'failed', ...context, requestId: 'request-1' } });
});

it('D4 does not repeat copied fields when the wrapper adds scope', () => {
  const original = Object.assign(new Error('Read refused'), { recordId });
  const wrapper = Object.assign(chained('Checking the record', original), { dealId: 'added-deal-scope' });
  const text = errorChainText(wrapper);
  expect(text.split(recordId)).toHaveLength(2);
  expect(text).toContain('added-deal-scope');
  expect(text).toContain('Read refused');
});

it('D3 chained retains the guarded record without copying transport data', () => {
  const current = { id: recordId, rev: 7 };
  const original = Object.assign(new Error('Write refused'), {
    kind: 'conflict', current, recordId, transport: { authorization: 'credential' },
  });
  const outer = chained('Checking', original);
  expect(outer).toHaveProperty('current', current);
  expect(outer).not.toHaveProperty('transport');
  expect(outer.cause).toBe(original);
});

it('D5 result conversions keep quota and stop discrimination', () => {
  const quota = Object.assign(new Error(cause), { code: 'unreachable', reason: 'quota' });
  expect(failedAs('unreachable', 'Reading', quota)).toMatchObject({
    error: { kind: 'unreachable', reason: 'quota' },
  });
  const stopped = Object.assign(new Error(cause), { code: 'unreachable', reason: 'stopped', stopCut: true });
  expect(failedWith('Reading', stopped)).toMatchObject({
    error: { kind: 'failed', reason: 'stopped', stopCut: true },
  });
});

it('renders conflict identity without embedding large alternatives or stale values', () => {
  const body = 'private record content'.repeat(10_000);
  const conflict: Failure = {
    kind: 'conflict', message: 'Save refused', recordId, expected: 4, actual: 7,
    stale: { ...stale, base: body, current: body },
    current: { id: recordId, text: body },
    versionConflict: {
      recordId,
      versions: ['version-a', 'version-b', 'version-c'].map((id) => ({
        id, by: 'editor', from: 'other PC', at: 'now', data: { text: body },
      })),
    },
  };
  const thrown = chained('Saving', resultError(conflict));
  const text = errorChainText(thrown);
  expect(text.length).toBeLessThan(1000);
  for (const detail of [recordId, 'version-a', 'version-b', 'version-c', 'editor', 'now', 'expected: 4', 'actual: 7']) {
    expect(text).toContain(detail);
  }
  expect(text).not.toContain('private record content');
  expect(thrown.versionConflict).toBe(conflict.versionConflict);
  expect(thrown.stale).toBe(conflict.stale);
  expect(thrown.current).toBe(conflict.current);
});
