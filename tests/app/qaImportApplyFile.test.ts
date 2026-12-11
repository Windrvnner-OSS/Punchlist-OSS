import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// An outside caller applies a Q&A log by staging the file, as it previews it: the host reads the rows itself.
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { hostedIntakeRequired } from '../../src/app/intakeFile';
import { dealQuestions } from '../../src/app/state';
import { ok } from '../../src/domain/result';
import { emptyDeal, largeDeal, make, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

type Peer = ReturnType<typeof createCatalogSession>;

const csvOf = (lines: string[]) =>
  new TextEncoder().encode(['No.,Question,Submitted by,Response', ...lines].join('\n'));
const staged = (bytes: Uint8Array) => ({
  name: 'Counsel questions.csv',
  arrayBuffer: async () => bytes.slice().buffer,
});

function previewId(peer: Peer, dealId: string, bytes: Uint8Array) {
  return peer.dispatch({ name: 'PreviewQaImport', input: { dealId }, fileGrant: 'staged' }, () => ok(staged(bytes)));
}

function applyStaged(peer: Peer, input: Record<string, unknown>, bytes: Uint8Array) {
  return peer.dispatch({ name: 'ApplyQaImport', input, fileGrant: 'staged' }, () => ok(staged(bytes)));
}

it('an apply with a file grant and no rows needs the file; one with rows needs none', () => {
  const grant = { fileGrant: 'staged' };
  expect(hostedIntakeRequired({ name: 'ApplyQaImport', input: { dealId: 'd' }, ...grant })).toBe(true);
  expect(hostedIntakeRequired({ name: 'ApplyQaImport', input: { dealId: 'd', rows: [] }, ...grant })).toBe(false);
});

it('applies a staged Q&A log without the caller re-sending its rows, and refuses it unstaged', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const questions = dealQuestions(made.store.get(), dealId);
  const bytes = csvOf(questions.map(({ n, text }) => `${n},"${text}",Counsel,Sent.`));
  const peer = createCatalogSession(made.store);
  const unstaged = await peer.dispatch({ name: 'ApplyQaImport', input: { dealId } });
  expect(unstaged).toMatchObject({ ok: false, error: { message: expect.stringContaining('stage the file first') } });
  const pending = await applyStaged(peer, { dealId }, bytes);
  if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error(JSON.stringify(pending));
  const applied = await peer.confirm(pending.value.receipt, { kind: 'approve' });
  expect(applied).toMatchObject({ ok: true, value: { kind: 'action', data: {
    updated: QUESTIONS, undo: { command: 'undo imports', count: QUESTIONS },
  } } });
  const sent = dealQuestions(made.store.get(), dealId).filter(({ response }) => response === 'Sent.');
  expect(sent).toHaveLength(QUESTIONS);
  peer.dispose();
});

it('refuses a staged apply whose file differs from the preview it names', async () => {
  const app = make();
  const dealId = await emptyDeal(app);
  const peer = createCatalogSession(app.store);
  const first = await previewId(peer, dealId, csvOf(['1,"Confirm the signed copy.",Counsel,']));
  if (!first.ok || first.value.kind !== 'action') throw new Error(JSON.stringify(first));
  const { previewId: identity } = first.value.data as { previewId: string };
  const other = csvOf(['1,"Confirm the marked copy.",Counsel,']);
  expect(await applyStaged(peer, { dealId, previewId: identity }, other)).toMatchObject({
    ok: false, error: { message: 'The import source or choices changed. Preview it again' },
  });
  expect(dealQuestions(app.store.get(), dealId)).toEqual([]);
  peer.dispose();
});

it('adopting a log takes the staged file, as an import does, so it works from the command line', async () => {
  const grant = { fileGrant: 'staged' };
  const input = { dealId: 'd', path: 'C:\\Deal\\log.csv' };
  expect(hostedIntakeRequired({ name: 'KeepImportedLog', input, ...grant })).toBe(true);
  const made = make();
  const dealId = await emptyDeal(made);
  const peer = createCatalogSession(made.store);
  const bytes = csvOf(['1,"Confirm the signed copy.",Counsel,']);
  const request = { name: 'KeepImportedLog', input: { dealId, path: 'C:\\Deal\\Counsel questions.csv' }, ...grant };
  const adopted = await peer.dispatch(request, () => ok(staged(bytes)));
  // the typed path is kept and the file is read from the grant; this store has no log folder to keep it in
  expect(adopted).toMatchObject({ ok: false, error: { message: 'This file cannot be kept as the deal’s Q&A log' } });
  peer.dispose();
});
