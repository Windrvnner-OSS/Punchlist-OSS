/**
 * A draft whose valid reply the folder refuses to save, until its tries run out, is a failed draft:
 * with the debug failure log on, its refusal is in the log, and a log that cannot be written is said.
 */
import { describe, expect, it } from 'vitest';
import { limit, world } from './draftReplyFixture';
import { refuse, toAQuestion } from '../adapters/memRepo';
import type { MemoryFailures } from '../adapters/failures';

const folderRefusal = () => Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
const refusesFoundReply = (text: string) => toAQuestion(text) && text.includes('"status":"found"');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!condition() && Date.now() < end) await pause(10);
  expect(condition()).toBe(true);
}

/** A draft asked for, then its reply refused by the folder until the reply's tries run out. */
async function draftRefusedUntilTriesRunOut(openFailures?: (failures: MemoryFailures) => void) {
  limit.replyTries = 2;
  limit.failureLog = true;
  const fixture = await world();
  openFailures?.(fixture.failures);
  const question = fixture.qs()[1300];
  const opId = await fixture.draft(question);
  const restoreFolder = refuse(fixture.repo.shared, refusesFoundReply, folderRefusal);
  fixture.answer();
  await fixture.store.settled(opId);
  await until(() => !fixture.store.liveRequests.has(opId));
  restoreFolder();
  limit.replyTries = 5;
  limit.failureLog = false;
  return { fixture, question };
}

describe('a draft reply refused until its tries run out, with the failure log on', () => {
  it('is in the failure log, with the refusal', async () => {
    const { fixture, question } = await draftRefusedUntilTriesRunOut();
    expect(fixture.now(question.id).draft?.status).toBe('failed');
    const lines = fixture.failures.read().filter((line) => line.id === question.id);
    expect(lines).toHaveLength(1);
    expect(lines[0].cause).toMatch(/could not be saved|EIO/);
  }, 30_000);

  it('says so on the draft when the failure log itself cannot be written', async () => {
    const full = {
      ok: false, error: { kind: 'failed', message: 'Could not append the failure log', cause: 'EIO: disk write' },
    } as const;
    const { fixture, question } = await draftRefusedUntilTriesRunOut((failures) => {
      failures.refuse = full;
    });
    expect(fixture.now(question.id).draft?.error).toContain(
      'failure log could not be written: Could not append the failure log (EIO: disk write)',
    );
  }, 30_000);
});
