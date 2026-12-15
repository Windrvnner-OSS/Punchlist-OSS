// @vitest-environment node
import { contentMark } from '../../src/domain/versions';
import { expect, test, vi } from 'vitest';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateFinding, EditFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { ApplyItemResolution } from '../../src/app/commands/itemResolution';
import { CreateQuestion, SetQuestionStatus, SetResponse } from '../../src/app/commands/questions';
import { readKeptNotices } from '../../src/app/keptNotices';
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

const asked = {
  gap: `Has this been provided in full: ${text}, ${need}`,
  finding: `Does the answer fully resolve this issue: ${title}. ${detail}`,
};

test.each([
  ['gap', 'no'], ['gap', 'partly'], ['gap', 'yes'], ['finding', 'no'], ['finding', 'partly'], ['finding', 'yes'],
] as const)('a judged %s answer keeps its "%s" verdict and the model\'s reason', async (target, verdict) => {
  const { store, respond } = await fixture(target);
  store.services.ai.addresses = async () => ok({ verdict, why: 'Only a claim, no document.' });
  await respond();
  await store.quiesce();
  const expected = `Question 1, Project Recovery fixture: asked "${asked[target]}", the answer "${answer}" was judged `
    + `"${verdict}": Only a claim, no document.`;
  expect(readKeptNotices(store.services.local).map(({ text }) => text)).toEqual([expected]);
  expect(store.get().ui.toasts.filter(({ kept }) => kept).map(({ text }) => text)).toEqual([expected]);
});

test.each(['no', 'yes'] as const)('a "%s" verdict with a blank reason is kept as none given', async (verdict) => {
  const { store, respond } = await fixture('gap');
  store.services.ai.addresses = async () => ok({ verdict, why: ' ' });
  await respond();
  await store.quiesce();
  expect(readKeptNotices(store.services.local).map(({ text }) => text)).toEqual([
    `Question 1, Project Recovery fixture: asked "${asked.gap}", the answer "${answer}" was judged "${verdict}": `
    + 'no reason given',
  ]);
});

test('a failed judgment keeps no verdict, and a superseded one keeps the answer it judged', async () => {
  const { store, respond } = await fixture('gap');
  const release = gate<void>();
  store.services.ai.addresses = async ({ answer: current }) => {
    if (current !== answer) return fail({ kind: 'failed', message: 'Model service returned an error' });
    await release.promise;
    return ok({ verdict: 'no', why: 'Stale verdict' });
  };
  await respond();
  await respond('Coverage is still under review.');
  release.resolve();
  await store.quiesce();
  expect(readKeptNotices(store.services.local).map(({ text }) => text)).toEqual([
    `Question 1, Project Recovery fixture: asked "${asked.gap}", the answer "${answer}" was judged "no": Stale verdict`,
  ]);
});

test('two different answers judged alike stay two notices', async () => {
  const { store, respond } = await fixture('gap');
  store.services.ai.addresses = async () => ok({ verdict: 'no', why: 'Not provided.' });
  await respond('First reply');
  await store.quiesce();
  await respond('Second reply');
  await store.quiesce();
  expect(readKeptNotices(store.services.local)).toHaveLength(2);
});

test('forty judged answers keep forty distinct verdicts', async () => {
  const { store, dealId, id } = await fixture('gap');
  store.services.ai.addresses = async (input) => ok({ verdict: 'no', why: `Reason for ${input.answer}` });
  for (let n = 0; n < 40; n++) {
    const created = resultValue(await store.dispatch(CreateQuestion, { dealId, text: `Ask ${n}`, linkedItem: id }));
    resultValue(await store.dispatch(SetResponse, { dealId, questionId: created.created!.id, response: `Reply ${n}` }));
  }
  await store.quiesce();
  expect(new Set(readKeptNotices(store.services.local).map(({ text }) => text)).size).toBe(40);
});

test.each(['gap', 'finding'] as const)('an answer judged against changed %s wording keeps both', async (target) => {
  const { store, id, dealId, respond } = await fixture(target);
  store.services.ai.addresses = async () => ok({ verdict: 'no', why: 'Not provided.' });
  await respond();
  await store.quiesce();
  const changed = 'Coverage for the new site';
  if (target === 'gap') {
    store.services.ai.checklist = async () => ok([{ id, text, need: changed, result: 'gap', docs: [] }]);
  } else {
    resultValue(await store.dispatch(EditFinding, {
      dealId, findingId: id, title, workstream: 'Insurance', body: [changed],
    }));
  }
  await respond('Pending');
  await store.quiesce();
  await respond();
  await store.quiesce();
  const kept = readKeptNotices(store.services.local).map(({ text: notice }) => notice);
  expect(kept.filter((notice) => notice.includes(`"${answer}"`))).toHaveLength(2);
});
