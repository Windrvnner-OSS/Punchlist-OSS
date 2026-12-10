import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { dealQuestions, unresolvedTargets } from '../../src/app/state';
import { linkApproval } from '../../src/app/unresolvedLinks';
import type { CommandReceipt } from '../../src/app/command';
import type { Result } from '../../src/domain/result';
import { emptyDeal, make } from './dealKit';

function createdId(result: Result<CommandReceipt>): string {
  if (!result.ok) throw new Error(result.error.message);
  if (!result.value.created) throw new Error('Missing created record');
  return result.value.created.id;
}

export async function mixedUnresolved() {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const createdFinding = createdId(await store.dispatch(CreateFinding, {
    dealId, title: 'Missing tax certificate', workstream: 'Tax',
  }));
  const linkedFinding = createdId(await store.dispatch(CreateFinding, {
    dealId, title: 'Unrecorded easement', workstream: 'Legal',
  }));
  const itemQuestion = createdId(await store.dispatch(CreateQuestion, {
    dealId, text: 'Please provide the agreement',
  }));
  const findingQuestion = createdId(await store.dispatch(CreateQuestion, {
    dealId, text: 'Please provide the easement', workstream: 'Legal',
  }));
  await store.refreshChecklist(dealId);
  const state = store.get();
  const targets = unresolvedTargets(state, dealId);
  const [gap, retry] = targets.filter((point) => point.kind === 'gap');
  const finding = targets.find((point) => point.findingId === linkedFinding);
  if (!gap || !retry || !finding) throw new Error('Missing unresolved test points');
  const links = [
    { point: gap.key, ...linkApproval({ point: gap, q: state.questions[itemQuestion] }) },
    { point: finding.key, ...linkApproval({ point: finding, q: state.questions[findingQuestion] }) },
  ];
  const points = [{ key: 'f:' + createdFinding, text: 'Please provide the tax certificate', workstream: 'Tax' }];
  const expectedResults = () => {
    const created = dealQuestions(store.get(), dealId).find((question) => question.text === points[0].text);
    if (!created) throw new Error('Missing the committed tax question');
    return [
      {
        result: 'created', point: points[0].key, questionId: created.id, number: 3,
        workstream: 'Tax', linkedFinding: createdFinding,
      },
      { result: 'linked', point: gap.key, questionId: itemQuestion, number: 1, workstream: '', linkedItem: gap.itemId },
      {
        result: 'linked', point: finding.key, questionId: findingQuestion, number: 2,
        workstream: 'Legal', linkedFinding,
      },
    ];
  };
  return { store, dealId, data: { points, links, out: [{ key: retry.key }] }, expectedResults };
}
