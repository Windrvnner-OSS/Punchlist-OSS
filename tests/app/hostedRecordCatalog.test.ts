// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateDeal, DEAL_NAME_MAX, EditDeal, FOLDER_LABEL_MAX } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import { CreateFinding, TITLE_MAX } from '../../src/app/commands/findings';
import { TEXT_MAX } from '../../src/domain/importExport';
import { fail, resultValue } from '../../src/domain/result';
import { bringIn } from '../../src/app/checklistImport';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { deal } from './conversationsKit';
import { usingHostedCatalog, preview } from './recordCatalogFixture';

test.each([
  { name: 'CreateDeal', input: { name: 'Forge', folders: [], indexHere: true } },
  { name: 'EditDeal', input: { dealId: 'Forge', offBySwap: [] } },
])('refuses an unregistered or forged hosted request: $name', async (request) => {
  await usingHostedCatalog(async ({ store }, session) => {
    await store.boot();
    const before = store.get();
    const result = await session.dispatch(request);
    expect(result).toMatchObject({ ok: false, error: { kind: expect.stringMatching(/invalid|notFound/) } });
    expect(store.get()).toBe(before);
  });
});

test('creates a header-only deal through the hosted session', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    await store.boot();
    const result = await session.dispatch({ name: 'CreateDeal', input: { name: 'Header' } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
    expect(Object.values(store.get().deals)).toEqual([
      expect.objectContaining({ name: 'Project Header', folders: [] }),
    ]);
  });
});

test('regroups a checklist item through the hosted session', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const text = 'Confirm delivery of the security documents';
    const items = [{ text, from: [{ layer: 'broad' }] }];
    resultValue(await session.dispatch({ name: 'AddDealItems', input: { dealId, items } }));
    const [id] = Object.keys(store.get().items);
    const groups = [{ id, section: 'Security', subsection: 'Perfection' }];
    const result = await session.dispatch({ name: 'RegroupDealItems', input: { dealId, groups } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
    expect(store.get().items[id]).toMatchObject({ dealId, text, ...groups[0] });
  });
});

test('membership removal waits for a hosted receipt and cancellation preserves membership', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const before = store.get().members;
    const shown = await preview(session, { name: 'SetDealMember', input: { dealId, on: false } });
    expect(shown.stage).toBe('approve');
    expect(await session.confirm(shown.receipt, { kind: 'cancel' })).toMatchObject({
      ok: true, value: { kind: 'canceled' },
    });
    expect(store.get().members).toBe(before);
  });
});

test('adding a blank Q&A row commits through the hosted session', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const result = await session.dispatch({ name: 'CreateQuestion', input: { dealId, text: '', workstream: 'Legal' } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(Object.values(store.get().questions)).toEqual([
      expect.objectContaining({ dealId, text: '', workstream: 'Legal' }),
    ]);
  });
});

test('checklist toggles prove ownership before changing a record', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const otherId = await deal(store, 'Other');
    await store.dispatch(AddDealItems, {
      dealId: otherId, items: [{ text: 'Read the signed agreement', from: [{ layer: 'broad', value: '' }] }],
    });
    const item = Object.values(store.get().items)[0];
    const requests = [
      { name: 'SetItemsOff', input: { dealId, off: [item.id] } },
      { name: 'EditDeal', input: { dealId, itemsOff: [item.id] } },
    ];
    for (const request of requests) {
      expect(await session.dispatch(request)).toMatchObject({
        ok: false, error: { kind: 'notFound', recordId: item.id },
      });
    }
    expect(store.get().items[item.id]).toEqual(item);
    const own = await session.dispatch({ name: 'SetItemsOff', input: { dealId: otherId, off: [item.id] } });
    expect(own).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().items[item.id]?.off).toBe(true);
  });
});

test('a field save refuses a stale base and accepts an empty original value', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: '' });
    const questionId = Object.keys(store.get().questions)[0];
    const request = { name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'New text' } };
    const stale = await session.dispatch({ ...request, base: 0 });
    expect(stale).toMatchObject({ ok: false, error: { kind: 'conflict', recordId: questionId } });
    expect(store.get().questions[questionId]?.text).toBe('');
    expect(await session.dispatch({ ...request, base: 1 })).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().questions[questionId]?.text).toBe('New text');
  });
});

test('deleting a question uses the existing guarded write', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Keep the original question' });
    const questionId = Object.keys(store.get().questions)[0];
    const shown = await preview(session, { name: 'DeleteQuestion', input: { dealId, questionId } });
    expect(shown.stage).toBe('approve');
    expect(store.get().questions[questionId]?.text).toBe('Keep the original question');
    const result = await session.confirm(shown.receipt, { kind: 'approve' });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().questions[questionId]).toBeUndefined();
  });
});

test('concurrent saves of separate deal header fields each settle in the record queue', async () => {
  await usingHostedCatalog(async ({ store }) => {
    const dealId = await deal(store);
    const bids = [{ counterparty: 'Buyer' }, { product: 'Loan' }, { sector: 'Storage' }, { technology: 'Battery' }];
    const requests = bids.map((fields) => store.dispatch(EditDeal, { dealId, ...fields }, { over: '' }));
    expect(await Promise.all(requests)).toMatchObject(bids.map(() => ({ ok: true })));
    expect(store.get().deals[dealId]).toMatchObject(Object.assign({}, ...bids));
  });
});

