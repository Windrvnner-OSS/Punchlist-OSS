import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { Question, wordingHash } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { seed } from '../host/hostLifecycleHarness';
import { withCatalogHost } from '../host/dispatchCatalogFixture';

export async function withSeededQuestion(
  work: (store: Store, input: Awaited<ReturnType<typeof seed>>) => Promise<void>,
) {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost((host) => work(host.active()!.store, input), async (options) => {
    input = await seed(options);
  });
}

export async function prepareDraft(store: Store, questionId: string, response?: string) {
  const { repo } = store.services;
  const saved = resultValue(await repo.get('question', questionId))!;
  const row = Question.parse(saved.envelope.data);
  const draft = { status: 'found', text: 'Draft from the documents', forWording: wordingHash(row.text) };
  const data = { ...row, draft, ...(response === undefined ? {} : { response }) };
  resultValue(await repo.transaction({
    writes: [{ kind: 'question', id: questionId, expectedRev: saved.rev, data }],
  }));
  return { peer: createCatalogSession(store), draft };
}
