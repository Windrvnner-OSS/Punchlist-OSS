import { copyFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ulidIds } from '../../src/adapters/mocks';
import type { Backend } from '../../src/backend/compose';
import type { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import type { Transaction } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

export function exchange(from: string, to: string) {
  for (const file of readdirSync(from).filter((name) => name.startsWith('changes-'))) {
    copyFileSync(path.join(from, file), path.join(to, file));
  }
}

export async function seedPortfolio(
  office: Backend, home: Backend, officeFolder: string, homeFolder: string,
  dealId: string, questionId: string, at: string,
) {
  const existing = resultValue(await office.repo.get('question', questionId))!;
  const questions = portfolioQuestions().map((text, index) => ({
    id: index === 0 ? questionId : ulidIds.next('q'),
    dealId, text, n: index + 1, createdAt: at, updatedAt: at, rev: 1,
  }));
  const findings = Array.from({ length: 120 }, (_, index) => ({
    id: ulidIds.next('f'), dealId, title: `Portfolio review ${index + 1}`, workstream: 'Finance',
    origin: 'human', raisedAt: at, createdAt: at, updatedAt: at, rev: 1,
    sources: [{ doc: 'Portfolio review.pdf', loc: `p. ${index + 1}`, docId: 'portfolio-review' }],
  }));
  const writes: Transaction['writes'] = [
    ...questions.map((data, index) => ({
      kind: 'question' as const, id: data.id, data, expectedRev: index === 0 ? existing.rev : null,
    })),
    ...findings.map((data) => ({ kind: 'finding' as const, id: data.id, data, expectedRev: null })),
  ];
  resultValue(await office.repo.transaction({
    writes, index: { dealId, add: writes.map(({ kind, id }) => ({ kind, id })) },
  }));
  exchange(officeFolder, homeFolder);
  resultValue(await home.repo.sync!());

  const diverge = async (backend: Backend, offset: number) => {
    const writes = await Promise.all(questions.slice(0, 101).map(async ({ id }, index) => {
      const row = resultValue(await backend.repo.get('question', id))!;
      const data = { ...row.envelope.data as Question, text: questions[index + offset].text };
      return { kind: 'question' as const, id, expectedRev: row.rev, data };
    }));
    resultValue(await backend.repo.transaction({ writes }));
  };
  await diverge(office, 101);
  await diverge(home, 202);
  exchange(homeFolder, officeFolder);
  exchange(officeFolder, homeFolder);
  resultValue(await office.repo.sync!());
  const last = questions.at(-1)!;
  const base = resultValue(await office.repo.get('question', last.id))!;
  const id = ulidIds.next('op');
  const operation = {
    id, command: 'EditQuestionField', dealId, targets: [last.id], state: 'pending',
    startedAt: at, input: { dealId, questionId: last.id, field: 'text', value: 'Unwritten' },
    baseRevs: { [last.id]: base.rev },
  };
  resultValue(await office.repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  return { operation, last, lastFinding: findings.at(-1)! };
}