test('hosted writers reject one character over each stored field limit before journaling', async () => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    await store.boot();
    const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
    await store.dispatch(CreateDeal, { name: 'Stored limits', folders: [folder] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Original' });
    const questionId = Object.keys(store.get().questions)[0];
    const requests = [
      { name: 'CreateDeal', input: { name: 'D'.repeat(DEAL_NAME_MAX + 1) } },
      {
        name: 'EditDeal',
        input: { dealId, folder: { path: folder.path, label: 'L'.repeat(FOLDER_LABEL_MAX + 1) } },
      },
      {
        name: 'CreateFinding', input: { dealId, title: 'F'.repeat(TITLE_MAX + 1), workstream: 'Legal', body: [] },
      },
      { name: 'SetResponse', input: { dealId, questionId, response: 'R'.repeat(TEXT_MAX + 1) } },
    ];
    const journal = await repo.list('op');
    for (const request of requests) {
      expect(await session.dispatch(request)).toMatchObject({ ok: false });
      expect(await repo.list('op')).toEqual(journal);
    }
    expect(store.get().questions[questionId]?.response).toBe('');
    expect(store.get().deals[dealId]?.folders[0]?.label).toBe(folder.label);
  });
});

test('hosted finding edits preserve or shrink an existing title above the current limit', async () => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' });
    const finding = Object.values(store.get().findings)[0];
    const older = { ...finding, title: 'F'.repeat(TITLE_MAX + 2) };
    expect(await repo.transaction({
      writes: [{ kind: 'finding', id: older.id, data: older, expectedRev: finding.rev }],
    })).toMatchObject({ ok: true });
    await store.retryDeal(dealId);
    const edit = async (title: string, body: string[]) => {
      const { title: previous, workstream, body: oldBody } = store.get().findings[finding.id];
      return session.dispatch({
        name: 'EditFinding',
        input: {
          dealId, findingId: finding.id, title, workstream, body,
          base: { title: previous, workstream, body: oldBody },
        },
      });
    };
    expect(await edit(older.title, ['Changed detail'])).toMatchObject({ ok: true });
    const shorter = older.title.slice(1);
    expect(await edit(shorter, ['Changed detail'])).toMatchObject({ ok: true });
    expect(await edit(older.title, ['Changed detail'])).toMatchObject({ ok: false });
    expect(store.get().findings[finding.id]).toMatchObject({ title: shorter, body: ['Changed detail'] });
  });
});

test('a wrong typed deal name leaves the hosted receipt at the first stage', async () => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    const journal = await repo.list('op');
    const shown = await preview(session, { name: 'DeleteDeal', input: { dealId } });
    expect(shown.stage).toBe('typeDealName');
    expect(await session.confirm(shown.receipt, { kind: 'typeName', name: 'Wrong name' })).toMatchObject({
      ok: false, error: { kind: 'rejected', message: 'Type the deal name exactly to delete it' },
    });
    const final = resultValue(await session.confirm(shown.receipt, { kind: 'typeName', name: 'Project Datum' }));
    expect(final).toMatchObject({ kind: 'confirmation', stage: 'deleteFinal' });
    expect(store.get().deals[dealId]).toBeDefined();
    expect(await repo.list('op')).toEqual(journal);
  });
});

const questionTargets = [
  { name: 'SetQuestionStatus', fields: { status: 'closed' } },
  { name: 'RenumberQuestion', fields: {} },
  { name: 'EditQuestionField', fields: { field: 'text', value: 'Other' } },
  { name: 'DeleteQuestion', fields: {} },
];
const findingTargets = [
  { name: 'SetFindingStatus', fields: { status: 'closed' } },
  { name: 'Reassess', fields: {} },
  { name: 'DeleteFinding', fields: {} },
];

test.each([
  ...questionTargets.map((request) => ({ ...request, kind: 'question' })),
  ...findingTargets.map((request) => ({ ...request, kind: 'finding' })),
])('$name refuses a foreign $kind without changing it', async ({ kind, name, fields, ...envelope }) => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateQuestion, { dealId: other, text: 'Original' }));
    resultValue(await store.dispatch(CreateFinding, { dealId: other, title: 'Original', workstream: 'Legal' }));
    const [questionId] = Object.keys(store.get().questions);
    const [findingId] = Object.keys(store.get().findings);
    const [id, target] = kind === 'finding' ? [findingId, { findingId }] : [questionId, { questionId }];
    const snapshot = store.get();
    const journal = await repo.list('op');
    expect(await session.dispatch({ name, input: { dealId, ...target, ...fields }, ...envelope })).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: id },
    });
    expect(store.get().findings).toEqual(snapshot.findings);
    expect(store.get().questions).toEqual(snapshot.questions);
    expect(await repo.list('op')).toEqual(journal);
  });
});

