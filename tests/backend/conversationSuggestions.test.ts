// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import type { SuggestedEntry } from '../../src/domain/suggested';
import { wholeLines } from '../../src/backend/ownFile';
import { Mem } from './reviewKit';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const key = 'deal:d1:c1';
const pair = { answer: 'a1', question: 'q1' };
const proposal = { ...pair, text: 'Is it signed?', proposed: true, order: 0 } as const;
const dismissal = { ...pair, putAway: true } as const;
const verdict = { ...pair, text: proposal.text, verdict: { verdict: 'yes', why: 'Signed copy.' } } as const;
const message = { id: pair.answer, role: 'ai', text: 'Signed on Monday.', state: 'done', at: '2026-11-01' } as const;

function open(shared: Mem, installId = 'reader', local = new Mem(), user = () => 'reader') {
  return conversationLog({ shared, local, installId, user, clock: () => '2026-11-02', pollMs: 10 });
}

function append(shared: Mem, pc: string, seq: number, at: string, payload: object, by = 'reader') {
  shared.append(`talk-${pc}-0.jsonl`, JSON.stringify({ v: 1, pc, seq, at, by, key, ...payload }) + '\n');
}

it('ignores damaged facts, isolates people, and keeps message-only readers compatible', async () => {
  const shared = new Mem();
  const store = open(shared, 'reader');
  await store.save(key, [message]);
  append(shared, 'office', 0, '2026-11-01', { s: proposal }, 'RÉADER');
  append(shared, 'office', 1, '2026-11-01', { s: { ...verdict, text: 'Different wording?' } });
  append(shared, 'office', 2, '2026-11-01', { s: { ...dismissal, putAway: 'broken' } });
  append(shared, 'office', 3, '2026-11-01', { s: dismissal }, 'another-person');
  append(shared, 'reader', 10, '2026-11-02', { s: dismissal }, 'another-person');
  expect(await store.loadSuggested()).toEqual({ ok: true, value: { [key]: [proposal] } });
  expect(await store.load()).toEqual({ ok: true, value: { [key]: [message] } });
  await store.save(key, [{ ...message, id: 'a2' }]);
  const own = wholeLines(shared.read('talk-reader-0.jsonl') ?? '').map((line) => JSON.parse(line));
  // A message-only build requires m and passes over s.
  expect(own.filter((line) => line.m).map((line) => line.m.id)).toEqual(['a1', 'a2']);
  expect(own.at(-1)?.seq).toBe(11);
});

