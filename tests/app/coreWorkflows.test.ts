import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareUnresolved, retryUnresolved, submitUnresolved } from '../../src/app/addUnresolved';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { readIssuesList, reviewIssuesList } from '../../src/app/issuesList';
import { dealFindings, dealQuestions } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { listId, norm } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { val } from '../backend/reviewKit';
import { ITEMS } from '../fixtures/pastedList';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { actionData } from './hostedChecklistFixture';
import { recoveryApp, recoveryDeal, type RecoveryApp } from './recoveryKit';

vi.setConfig(processDeadlines('testTimeout'));

const applications: RecoveryApp[] = [];

function application(saved?: RecoveryApp['saved']) {
  const app = recoveryApp(saved);
  applications.push(app);
  return app;
}

async function closeApplication(app: RecoveryApp) {
  app.store.closing();
  await app.repo.close();
  applications.splice(applications.indexOf(app), 1);
}


afterEach(async () => {
  for (const app of [...applications]) await closeApplication(app);
});

async function importLenderIssues(store: Store, dealId: string) {
  const points = ITEMS.map(({ t }, index) => ({
    n: String(index + 1), title: t, text: `Please address the following lender diligence point: ${t}.`,
    workstream: 'Legal',
  }));
  const subject = 'Subject: Southridge loan documentation issues';
  const body = points.map(({ n, text }) => `${n}. ${text}`).join('\r\n');
  const file = new File([`${subject}\r\n\r\n${body}`], 'Lender issues list.eml');
  const doc = { docId: 'doc_southridge1', doc: file.name };
  const attach = vi.fn(async () => ok(doc));
  const read = vi.fn(async () => ok({ points }));
  store.services.docs.attach = attach;
  store.services.ai.issuesList = read;
  const list = val((await readIssuesList(store, dealId, file))!);
  expect(attach).toHaveBeenCalledExactlyOnceWith(dealId, {
    name: file.name, bytes: new Uint8Array(await file.arrayBuffer()),
  });
  expect(read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dealId, doc }));
  const review = reviewIssuesList(store.get(), dealId, list, new Set());
  expect(review.fresh).toHaveLength(points.length);
  val(await store.dispatch(ImportIssuesList, { dealId, doc: doc.docId, list: doc.doc, points: review.input }));
  const findings = dealFindings(store.get(), dealId);
  expect(findings).toHaveLength(points.length);
  expect(findings[0].onLists).toContainEqual(expect.objectContaining({ doc: doc.docId }));
  return findings;
}

it('imports lender issues, and adds the resulting questions', async () => {
  const app = application();
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const findings = await importLenderIssues(store, dealId);
  expect(findings.length).toBeGreaterThan(100);
  const phraseQuestion = (title: string) => `What has been done to address the following issue: ${title}?`;
  const phrase = vi.fn<NonNullable<AiService['phrase']>>(async ({ items }) =>
    ok(items.map(({ what }) => phraseQuestion(what))));
  phrase.mockImplementationOnce(async ({ items }) =>
    ok(items.map(({ what }, index) => index === 0 ? null : phraseQuestion(what))));
  store.services.ai.phrase = phrase;
  store.services.ai.checklist = async () => ok([]);
  const preview = val((await prepareUnresolved(store, dealId))!);
  expect(preview.points).toHaveLength(findings.length - 1);
  expect(preview.out).toHaveLength(1);
  const retry = await retryUnresolved(store, dealId, preview.out);
  expect(phrase.mock.calls[1][0].items).toEqual(phrase.mock.calls[0][0].items.slice(0, 1));
  const ready = val(retry)(preview);
  expect(ready?.out).toEqual([]);
  const applied = await submitUnresolved(store, dealId, ready!);
  const questions = dealQuestions(store.get(), dealId);
  expect(questions).toHaveLength(findings.length);
  expect(new Set(questions.map(({ linkedFinding }) => linkedFinding))).toEqual(new Set(findings.map(({ id }) => id)));
  expect(applied).toEqual({
    kind: 'added',
    opId: expect.any(String),
    results: questions.map(({ id, n, workstream, linkedFinding }) => ({
      result: 'created',
      point: `f:${linkedFinding}`,
      questionId: id,
      number: n,
      workstream,
      linkedFinding,
    })),
  });
  expect(questions.find(({ linkedFinding }) => linkedFinding === findings[0].id)?.text)
    .toBe(phraseQuestion(findings[0].title));
});

it('reads, reviews, and installs the master checklist with selected model suggestions', async () => {
  const { store } = application();
  await store.boot();
  const alternate = 'Verify that the project company took the Contoso Solar interconnection agreement in FY2024.';
  const questions = [...portfolioQuestions(), alternate];
  store.services.ai.readList = async ({ lines }) => ok({
    lines: lines.map((_, index) => ({ n: index + 1, k: index === 0 ? 'section' : 'item' })),
  });
  const clearer = 'Provide the executed FY2024 Contoso Solar EPC contract and each amendment and change order';
  const duplicate = { a: 1, b: questions.length - 1, inAgainst: false, why: 'Both ask about the same assignment' };
  const reword = vi.fn(async () => ok([{ at: 0, text: clearer }]));
  const sameMeaning = vi.fn(async () => ok({ pairs: [duplicate] }));
  store.services.ai.reword = reword;
  store.services.ai.sameMeaning = sameMeaning;
  const peer = createCatalogSession(store);
  try {
    const text = ['Portfolio due diligence', ...questions].join('\n');
    const preview = await peer.dispatch({ name: PreviewChecklistImport.name, input: { layer: 'broad', text } });
    const data = actionData<{ preview: string; duplicates: { items: unknown[] } }>(preview);
    expect(reword).toHaveBeenCalledExactlyOnceWith({ items: questions.map(norm) });
    expect(sameMeaning).toHaveBeenCalledExactlyOnceWith({ items: questions.map(norm), against: [] });
    expect(data.duplicates.items).toContainEqual(duplicate);
    const applied = await peer.dispatch({
      name: 'ApplyChecklistImport',
      input: { previewHandle: data.preview, remove: [duplicate.b], useReword: [0] },
    });
    expectOk(applied);
    const selected = store.get().firmList[listId('broad', '')].items;
    expect(selected).toHaveLength(questions.length - 1);
    expect(selected[0]).toMatchObject({ text: clearer, was: norm(questions[0]), section: 'Portfolio due diligence' });
    expect(selected.some(({ text }) => text === norm(alternate))).toBe(false);
  } finally {
    peer.dispose();
  }
});
