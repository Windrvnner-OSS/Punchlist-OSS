// @vitest-environment node
import { contentMark } from '../../src/domain/versions';
import { expect, test, vi } from 'vitest';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateFinding, EditFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { ApplyItemResolution } from '../../src/app/commands/itemResolution';
import { CreateQuestion, SetQuestionStatus, SetResponse } from '../../src/app/commands/questions';
import { unresolvedTargets } from '../../src/app/state';
import { linkApproval } from '../../src/app/unresolvedLinks';
import { itemId } from '../../src/domain/checklist';
import { fail, ok, resultValue } from '../../src/domain/result';
import { gate } from '../fixtures/gate';
import { recoveryApp, recoveryDeal } from './recoveryKit';

const answer = 'The signed policy is attached.\n  Coverage applies in full.';
const text = 'Insurance coverage';
const need = 'An executed policy';
const title = 'Coverage exclusion';
const detail = 'The policy excludes the site.';

async function fixture(target: 'gap' | 'finding', linked = true) {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const id = target === 'gap' ? await gap() : await finding();
  const link = target === 'gap' ? { linkedItem: id } : { linkedFinding: id };
  const question = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: 'Please confirm',
    ...(linked && link),
  })).created!;
  const respond = async (response = answer) =>
    resultValue(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }));
  return { ...app, dealId, id, question, respond, link };

  async function gap() {
    const id = itemId(dealId, text);
    resultValue(await store.dispatch(AddDealItems, {
      dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }],
    }));
    store.services.ai.checklist = async () => ok([{ id, text, need, result: 'gap', docs: [] }]);
    await store.refreshChecklist(dealId);
    return id;
  }

  async function finding() {
    return resultValue(await store.dispatch(CreateFinding, {
      dealId, title, body: [detail], workstream: 'Insurance',
    })).created!.id;
  }
}

test.each(['gap', 'finding'] as const)('a full answer settles a linked %s with a source and Undo', async (target) => {
  const { store, dealId, id, question, respond } = await fixture(target);
  const judge = vi.fn(async () => ok({ verdict: 'yes' as const, why: 'The policy covers the site.' }));
  store.services.ai.addresses = judge;
  await respond();
  const command = target === 'gap' ? 'ApplyItemResolution' : 'SetFindingStatus';
  const settled = await vi.waitFor(() => {
    const op = Object.values(store.get().ops).find((op) => op.command === command && op.state === 'succeeded');
    expect(op).toBeDefined();
    return op!;
  });
  if (target === 'gap') {
    expect(store.get().items[id].resolution).toEqual({
      status: 'resolved', source: { kind: 'response', questionId: question.id, response: contentMark(answer) },
    });
  } else {
    expect(store.get().findings[id]).toMatchObject({
      status: 'closed', note: `Settled by the response to question ${question.number}: ${answer}`,
    });
  }
  expect(judge.mock.calls).toEqual([[{
    dealId, answer, question: target === 'gap'
      ? `Has this been provided in full: ${text}, ${need}`
      : `Does the answer fully resolve this issue: ${title}. ${detail}`,
  }]]);
  resultValue(await store.undo(settled.id));
  await store.retryDeal(dealId);
  await store.quiesce();
  expect(judge).toHaveBeenCalledTimes(1);
  if (target === 'gap') expect(store.get().items[id].resolution).toBeUndefined();
  else expect(store.get().findings[id]).toMatchObject({ status: 'open' });
});

test.each(['partly', 'no', 'failure', 'blank'] as const)('a %s judgment leaves a gap open', async (outcome) => {
  const { store, id, respond } = await fixture('gap');
  const failure = 'Model service returned an error';
  const judge = vi.fn(async () => outcome === 'failure'
    ? fail({ kind: 'failed', message: failure })
    : ok({ verdict: outcome === 'blank' ? 'yes' as const : outcome, why: outcome === 'blank' ? ' ' : 'Incomplete' }));
  store.services.ai.addresses = judge;
  await respond();
  await store.quiesce();
  expect(judge).toHaveBeenCalledTimes(1);
  expect(store.get().items[id].resolution).toBeUndefined();
  if (outcome === 'failure') expect(store.get().ui.toasts.some(({ text }) => text.includes(failure))).toBe(true);
});