it('folds older facts, both PCs’ dismissals, and the newest matching verdict in every arrival order', async () => {
  vi.useFakeTimers();
  try {
    const other = { ...dismissal, question: 'q2' };
    const facts = [proposal, dismissal, verdict];
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const order of orders) {
      const shared = new Mem();
      const store = open(shared);
      const watched = vi.fn();
      const stop = store.watch(watched);
      append(shared, 'office', 3, '2026-11-04', { s: { ...verdict, verdict: { verdict: 'no', why: 'Older.' } } });
      append(shared, 'office', 4, '2026-11-08', { s: { ...verdict, text: 'Edited wording?' } });
      append(shared, 'laptop', 4, '2026-11-09', { s: other });
      await vi.advanceTimersByTimeAsync(10);
      for (const index of order) {
        append(shared, 'office', index, ['2026-11-02', '2026-11-07', '2026-11-05'][index], { s: facts[index] });
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(watched).toHaveBeenCalledTimes(4);
      const entries = { [key]: expect.arrayContaining([{ ...proposal, ...dismissal, ...verdict }, other]) };
      expect(await store.loadSuggested()).toEqual({ ok: true, value: entries });
      expect(await open(shared).loadSuggested()).toEqual({ ok: true, value: entries });
      stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('appends one fact without overwriting the newer answer and reports changes read by a no-op save', async () => {
  vi.useFakeTimers();
  try {
    const shared = new Mem();
    const office = open(shared, 'office');
    const home = open(shared, 'home');
    await office.save(key, [message]);
    await home.load();
    const changed = vi.fn();
    const stop = home.watch(changed);
    const newer = { ...message, text: 'Signed on Tuesday.' };
    append(shared, 'office', 1, '2026-11-03', { m: newer });
    await home.save(key, [newer]);
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledOnce();

    const latest = { ...message, text: 'Signed on Wednesday.' };
    append(shared, 'office', 2, '2026-11-04', { m: latest });
    expect(await home.saveSuggested(key, dismissal)).toEqual({ ok: true, value: undefined });
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(2);
    const lines = wholeLines(shared.read('talk-home-0.jsonl') ?? '').map((line) => JSON.parse(line));
    expect(lines).toEqual([{ v: 1, pc: 'home', seq: 0, at: '2026-11-02', by: 'reader', key, s: dismissal }]);
    expect(await home.load()).toEqual({ ok: true, value: { [key]: [latest] } });
    expect(await office.load()).toEqual({ ok: true, value: { [key]: [latest] } });
    expect(await office.loadSuggested()).toEqual({ ok: true, value: { [key]: [dismissal] } });
    stop();
  } finally {
    vi.useRealTimers();
  }
});

it('reuses refused local numbers and shares a locally committed suggestion when the folder returns', async () => {
  const shared = new Mem();
  const local = new Mem();
  const localAppend = vi.spyOn(local, 'append').mockImplementationOnce(() => { throw new Error('Local refusal'); });
  const store = open(shared, 'office', local);
  expect(await store.saveSuggested(key, dismissal)).toMatchObject({ ok: false, error: { kind: 'failed' } });
  expect(await store.loadSuggested()).toEqual({ ok: true, value: {} });
  expect(wholeLines(shared.read('talk-office-0.jsonl') ?? '')).toEqual([]);
  expect(localAppend).toHaveBeenCalledOnce();
  const sharedAppend = vi.spyOn(shared, 'append').mockImplementationOnce(() => { throw new Error('Shared refusal'); });
  expect(await store.saveSuggested(key, dismissal)).toMatchObject({ ok: false, keptLocally: true });
  const lines = wholeLines(local.read('talk-office-0.jsonl') ?? '');
  expect(lines.map((line) => JSON.parse(line).seq)).toEqual([0]);
  expect(await open(shared).loadSuggested()).toEqual({ ok: true, value: {} });
  sharedAppend.mockRestore();
  expect(await store.loadSuggested()).toEqual({ ok: true, value: { [key]: [dismissal] } });
  expect(await open(shared).loadSuggested()).toEqual({ ok: true, value: { [key]: [dismissal] } });
});

/** A synced folder whose files have a modification time that moves on every change, as a disk's do. */
class Versioned extends Mem {
  private versions = new Map<string, number>();
  private bump(name: string) { this.versions.set(name, (this.versions.get(name) ?? 0) + 1); }
  append(name: string, text: string) { super.append(name, text); this.bump(name); }
  write(name: string, text: string) { super.write(name, text); this.bump(name); }
  modifiedAt(name: string) { return this.versions.get(name) ?? 0; }
}

it('reloads all 2,500 put-aways for 100 answers across all log segments', async () => {
  const shared = new Versioned();
  const local = new Mem();
  const options = { shared, local, installId: 'office', user: () => 'reader', segmentBytes: 16_384 };
  const office = conversationLog(options);
  const questions = portfolioQuestions();
  const entries = Array.from({ length: 2500 }, (_, index) => {
    const question = index % questions.length;
    return {
      answer: `a${Math.floor(index / 25)}`, question: `q${question}`, text: questions[question], putAway: true,
    } as const;
  });
  const answers = Array.from({ length: 100 }, (_, index) => ({
    ...message, id: `a${index}`, text: `The data room contains a signed copy. Request: ${questions[index * 23]}`,
  }));
  expect(await office.save(key, answers)).toEqual({ ok: true, value: undefined });
  for (const entry of entries) {
    expect(await office.saveSuggested(key, entry)).toEqual({ ok: true, value: undefined });
  }
  expect(shared.list().length).toBeGreaterThan(1);
  const reader = open(shared);
  const reads = vi.spyOn(shared, 'read');
  const result = await reader.loadSuggested();
  const encoded = (records: SuggestedEntry[]) => records.map(({ answer, question, text, putAway }) =>
    JSON.stringify([answer, question, text, putAway])).sort();
  expect(result.ok && encoded(result.value[key])).toEqual(encoded(entries));
  expect(new Set(reads.mock.calls.map(([name]) => name))).toEqual(new Set(shared.list()));
  const messages = await reader.load();
  expect(messages.ok && new Set(messages.value[key])).toEqual(new Set(answers));
});
