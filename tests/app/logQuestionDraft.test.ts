import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { ITEMS } from '../fixtures/pastedList';
import { deal, make, sheet } from './importKit';

vi.setConfig(processDeadlines('testTimeout'));

/** Questions about each site's checklist in a solar portfolio. */
function portfolioLog() {
  const regions = ['Northern', 'Southern', 'Eastern', 'Western'];
  const sites = ['Valley', 'Ridge', 'Plateau', 'Lake', 'Plains'];
  const questions = regions.flatMap((region) => sites.flatMap((site) => ITEMS.map((item) =>
    [`Please provide evidence for ${region} ${site} on this point: ${item.t}.`, item.s])));
  return sheet('Question,Workstream', questions.slice(0, 2000));
}

it('saves identical question text against two distinct findings', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const rows = portfolioLog();
  const imported = await store.dispatch(ImportQuestions, { dealId, rows });
  expectOk(imported);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(2000);
  const titles = ['Lock-up ratio differs from the term sheet', 'Distribution test uses two calculation periods'];
  for (const title of titles) await store.dispatch(CreateFinding, { dealId, title, workstream: 'Financial' });
  const [first, second] = titles.map((title) => Object.values(store.get().findings).find((f) => f.title === title)!.id);
  const text = 'Please confirm the calculation in the executed agreement.';
  const log = (findingId: string) => store.dispatch(CreateQuestion, { dealId, text, linkedFinding: findingId });
  expectOk(await log(first));
  expectOk(await log(second));
  const logged = dealQuestions(store.get(), dealId).filter((question) => question.text === text);
  expect(logged.map(({ linkedFinding }) => linkedFinding)).toEqual([first, second]);
});
