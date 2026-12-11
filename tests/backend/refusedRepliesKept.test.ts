// @vitest-environment node
// A reply the app cannot use is kept once for every try, with the model that wrote it and the reply as it came, so
// the failure log can say why a call failed. A reword call stands in for any call that reads JSON.
import { expectOk } from '../expectOk';
import { describe, expect, it } from 'vitest';
import { setup, Mem, type Call } from './reviewKit';
import { OVER_TARGET_REASON } from '../../src/backend/overlongText';
import { MemoryFailures } from '../adapters/failures';

const reword = async (script: (c: Call) => unknown) => {
  const failures = new MemoryFailures();
  const s = setup(script, {}, { shared: new Mem(), installId: 'pc', failures });
  const result = await s.ai.reword!({ items: ['Item 1 is in place'] });
  return { failures: failures.lines, result };
};

describe('replies that cannot be used', () => {
  it('keeps an empty reply once for each try, and nothing more', async () => {
    const { failures, result } = await reword(() => '');
    expect(result.ok).toBe(false);
    expect(failures.map((line) => line.what)).toEqual(['rejected reply', 'rejected reply', 'rejected reply']);
    expect(failures.every((line) => line.reply === ''
      && /^\S+ \(.+\): The reply could not be used\./.test(line.cause))).toBe(true);
  });

  it('keeps the reason of an overlong reply, not only that it was refused', async () => {
    const over = JSON.stringify({ items: [{ n: 1, text: 'x'.repeat(40_000) }] });
    const { failures } = await reword(() => over);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((line) => line.cause.includes(OVER_TARGET_REASON.trim().slice(0, 30)))).toBe(true);
  });

  it('keeps a reply that is not JSON as it came, and what repair gave, with the model', async () => {
    const { failures } = await reword((c) => (c.prompt.includes('Propose new wording') ? 'Sorry, I cannot.' : 'No.'));
    expect(failures.map((line) => [line.what, line.reply])).toEqual([
      ['unreadable reply', 'Sorry, I cannot.'],
      ['unreadable reply (after repair)', expect.any(String)],
    ]);
    expect(failures[0].cause).toMatch(/^\S+ \(.+\): The reply could not be read as JSON\.$/);
  });

  it('keeps the original unreadable reply too when its repair is then refused', async () => {
    const failures = new MemoryFailures();
    const s = setup(() => ({}), {}, { shared: new Mem(), installId: 'pc', failures });
    const over = JSON.stringify({ items: [{ n: 1, text: 'x'.repeat(40_000) }] });
    s.svc.complete = async (input) => (input.prompt.includes('Send it again as valid JSON') ? over : 'Prose, no JSON.');
    await s.ai.reword!({ items: ['Item 1 is in place'] });
    expect(failures.lines.map((line) => [line.what, line.reply === over || line.reply])).toEqual([
      ['unreadable reply', 'Prose, no JSON.'],
      ['rejected reply', true],
    ]);
  });

  it('keeps the original unreadable reply when the repair call itself fails', async () => {
    const failures = new MemoryFailures();
    const s = setup(() => ({}), {}, { shared: new Mem(), installId: 'pc', failures });
    s.svc.complete = async (input) => {
      if (input.prompt.includes('Send it again as valid JSON')) throw new Error('HTTP 400: refused');
      return 'Prose, no JSON.';
    };
    await s.ai.reword!({ items: ['Item 1 is in place'] });
    expect(failures.lines.map((line) => [line.what, line.reply])).toEqual([
      ['unreadable reply', 'Prose, no JSON.'],
      ['json reply retry', undefined],
    ]);
  });
});

describe('a repair that comes back empty', () => {
  it('is kept once for each try, beside the original reply', async () => {
    const failures = new MemoryFailures();
    const s = setup(() => ({}), {}, { shared: new Mem(), installId: 'pc', failures });
    s.svc.complete = async (input) => (input.prompt.includes('Send it again as valid JSON') ? '' : 'Prose, no JSON.');
    await s.ai.reword!({ items: ['Item 1 is in place'] });
    const empties = failures.lines.filter((line) => line.reply === '');
    expect(empties.map((line) => line.what)).toEqual(['rejected reply', 'rejected reply', 'rejected reply']);
    expect(failures.lines.some((line) => line.reply === 'Prose, no JSON.')).toBe(true);
  });
});

describe('a repair cut off at its end', () => {
  it('keeps the original unreadable reply', async () => {
    const failures = new MemoryFailures();
    const s = setup(() => ({}), {}, { shared: new Mem(), installId: 'pc', failures });
    s.svc.complete = async (input) => (input.prompt.includes('Send it again as valid JSON')
      ? '{"items": [{"n": 1, "text": "Item 1 is' : 'Prose, no JSON.');
    await s.ai.reword!({ items: ['Item 1 is in place'] });
    expect(failures.lines.some((line) => line.reply === 'Prose, no JSON.')).toBe(true);
  });
});

describe('a reply that cannot be read says why in the failure', () => {
  it('names the model and why when a reworded reply has no items', async () => {
    const { result } = await reword(() => ({ other: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as { cause?: string }).cause).toMatch(/^\S+ \(.+\): .*could not be read/);
  });

  it('names why when a reworded reply is too long to be used', async () => {
    const long = 'word '.repeat(8000);
    const { result } = await reword(() => ({ items: [{ n: 1, text: long }] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const cause = (result.error as { cause?: string }).cause;
      expect(cause).toMatch(/^\S+ \(.+\): /);
      expect(cause).not.toContain('no "items" list');
    }
  });
});

describe('a reply that needed repair', () => {
  it('is kept as it came even when the repair worked', async () => {
    const failures = new MemoryFailures();
    const s = setup(() => ({}), {}, { shared: new Mem(), installId: 'pc', failures });
    const repaired = JSON.stringify({ items: [{ n: 1, text: 'Item 1 is complete' }] });
    s.svc.complete = async (input) => (input.prompt.includes('Send it again as valid JSON') ? repaired : 'Prose only.');
    const result = await s.ai.reword!({ items: ['Item 1 is in place'] });
    expectOk(result);
    expect(failures.lines.map((line) => [line.what, line.reply])).toEqual([
      ['unreadable reply (repaired)', 'Prose only.'],
    ]);
  });
});
