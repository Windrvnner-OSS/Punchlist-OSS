import { expect, it } from 'vitest';
import { redactedCause } from '../../src/backend/requestDiagnostics';
import { errorText } from '../../src/domain/result';
import { auditScale } from '../fixtures/auditScale';

const secret = 'fixture-request-key';

it('keeps the driver record when its details are a Buffer', () => {
  const cause = { code: 'EIO', details: Buffer.from('upstream closed connection') };
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text).toContain('"code":"EIO"');
  expect(text).toContain('upstream closed connection');
});

it('keeps every buffered diagnostic at deal scale without leaking credentials', () => {
  const records = auditScale((index) => ({
    code: index % 2 === 0 ? 'EIO' : 'ECONNRESET',
    details: Buffer.from(`Upstream closed while reading schedule ${index} of the purchase agreement for ${secret}`),
  }));
  const cause = { records };
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text.includes(secret)).toBe(false);
  expect(text.match(/for \*\*\*/g)).toHaveLength(records.length);
  for (const [index, record] of records.entries()) {
    expect(text).toContain(`schedule ${index} of the purchase agreement for ***`);
    expect(record.details.toString()).toContain(secret);
  }
});

it.each([
  { value: new Uint16Array([42, 105]), detail: '105' },
  { value: Uint8Array.of(42, 105).buffer, detail: '2a 69' },
  { value: new Date('2026-01-02T03:04:05Z'), detail: '2026-01-02T03:04:05.000Z' },
  { value: new RegExp(`refused-${secret}`), detail: 'refused-***' },
  { value: new URL(`https://example.test/${secret}`), detail: 'https://example.test/***' },
  { value: new Map([[secret, Buffer.from(`peer refused ${secret}`)]]), detail: 'peer refused ***' },
  { value: new Set([Buffer.from(`peer reset ${secret}`)]), detail: 'peer reset ***' },
])('preserves the native diagnostic for $detail', ({ value, detail }) => {
  const cause = { code: 'EIO', value };
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text).toContain('"code":"EIO"');
  expect(text).toContain(detail);
  expect(text.includes(secret)).toBe(false);
});

it('keeps cycles through native collections without dropping the surrounding diagnostic', () => {
  const entries = new Map<string, unknown>();
  const cause = { code: 'EIO', entries };
  entries.set('request', cause);
  entries.set('detail', Buffer.from(`peer reset ${secret}`));
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text).toContain('[Circular]');
  expect(text).toContain('peer reset ***');
});

it('keeps non-UTF-8 bytes without exposing credentials encoded in the same buffer', () => {
  const details = Buffer.concat([Buffer.of(255), Buffer.from(secret), Buffer.of(254)]);
  const cause = { details };
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text).toContain('ff2a2a2afe');
});

it('redacts credentials in binary views as well as Buffer text', () => {
  const details = new Uint8Array(Buffer.from(`peer reset ${secret}`));
  const cause = { details };
  const text = errorText(redactedCause(new Error('connection failed', { cause }), [secret]));
  expect(text).toContain('peer reset ***');
});

it('redacts XML and Base64 credential spellings in non-UTF-8 diagnostics', () => {
  const credential = 'fixture<&>request-key';
  const spellings = ['fixture&lt;&amp;&gt;request-key', Buffer.from(credential).toString('base64')];
  for (const spelling of spellings) {
    const details = Buffer.concat([Buffer.of(255), Buffer.from(spelling), Buffer.of(254)]);
    const diagnostic = redactedCause(new Error('connection failed', { cause: { details } }), [credential]);
    expect(errorText(diagnostic)).toContain('ff2a2a2afe');
  }
});
