import { expect, test } from 'vitest';
import { encodeJournalFrame, scanJournalFrames } from '../../src/backend/journalFrames';
import { sha256 } from '../../src/domain/sha256';

const env = { kind: 'op' as const, schema: 999, rev: 1, updatedAt: '2026-01-01T00:00:00Z', data: '雪\n\t' };
const put = (id: string) => ({ put: { id, env } });
const encode = (...ids: string[]) => Buffer.from(encodeJournalFrame(ids.map(put)));
const scan = scanJournalFrames;
const rawFrame = (payload: Uint8Array) => Buffer.concat([
  Buffer.from(`\nJ1:${sha256(payload)}\t`), payload, Buffer.from('\n'),
]);

test('framed transaction is all or none', () => {
  const frame = encode('one', 'two');
  for (let length = 1; length < frame.length; length++) {
    const result = scan(frame.subarray(0, length));
    expect(result.frames).toEqual([]);
    expect(result.tornTail).toBe(true);
  }
  expect(scan(frame).frames[0]?.mutations).toEqual([put('one'), put('two')]);
  for (const payload of [
    Buffer.from([0xff]),
    Buffer.from(JSON.stringify([put('one'), { put: { id: 'two', env: { ...env, kind: 'doc' } } }])),
  ]) {
    const result = scan(rawFrame(payload));
    expect(result.frames).toEqual([]);
    expect(result.damage).toHaveLength(1);
    expect(result.tornTail).toBe(false);
  }
});

test('damaged separators do not swallow intact neighbors', () => {
  const first = encode('first');
  const second = encode('second');
  const last = encode('last');
  for (const [offsets, ids] of [
    [[first.length - 1], ['second', 'last']],
    [[first.length], ['first', 'last']],
    [[first.length - 1, first.length], ['last']],
    [[first.length + 75], ['first', 'last']],
  ] as const) {
    const bytes = Buffer.concat([first, second, last]);
    for (const offset of offsets) {
      bytes[offset] = 0;
    }
    const result = scan(bytes);
    expect(result.frames.flatMap(({ mutations }) => mutations)).toEqual(ids.map(put));
    expect(result.tornTail).toBe(false);
  }
  expect(scan(Buffer.concat([first.subarray(0, -1), second])).frames[0]?.mutations).toEqual([put('second')]);
});

test('uncovered bytes and unsupported framing are reported', () => {
  for (const input of ['{}', '\nJ2:abc\n', '\n\n', 'trailing']) {
    const result = scan(Buffer.concat([Buffer.from(input), encode('intact'), Buffer.from('\n')]));
    expect(result.frames[0]?.mutations).toEqual([put('intact')]);
    expect(result.damage).toHaveLength(2);
    expect(result.tornTail).toBe(false);
  }
});
