// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { expect, test, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { okd, row, syncAll, twoPcs } from '../app/pcs';
import { scaleQuestionText } from '../fixtures/qaScale';
import { setup } from './runnerHarness';

test('a title edit keeps concurrent detail and leaves 150 Q&A conflicts untouched', async () => {
  const { A, B, dealId } = await twoPcs();
  const rows = Array.from({ length: 2400 }, (_, index) => row(index + 2, scaleQuestionText(index)));
  okd(await A.store.dispatch(ImportQuestions, { dealId, rows }));
  await syncAll(A, B);
  const questions = dealQuestions(A.store.get(), dealId);
  expect(questions).toHaveLength(2401);
  for (const { id: questionId } of questions.slice(1, 151)) {
    okd(await A.store.dispatch(SetResponse, { dealId, questionId, response: 'Draft pending lender review.' }));
    okd(await B.store.dispatch(SetResponse, { dealId, questionId, response: 'Signed copy in the closing binder.' }));
  }
  await syncAll(A, B);
  expect(Object.keys(A.store.get().conflicts)).toHaveLength(150);

  const seed = { title: 'Access rights are not recorded', workstream: 'Legal', body: ['Survey due.'] };
  okd(await A.store.dispatch(CreateFinding, { dealId, ...seed }));
  const finding = dealFindings(A.store.get(), dealId).find(({ title }) => title === seed.title);
  if (!finding) throw new Error('Finding not created');
  const findingId = finding.id;
  const body = [' Updated survey received. ', ' '];
  const peer = createCatalogSession(A.store);
  const { go, err } = setup({
    rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    async reply(request) {
      const result = await peer.dispatch(request);
      if (request.name === 'GetFinding') {
        okd(await A.store.dispatch(EditFinding, { dealId, findingId, ...seed, body, base: seed }));
      }
      return result;
    },
  });
  try {
    const title = 'Permanent access rights still outstanding';
    expect(await go('edit', 'findings', '--deal', dealId, '--finding-id', findingId, '--title', title)).toBe(0);
    expect(err).toEqual([]);
    expect(A.store.get().findings[findingId]).toMatchObject({ title, body: ['Updated survey received.'] });
    expect(Object.keys(A.store.get().conflicts)).toHaveLength(150);
    expect(dealQuestions(A.store.get(), dealId)).toHaveLength(2401);
  } finally {
    peer.dispose();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
