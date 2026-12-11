// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { recoveryApp, recoveryDeal } from './recoveryKit';

const apps: ReturnType<typeof recoveryApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.store.dispose();
});

/** A question whose stored copy another PC changed, while this window still holds the old copy (#1739). */
async function questionChangedElsewhere() {
  const app = recoveryApp();
  apps.push(app);
  const dealId = await recoveryDeal(app);
  await app.store.dispatch(CreateQuestion, { dealId, text: 'Q' });
  const held = Object.values(app.store.get().questions)[0];
  const stored = { ...held, askedBy: 'Lender B', rev: held.rev + 1 };
  const write = { kind: 'question' as const, id: held.id, data: stored, expectedRev: held.rev };
  expect(await app.repo.transaction({ writes: [write] })).toMatchObject({ ok: true });
  return { app, dealId, held };
}

it('refuses an edit that looks unchanged only against an old copy of the record', async () => {
  const { app, dealId, held } = await questionChangedElsewhere();
  const result = await app.store.dispatch(EditQuestionField, {
    dealId, questionId: held.id, field: 'askedBy', value: held.askedBy ?? '',
  });
  expect(result).toMatchObject({ ok: false, error: { kind: 'conflict', recordId: held.id } });
});

it('refuses an unchanged-looking finding edit against an old copy too', async () => {
  const app = recoveryApp();
  apps.push(app);
  const dealId = await recoveryDeal(app);
  const input = { dealId, title: 'Title', workstream: 'Legal', body: ['One'] };
  await app.store.dispatch(CreateFinding, input);
  const held = Object.values(app.store.get().findings)[0];
  const stored = { ...held, title: 'Changed elsewhere', rev: held.rev + 1 };
  const write = { kind: 'finding' as const, id: held.id, data: stored, expectedRev: held.rev };
  expect(await app.repo.transaction({ writes: [write] })).toMatchObject({ ok: true });
  const base = { title: held.title, workstream: held.workstream, body: held.body };
  const result = await app.store.dispatch(EditFinding, { ...input, findingId: held.id, base });
  expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
});
