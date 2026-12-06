import { ulidIds } from '../../src/adapters/runtime';
import type { Backend } from '../../src/backend/compose';
import { resultValue } from '../../src/domain/result';
import { seedPortfolioConflicts } from '../fixtures/portfolioConflicts';

export async function seedPortfolio(
  office: Backend, home: Backend, officeFolder: string, homeFolder: string,
  dealId: string, questionId: string, at: string,
) {
  const { last, lastFinding } =
    await seedPortfolioConflicts(office, home, officeFolder, homeFolder, dealId, questionId, at);

  const base = resultValue(await office.repo.get('question', last.id))!;
  const id = ulidIds.next('op');
  const operation = {
    id, command: 'EditQuestionField', dealId, targets: [last.id], state: 'pending',
    startedAt: at, input: { dealId, questionId: last.id, field: 'text', value: 'Unwritten' },
    baseRevs: { [last.id]: base.rev },
  };
  resultValue(await office.repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  return { operation, last, lastFinding };
}