test('a hosted Ask derives a finding link and refuses the same origin on another deal', async () => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    const input = { dealId, text: 'What changed?', askOrigin: { kind: 'finding', findingId, itemId: null } };
    const journal = await repo.list('op');
    expect(await session.dispatch({ name: 'CreateQuestion', input: { ...input, dealId: other } })).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: findingId },
    });
    expect(await repo.list('op')).toEqual(journal);
    expect(resultValue(await session.dispatch({ name: 'CreateQuestion', input })).kind).toBe('command');
    expect(Object.values(store.get().questions)).toMatchObject([{ dealId, linkedFinding: findingId }]);
  });
});

test('response save refuses a foreign linked finding', async () => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Original' }));
    resultValue(await store.dispatch(CreateFinding, { dealId: other, title: 'Original', workstream: 'Legal' }));
    const [question] = Object.values(store.get().questions);
    const [finding] = Object.values(store.get().findings);
    const data = { ...question, linkedFinding: finding.id };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: question.id, data, expectedRev: question.rev }],
    }));
    await store.retryDeal(dealId);
    const journal = await repo.list('op');
    const input = { dealId, questionId: question.id, response: 'Changed' };
    expect(await session.dispatch({ name: 'SetResponse', input })).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: finding.id },
    });
    expect(await repo.list('op')).toEqual(journal);
    expect(store.get().questions[question.id].response).toBe('');
    expect(store.get().findings[finding.id]).toEqual(finding);
  });
});

test.each(['cancel', 'approve'] as const)('a %s answer leaves a canceled or stale swap unapplied', async (kind) => {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    resultValue(await bringIn(store, {
      layer: 'technology', name: 'Solar', items: [{ text: 'Module warranties' }], file: 'list.xlsx', fileDate: '',
    }));
    resultValue(await store.dispatch(EditDeal, { dealId, technology: 'Solar', swap: true }));
    const input = { dealId, technology: 'Wind', swap: true };
    const shown = await preview(session, { name: 'EditDeal', input });
    expect(shown).toMatchObject({ impact: { off: 1, on: 0 } });
    if (kind === 'approve') resultValue(await store.dispatch(EditDeal, { dealId, counterparty: 'Peer edit' }));
    const before = store.get();
    const journal = await repo.list('op');
    const result = await session.confirm(shown.receipt, { kind });
    if (kind === 'cancel') {
      expect(result).toMatchObject({ ok: true, value: { kind: 'canceled' } });
      expect(await session.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
    } else {
      expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    }
    expect(store.get().deals[dealId]).toEqual(before.deals[dealId]);
    expect(store.get().items).toEqual(before.items);
    expect(await repo.list('op')).toEqual(journal);
  });
});

test.each(['journal', 'records', 'changed records'] as const)(
  'an approved question deletion handles a refused write to %s',
  async (phase) => verifyQuestionDeleteRetry(phase),
);

async function verifyQuestionDeleteRetry(phase: 'journal' | 'records' | 'changed records') {
  await usingHostedCatalog(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the deadline' }));
    const questionId = Object.keys(store.get().questions)[0];
    const shown = await preview(session, { name: 'DeleteQuestion', input: { dealId, questionId } });
    const transaction = repo.transaction.bind(repo);
    const write = vi.spyOn(repo, 'transaction');
    if (phase !== 'journal') write.mockImplementationOnce(transaction);
    write.mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'The shared folder cannot be written to' }));
    try {
      expect(await session.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
    } finally {
      write.mockRestore();
    }
    expect(store.get().questions[questionId]).toBeDefined();
    if (phase !== 'journal') {
      const opId = Object.values(store.get().ops).find(({ command }) => command === 'DeleteQuestion')?.id;
      expect(await session.dispatch({ name: 'Retry', input: { opId } })).toMatchObject({
        ok: false, error: { message: 'This action needs a new confirmation' },
      });
    }
    if (phase === 'changed records') {
      resultValue(await session.dispatch({
        name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'A revised question' },
      }));
    }
    expect(await session.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
    const reviewed = await preview(session, { name: 'DeleteQuestion', input: { dealId, questionId } });
    expect(reviewed.affected[0].label).toContain(
      phase === 'changed records' ? 'A revised question' : 'Confirm the deadline',
    );
    expect(await session.confirm(reviewed.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
    expect(store.get().questions[questionId]).toBeUndefined();
  });
}

test('a changed issues list asks for review again when the hosted approval is stale', async () => {
  await usingHostedCatalog(async ({ store }, session) => {
    const dealId = await deal(store);
    const doc = 'approval-list';
    resultValue(await store.dispatch(ImportIssuesList, {
      dealId, doc, list: 'Issues.pdf',
      points: [{ n: '1', title: 'Deadline', text: 'Check the deadline', workstream: 'Legal' }],
    }));
    const finding = Object.values(store.get().findings)[0];
    const shown = await preview(session, { name: 'RemoveIssuesList', input: { dealId, doc } });
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Confirm the deadline' }));
    expect(await session.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'conflict' },
    });
    expect(store.get().findings[finding.id]).toEqual(finding);
  });
});
