// @vitest-environment node
import { expect, it } from 'vitest';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateQuestion } from '../../src/app/commands/questions';
import { ok } from '../../src/domain/result';
import { journalRecords } from '../adapters/journalFixtures';
import { val } from '../backend/reviewKit';
import { deal, make } from './importKit';

it.each([false, true])('keeps complete draft receipts when the first settlement is refused: %s', async (refuse) => {
  const { store, repo, kv } = make();
  const append = kv.local.append.bind(kv.local);
  let refusals = 0;
  kv.local.append = (name, value) => {
    if (refuse && !refusals && name === 'ops.json' && hasSettledRequest(value)) {
      refusals++;
      throw new Error('First draft receipt refused');
    }
    append(name, value);
  };
  const dealId = await deal(store);
  val(await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the terms.' }));
  const [question] = Object.values(store.get().questions);
  store.services.ai.draft = async () => ok({ status: 'found', text: 'Confirmed.', sources: [] });
  const { opId } = val(await store.dispatch(RequestDraft, { dealId, questionId: question.id }));
  await store.settled(opId);

  const operations = val(await repo.list('op')).filter(({ id }) => {
    const operation = store.get().ops[id];
    return operation?.command === 'RequestDraft' || operation?.command === 'ApplyDraft';
  });
  expect(refusals).toBe(refuse ? 1 : 0);
  expect(operations).toHaveLength(2);
  for (const { id, rev, envelope } of operations) {
    expect(envelope.data).toEqual(store.get().ops[id]);
    expect(store.get().ops[id].resultRevs?.[question.id]).toBeGreaterThan(question.rev);
    const recovered = refuse && store.get().ops[id].command === 'RequestDraft';
    expect(rev).toBe(recovered ? 3 : 2);
  }
});

function hasSettledRequest(journal: string): boolean {
  const entries = Object.values(journalRecords(Buffer.from(journal)) as Record<string, {
    data: { command: string; state: string };
  }>);
  return entries.some(({ data }) => data.command === 'RequestDraft' && data.state === 'succeeded');
}
