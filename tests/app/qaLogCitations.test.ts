import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Store } from '../../src/app/store';
import { AcceptDraft, RequestDraft } from '../../src/app/commands/drafts';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetQuestionStatus } from '../../src/app/commands/questions';
import { startLog, updateQaLog } from '../../src/app/qaLog';
import { dealQuestions } from '../../src/app/state';
import { exportQuestions, previewImport } from '../../src/app/transfer';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { ok, resultValue } from '../../src/domain/result';
import { readCsv } from '../../src/domain/sheets';
import { files, makeLogStore } from './qaLogFixture';

it.each(['import', 'linked log'] as const)('takes a literal marker typed into an AI cell via %s', async (path) => {
  const { f, reads, saves } = files();
  const { store, dealId } = await makeLogStore(f);
  const [question] = dealQuestions(store.get(), dealId);
  const questionId = question.id;
  const target = { dealId, questionId };
  const sources = [1, 2, 3].map((page) => ({ doc: 'Report.pdf', docId: 'report', loc: `p. ${page}` }));
  const plain = 'See [2], [2019], and $[250].';
  store.services.ai.draft = async () => ok({ status: 'found', text: `${plain} [^2]`, sources });
  resultValue(await store.dispatch(RequestDraft, target));
  await expect.poll(() => store.get().questions[questionId].draft?.status).toBe('found');
  resultValue(await store.dispatch(AcceptDraft, target));
  const before = store.get().questions[questionId];
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
  const [at] = reads;
  const written = resultValue(await f.read(at, { sheet: 'Log', headerRow: 1 }));
  expect(written.rows[0][2]).toBe(plain);
  const { rows } = prepareImport(written.rows, suggestMapping(written.columns), written.lines);
  resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  expect(store.get().questions[questionId].response).toBe(before.response);
  expect(store.get().questions[questionId].provenance).toEqual(before.provenance);

  const response = `${plain} [^2]`;
  if (path === 'import') {
    const edited = [{ ...rows[0], response }];
    expect(resultValue(previewImport(store, dealId, edited)).changes).toContainEqual({
      n: question.n, field: 'Response', from: plain, to: response,
    });
    resultValue(await store.dispatch(ImportQuestions, { dealId, rows: edited }));
    expect(store.get().questions[questionId]).toMatchObject({ response, provenance: { origin: 'human', sources: [] } });
    return;
  }
  resultValue(await f.save({
    ...at, sheet: 'Log', stamp: written.stamp,
    steps: [{ kind: 'cell', row: 1, col: 2, value: response }],
  }));
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
  expect(store.get().questions[questionId]).toMatchObject({ response, provenance: { origin: 'human', sources: [] } });
  const count = saves.length;
  await updateQaLog(store, dealId);
  expect(saves).toHaveLength(count);
});

const quoted = 'Earlier answer: see clauses [4] and [2019].';
const evidence = [1, 2, 3].map((page) => ({ doc: 'Report.pdf', docId: 'report', loc: `p. ${page}` }));

async function acceptAnswers(store: Store, dealId: string) {
  for (const [index, question] of dealQuestions(store.get(), dealId).entries()) {
    const target = { dealId, questionId: question.id };
    const reply = index === 0
      ? { quotation: quoted, text: 'Terms [^1]agreed. [^2]', sources: evidence }
      : { quotation: quoted, text: '', sources: [] };
    store.services.ai.draft = async () => ok({ status: 'found', ...reply });
    if (question.status !== 'open') {
      resultValue(await store.dispatch(SetQuestionStatus, { ...target, status: 'open' }));
    }
    await store.settled(resultValue(await store.dispatch(RequestDraft, target)).opId);
    resultValue(await store.dispatch(AcceptDraft, { ...target, replace: true }));
  }
}

it.each(['export', 'create'] as const)('%s writes plain answers including a source-free quote', async (writer) => {
  const { f, made } = files();
  const { store, dealId } = await makeLogStore(f, null);
  await acceptAnswers(store, dealId);
  const before = dealQuestions(store.get(), dealId);
  expect(before[0].provenance?.sources).toEqual(evidence);
  expect(before[1].provenance).toMatchObject({ origin: 'ai', sources: [] });
  let bytes: Uint8Array | undefined;
  if (writer === 'create') {
    resultValue(await startLog(store, dealId, 'X:\\Typed'));
    bytes = made[0].bytes;
  } else {
    store.services.fs.writePath = async (path, contents) => {
      bytes = contents;
      return ok({ path });
    };
    resultValue(await exportQuestions(store, dealId, { to: '/log.csv' }));
  }
  const table = resultValue(readCsv(bytes!));
  const { rows } = prepareImport(table.rows, suggestMapping(table.columns), table.lines);
  expect(rows.map(({ response }) => response)).toEqual([quoted + '\n\nTerms agreed.', quoted]);
  resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  expect(dealQuestions(store.get(), dealId).map(({ response }) => response)).toEqual(before.map((q) => q.response));
});

it.each(['import', 'linked log'] as const)('preserves all evidence on a spacing edit via %s', async (writer) => {
  const { f, reads } = files();
  const { store, dealId } = await makeLogStore(f);
  await acceptAnswers(store, dealId);
  const [before] = dealQuestions(store.get(), dealId);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
  const [at] = reads;
  const written = resultValue(await f.read(at, { sheet: 'Log', headerRow: 1 }));
  const original = quoted + '\n\nTerms agreed.';
  expect(written.rows[0][2]).toBe(original);
  const response = original.replace('Terms agreed.', 'Terms  agreed.');
  if (writer === 'import') {
    const { rows } = prepareImport(written.rows, suggestMapping(written.columns), written.lines);
    rows[0].response = response;
    expect(resultValue(previewImport(store, dealId, rows)).changes).toContainEqual({
      n: before.n, field: 'Response', from: original, to: response, spacing: true,
    });
    expect(store.get().questions[before.id]).toEqual(before);
    resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  } else {
    resultValue(await f.save({
      ...at, sheet: 'Log', stamp: written.stamp, steps: [{ kind: 'cell', row: 1, col: 2, value: response }],
    }));
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
  }
  expect(store.get().questions[before.id]).toMatchObject({
    response: [quoted + '\n\nTerms', { cite: 1 }, '  agreed.', { cite: 2 }],
    provenance: before.provenance,
  });
});

function expectDelegation(source: string, rule: string) {
  expect(source.match(/\b(?:typedResponseEdit|setWorkbookResponse)\(/g)).toEqual([`${rule}(`]);
  expect(source).not.toMatch(/\b(?:sameWords|carryCites)\(|origin:\s*['"]human['"]/);
}

it.each([
  ['commands/questions.ts', 'typedResponseEdit'],
  ['commands/importQuestions.ts', 'setWorkbookResponse'],
  ['commands/qaLogs.ts', 'setWorkbookResponse'],
  ['confirmationPolicy.ts', 'typedResponseEdit'],
])('%s delegates typed response provenance to the shared rule', (path, rule) => {
  const source = readFileSync(new URL(`../../src/app/${path}`, import.meta.url), 'utf8');
  expectDelegation(source, rule);
});

it('the workbook transition delegates provenance to the typed response rule', () => {
  const source = readFileSync(new URL('../../src/domain/transitions.ts', import.meta.url), 'utf8');
  const body = source.split('export function setWorkbookResponse(')[1].split('\n}')[0];
  expectDelegation(body, 'typedResponseEdit');
});