test.each(['gap', 'finding'] as const)('a manual decision wins during judgment of a %s', async (target) => {
  const { store, dealId, id, respond } = await fixture(target);
  const release = gate<void>();
  const judge = vi.fn(async () => {
    await release.promise;
    return ok({ verdict: 'yes' as const, why: 'Complete' });
  });
  store.services.ai.addresses = judge;
  await respond();
  const manual = { status: 'not-resolved' as const, reason: 'Exclusion still applies' };
  try {
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1));
    if (target === 'gap') resultValue(await store.dispatch(ApplyItemResolution, {
      dealId, itemId: id, resolution: manual,
    }));
    else resultValue(await store.dispatch(SetFindingStatus, {
      dealId, findingId: id, status: 'closed', note: 'Manual',
    }));
  } finally {
    release.resolve();
  }
  await store.quiesce();
  if (target === 'gap') expect(store.get().items[id].resolution).toEqual(manual);
  else expect(store.get().findings[id].note).toBe('Manual');
});

test.each(['gap', 'finding'] as const)('a changed answer invalidates a pending %s judgment', async (target) => {
  const { store, id, respond } = await fixture(target);
  const release = gate<void>();
  const judge = vi.fn(async ({ answer: current }: { answer: string }) => {
    if (current !== answer) return ok({ verdict: 'no' as const, why: 'Incomplete' });
    await release.promise;
    return ok({ verdict: 'yes' as const, why: 'Complete' });
  });
  store.services.ai.addresses = judge;
  await respond();
  try {
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1));
    await respond('Coverage is still under review.');
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(2));
  } finally {
    release.resolve();
  }
  await store.quiesce();
  if (target === 'gap') expect(store.get().items[id].resolution).toBeUndefined();
  else expect(store.get().findings[id].status).toBe('open');
});

test.each(['gap', 'finding'] as const)('linking an answered question triggers settlement of a %s', async (target) => {
  const { store, dealId, id, question, respond, link } = await fixture(target, false);
  const judge = vi.fn(async () => ok({ verdict: 'yes' as const, why: 'Complete' }));
  store.services.ai.addresses = judge;
  await respond();
  // A closed question can still supply an answer to a finding. Item citations keep their existing guard.
  if (target === 'finding') resultValue(await store.dispatch(SetQuestionStatus, {
    dealId, questionId: question.id, status: 'closed',
  }));
  expect(judge).not.toHaveBeenCalled();
  const state = store.get();
  const point = unresolvedTargets(state, dealId).find((point) => (point.itemId ?? point.findingId) === id)!;
  const approval = linkApproval({ point, q: state.questions[question.id] }).fingerprint;
  resultValue(await store.dispatch(AddUnresolved, {
    dealId, add: [], link: [{ ...link, questionId: question.id, approval }],
  }));
  await store.quiesce();
  expect(judge).toHaveBeenCalledTimes(1);
  if (target === 'gap') expect(store.get().items[id].resolution?.status).toBe('resolved');
  else expect(store.get().findings[id].status).toBe('closed');
});

test.each(['gap', 'finding'] as const)('a repeated answer is judged against a changed %s criterion', async (target) => {
  const { store, id, dealId, respond } = await fixture(target);
  const judged: string[] = [];
  store.services.ai.addresses = async (input) => {
    judged.push(input.question);
    return ok({ verdict: 'no', why: 'Incomplete' });
  };
  async function save(response: string) {
    await respond(response);
    await store.quiesce();
  }
  await save(answer);
  await save('Pending');
  await save(answer);
  expect(judged).toHaveLength(2);
  const changed = 'Coverage for the new site';
  if (target === 'gap') {
    store.services.ai.checklist = async () => ok([{ id, text, need: changed, result: 'gap', docs: [] }]);
  } else {
    resultValue(await store.dispatch(EditFinding, {
      dealId, findingId: id, title, workstream: 'Insurance', body: [changed],
    }));
  }
  await save('Pending');
  await save(answer);
  expect(judged).toHaveLength(4);
  expect(judged[3]).toContain(changed);
});
