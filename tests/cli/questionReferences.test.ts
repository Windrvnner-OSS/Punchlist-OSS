// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { expect, test, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { carry, pc, row, syncAll } from '../app/pcs';
import { dealList } from '../backend/dealList';
import { action, setup } from './runnerHarness';

const catalog = { rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS };

async function scaleDeal() {
  const first = pc('PC A', 'ada');
  const second = pc('PC B', 'bea');
  await first.store.boot();
  expect((await first.store.dispatch(CreateDeal, { name: 'Solar Portfolio', folders: [] })).ok).toBe(true);
  const dealId = Object.keys(first.store.get().deals)[0];
  await first.store.loadDeal(dealId, { gaps: false });
  const rows = dealList().items.map((text, index) => row(index + 1, text));
  expect((await first.store.dispatch(ImportQuestions, { dealId, rows })).ok).toBe(true);
  carry(first.shared, second.shared);
  await second.store.boot();
  await second.store.loadDeal(dealId, { gaps: false });
  const questions = dealQuestions(first.store.get(), dealId);
  expect(questions).toHaveLength(2_400);
  const contested = questions.filter((question) => question.n <= 130);
  for (const { id } of contested) {
    for (const [peer, response] of [[first, 'Executed copy filed'], [second, 'Only the draft is on file']] as const) {
      const saved = await peer.store.dispatch(SetResponse, { dealId, questionId: id, response });
      expect(saved.ok, saved.ok ? '' : saved.error.message).toBe(true);
    }
  }
  await syncAll(first, second);
  expect(Object.keys(first.store.get().conflicts)).toHaveLength(130);
  return { first, questions };
}

test('answer, close and mark seen accept numbers in a deal with 2,400 questions and 130 conflicts', async () => {
  const { first, questions } = await scaleDeal();
  const session = createCatalogSession(first.store);
  try {
    const cli = setup({ ...catalog, reply: (request) => session.dispatch(request) });
    const deal = ['--deal', '  Solar Portfolio '];
    const answer = await cli.go('answer', 'question', '2400', 'Due Friday', ...deal, '--format', 'json');
    expect(answer, cli.out.at(-1)).toBe(0);
    const target = questions.find(({ n }) => n === 2400);
    expect(cli.wrote('SetResponse')[0]?.input).toMatchObject({ questionId: target?.id, response: 'Due Friday' });
    expect(JSON.parse(cli.out.at(-1) ?? '').deal).toMatchObject({ name: 'Project Solar Portfolio', number: 1 });
    expect(await cli.go('close', 'questions', '2400', '2399', ...deal), cli.err.at(-1)).toBe(0);
    expect(await cli.go('mark', 'questions', '2400', '--seen', ...deal), cli.err.at(-1)).toBe(0);
    expect(cli.wrote('MarkQuestionsSeen')[0]?.input).toMatchObject({ questions: [target?.id] });
    expect(first.store.get().questions[target?.id ?? '']).toMatchObject({ response: 'Due Friday', status: 'closed' });
  } finally {
    session.dispose();
  }
}, processTimeout);

test('an ambiguous number prevents the entire batch from reaching the host', async () => {
  const cli = setup({
    ...catalog,
    reply(request) {
      if (request.name !== 'GetQuestion') return undefined;
      const { question } = request.input as { question: string };
      return question === '9' ? action({ id: 'q_9' }) : {
        ok: false, error: { kind: 'rejected', message: `More than one question is numbered ${question}` },
      };
    },
  });
  expect(await cli.go('mark', 'questions', '9', '4', '--seen', '--deal', '1')).toBe(1);
  expect(cli.wrote('MarkQuestionsSeen')).toHaveLength(0);
  expect(cli.err.at(-1)).toContain('More than one question is numbered 4');
});

test('restore matches the primary snapshot or the explicitly selected copy across pages', async () => {
  const cli = setup({
    ...catalog,
    reply(request) {
      if (request.name !== 'Deleted') return undefined;
      const { page } = request.input as { page: number };
      const row = page === 1
        ? { kind: 'question', number: '9', id: 'q_1' }
        : { kind: 'question', number: '4', id: 'q_1', copy: 'version-a' };
      return action({ items: [row], page, pages: 2, total: 2 });
    },
  });
  expect(await cli.go('restore', 'questions', '4', '--deal', '1')).toBe(1);
  expect(cli.err.at(-1)).toMatch(/specify --copy/i);
  expect(cli.wrote('RestoreQuestion')).toHaveLength(0);
  expect(await cli.go('restore', 'questions', '4', '--copy', 'version-b', '--deal', '1')).toBe(1);
  expect(cli.err.at(-1)).toContain('Deleted question not found');
  expect(cli.wrote('RestoreQuestion')).toHaveLength(0);
  expect(await cli.go('restore', 'questions', '4', '--copy', 'version-a', '--deal', '1')).toBe(0);
  expect(cli.wrote('RestoreQuestion')[0]?.input).toMatchObject({ questionId: 'q_1', copy: 'version-a' });
  expect(await cli.go('restore', 'questions', '9', '--deal', '1')).toBe(0);
  expect(cli.wrote('RestoreQuestion')[1]?.input).toMatchObject({ questionId: 'q_1' });
});

test('a suggestion operation resolves the number against its conversation deal', async () => {
  const deal = 'd_00000000000000000000000001';
  const conversation = `deal:${deal}`;
  const cli = setup({
    ...catalog,
    reply: ({ name }) => name === 'GetQuestion' ? action({ id: 'q_4' }) : undefined,
  });
  expect(await cli.go(
    'dismiss', 'suggestion', '--conversation', conversation, '--answer-id', 'answer', '--question-id', '4',
  )).toBe(0);
  expect(cli.wrote('GetQuestion')[0]?.input).toEqual({ deal, question: '4' });
  expect(cli.wrote('DismissSuggestion')[0]?.input).toMatchObject({ questionId: 'q_4' });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
