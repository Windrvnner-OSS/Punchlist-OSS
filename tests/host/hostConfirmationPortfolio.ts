import { expect } from 'vitest';
import { ulidIds } from '../../src/adapters/runtime';
import { composeBackend } from '../../src/backend/compose';
import { Deal, Operation, Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import type { Repository } from '../../src/ports';
import { seedPortfolioConflicts } from '../fixtures/portfolioConflicts';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { base, fixture, seed } from './hostLifecycleHarness';

const at = new Date(base).toISOString();

export async function seedUndoPortfolio(options: ReturnType<typeof fixture>) {
  const { dealId, questionId } = await seed(options);
  const other = fixture();
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(other.backendOptions(other.folder));
  try {
    await seedPortfolioConflicts(office, home, options.folder, other.folder, dealId, questionId, at);
    const target = ulidIds.next('d');
    resultValue(await office.repo.transaction({
      writes: [{
        kind: 'deal', id: target, expectedRev: null,
        data: Deal.parse({ id: target, name: 'Project Import', createdAt: at, updatedAt: at, rev: 0 }),
      }],
      index: { dealId: '_', add: [{ kind: 'deal', id: target }] },
    }));
    return { target, dealId, before: await portfolioSnapshot(office.repo, dealId) };
  } finally {
    await Promise.all([office.close(), home.close()]);
    other.clean();
  }
}

export function pastedRows() {
  return portfolioQuestions().map((text, index) => ({
    n: index + 1, text, askedBy: 'Counsel', workstream: 'Legal', priority: '',
    status: '', received: '', responded: '', response: '', respondedBy: '',
  }));
}

async function portfolioSnapshot(repo: Repository, dealId: string) {
  const [questions, findings, journal] = await Promise.all([
    repo.list('question', dealId), repo.list('finding', dealId), repo.list('op'),
  ]).then((results) => results.map(resultValue));
  const conflicts = questions.filter((row) => row.conflict);
  expect(conflicts).toHaveLength(101);
  expect(findings).toHaveLength(120);
  const audit = await Promise.all([...conflicts, ...findings].map(async ({ id }) => resultValue(await repo.audit(id))));
  return { conflicts, findings, journal, audit };
}

export async function checkUndoPortfolio(
  repo: Repository, seed: Awaited<ReturnType<typeof seedUndoPortfolio>>, opId: string, inverseId: string,
  imported: Question[],
) {
  expect(resultValue(await repo.list('question', seed.target))).toEqual([]);
  expect(imported).toHaveLength(pastedRows().length);
  const after = await portfolioSnapshot(repo, seed.dealId);
  expect(after.conflicts).toEqual(seed.before.conflicts);
  expect(after.findings).toEqual(seed.before.findings);
  expect(after.audit).toEqual(seed.before.audit);
  const before = new Set(seed.before.journal.map(({ id }) => id));
  const added = after.journal.filter(({ id }) => !before.has(id)).map(({ envelope }) => Operation.parse(envelope.data));
  expect(added).toHaveLength(2);
  expect(added).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: opId, state: 'succeeded', command: 'ImportQuestions', undoneBy: inverseId }),
    expect.objectContaining({ id: inverseId, state: 'succeeded', command: 'Undo' }),
  ]));
  for (const question of imported) {
    expect(resultValue(await repo.audit(question.id))).toEqual(expect.arrayContaining([
      expect.objectContaining({ opId, kind: 'created', text: 'Imported' }),
      expect.objectContaining({ opId: inverseId, kind: 'undone', undoes: opId }),
    ]));
  }
}
