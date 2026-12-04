// @vitest-environment node
import { expect, test, vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { windowCatalog } from '../../src/app/windowCatalog';
import type { Repository } from '../../src/ports';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateDeal, DEAL_NAME_MAX, EditDeal, FOLDER_LABEL_MAX } from '../../src/app/commands/deals';
import { CreateQuestion, DeleteQuestion } from '../../src/app/commands/questions';
import { CreateFinding, DeleteFinding, TITLE_MAX } from '../../src/app/commands/findings';
import { TEXT_MAX } from '../../src/domain/importExport';
import { Question, Tombstone } from '../../src/domain/model';
import { fail, resultValue } from '../../src/domain/result';
import { bringIn } from '../../src/app/checklistImport';
import { entryId as versionEntryId } from '../../src/app/commands/keptVersions';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { beforeCommit, seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, processTimeout } from '../desktop/hostLifecycleHarness';
import { deal, make } from './conversationsKit';

test.each([
  { name: 'CreateDeal', input: { name: 'Forge', folders: [], indexHere: true } },
  { name: 'CreateDeal', input: { name: 'Forge' }, submissionId: 'forged' },
  { name: 'LookForNewDocuments', input: { dealId: 'Forge' } },
])('refuses an unregistered or forged window request: $name', async (request) => {
  await usingWindow(async ({ store }, session) => {
    await store.boot();
    const before = store.get();
    const result = await session.dispatch(request);
    expect(result).toMatchObject({ ok: false, error: { kind: expect.stringMatching(/invalid|notFound/) } });
    expect(store.get()).toBe(before);
  });
});

test('creates a header-only deal through the window session', async () => {
  await usingWindow(async ({ store }, session) => {
    await store.boot();
    const result = await session.dispatch({ name: 'CreateDeal', input: { name: 'Header' } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
    expect(Object.values(store.get().deals)).toEqual([
      expect.objectContaining({ name: 'Project Header', folders: [] }),
    ]);
    expect(store.get().ui.toasts.at(-1)?.text).toBe('Project Header created');
  });
});

test('membership removal waits for a window receipt and cancellation preserves membership', async () => {
  await usingWindow(async ({ store }, session) => {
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

test('adding a blank Q&A row commits through the window session', async () => {
  await usingWindow(async ({ store }, session) => {
    const dealId = await deal(store);
    const result = await session.dispatch({ name: 'CreateQuestion', input: { dealId, text: '', workstream: 'Legal' } });
    expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(Object.values(store.get().questions)).toEqual([
      expect.objectContaining({ dealId, text: '', workstream: 'Legal' }),
    ]);
  });
});

test('checklist toggles prove ownership before changing a record', async () => {
  await usingWindow(async ({ store }, session) => {
    const dealId = await deal(store);
    const otherId = await deal(store, 'Other');
    await store.dispatch(AddDealItems, {
      dealId: otherId, items: [{ text: 'Read the signed agreement', from: [{ layer: 'broad', value: '' }] }],
    });
    const item = Object.values(store.get().items)[0];
    const foreign = await session.dispatch({ name: 'SetItemsOff', input: { dealId, off: [item.id] } });
    expect(foreign).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(store.get().items[item.id]).toEqual(item);
    const own = await session.dispatch({ name: 'SetItemsOff', input: { dealId: otherId, off: [item.id] } });
    expect(own).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().items[item.id]?.off).toBe(true);
  });
});

test('a field save requires the original base and accepts an empty original value', async () => {
  await usingWindow(async ({ store }, session) => {
    const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: '' });
    const questionId = Object.keys(store.get().questions)[0];
    const request = { name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'New text' } };
    expect(await session.dispatch(request)).toMatchObject({ ok: false });
    expect(store.get().questions[questionId]?.text).toBe('');
    expect(await session.dispatch({ ...request, base: '' })).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().questions[questionId]?.text).toBe('New text');
  });
});

test('a deal field save validates its displayed base', async () => {
  await usingWindow(async ({ store }, session) => {
    const dealId = await deal(store);
    const request = { name: 'EditDeal', input: { dealId, counterparty: 'New counterparty' } };
    expect(await session.dispatch({ ...request, base: '' })).toMatchObject({ ok: true, value: { kind: 'command' } });
    expect(store.get().deals[dealId]?.counterparty).toBe('New counterparty');
    await store.dispatch(EditDeal, { dealId, counterparty: 'Another edit' });
    const stale = await session.dispatch({ ...request, input: { dealId, counterparty: 'Stale edit' }, base: '' });
    expect(stale).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(store.get().deals[dealId]?.counterparty).toBe('Another edit');
  });
});

test('deleting a question uses the existing guarded write', async () => {
  await usingWindow(async ({ store }, session) => {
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

test('concurrent saves of separate deal header fields each settle', async () => {
  await usingWindow(async ({ store }, session) => {
    const dealId = await deal(store);
    const bids = [{ counterparty: 'Buyer' }, { product: 'Loan' }, { sector: 'Storage' }, { technology: 'Battery' }];
    const requests = bids.map((fields) => session.dispatch({
      name: 'EditDeal', input: { dealId, ...fields }, base: '',
    }));
    expect(await Promise.all(requests)).toMatchObject(bids.map(() => ({ ok: true, value: { kind: 'command' } })));
    expect(store.get().deals[dealId]).toMatchObject(Object.assign({}, ...bids));
  });
});

test('window writers reject one character over each stored field limit before journaling', async () => {
  await usingWindow(async ({ store, repo }, session) => {
    await store.boot();
    const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
    await store.dispatch(CreateDeal, { name: 'Stored limits', folders: [folder] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Original' });
    const questionId = Object.keys(store.get().questions)[0];
    const requests = [
      { name: 'CreateDeal', input: { name: 'D'.repeat(DEAL_NAME_MAX + 1) } },
      {
        name: 'EditDeal', base: folder.label,
        input: { dealId, folder: { path: folder.path, label: 'L'.repeat(FOLDER_LABEL_MAX + 1) } },
      },
      {
        name: 'CreateFinding', input: { dealId, title: 'F'.repeat(TITLE_MAX + 1), workstream: 'Legal', body: [] },
      },
      { name: 'SetResponse', input: { dealId, questionId, response: 'R'.repeat(TEXT_MAX + 1) }, base: '' },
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

test('window finding edits preserve or shrink an existing title above the current limit', async () => {
  await usingWindow(async ({ store, repo }, session) => {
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

type Session = ReturnType<typeof createCatalogSession>;
type Request = Parameters<Session['dispatch']>[0];

async function preview(session: Session, request: Request) {
  const result = resultValue(await session.dispatch(request));
  if (result.kind !== 'confirmation') throw new Error(`Expected ${request.name} confirmation`);
  return result;
}

async function usingWindow(run: (world: ReturnType<typeof make>, session: Session) => Promise<void>) {
  const world = make();
  const session = createCatalogSession(world.store, { kind: 'desktop', window: true });
  try {
    await run(world, session);
  } finally {
    session.dispose();
    await world.store.quiesce();
  }
}

test('RemoveFolder leaves the original folder in Removed after approval', async () => {
  await usingWindow(async ({ store }, session) => {
    await store.boot();
    const folder = { path: 'C:\\Room', label: 'Room', files: 1, size: '1 MB' };
    resultValue(await store.dispatch(CreateDeal, { name: 'Folder', folders: [folder] }));
    const before = Object.values(store.get().deals)[0];
    const input = { dealId: before.id, path: folder.path };
    const other = await deal(store, 'Other');
    expect(await session.dispatch({ name: 'RemoveFolder', input: { ...input, dealId: other } })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    const shown = await preview(session, { name: 'RemoveFolder', input });
    expect(shown.impact).toMatchObject({ path: folder.path, label: folder.label });
    expect(store.get().deals[before.id]).toEqual(before);
    expect(resultValue(await session.confirm(shown.receipt, { kind: 'approve' })).kind).toBe('command');
    expect(store.get().deals[before.id]).toMatchObject({ folders: [], removed: [
      expect.objectContaining(before.folders[0]),
    ] });
  });
});

test('a wrong typed deal name leaves the window receipt at the first stage', async () => {
  await usingWindow(async ({ store, repo }, session) => {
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
  { name: 'EditQuestionField', fields: { field: 'text', value: 'Other' }, base: 'Original' },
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
  await usingWindow(async ({ store, repo }, session) => {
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

test('a window Ask derives a finding link and refuses the same origin on another deal', async () => {
  await usingWindow(async ({ store, repo }, session) => {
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
  await usingWindow(async ({ store, repo }, session) => {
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
    expect(await session.dispatch({ name: 'SetResponse', input, base: '' })).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: finding.id },
    });
    expect(await repo.list('op')).toEqual(journal);
    expect(store.get().questions[question.id].response).toBe('');
    expect(store.get().findings[finding.id]).toEqual(finding);
  });
});

test.each(['RestoreQuestion', 'RestoreFinding'])('%s restores the original record', async (name) => {
  await usingPortfolio(async ({ store, dealId, session }) => {
    if (name === 'RestoreFinding') {
      resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Window original', workstream: 'Legal' }));
      const { id: findingId } = Object.values(store.get().findings).find((row) => row.title === 'Window original')!;
      resultValue(await store.dispatch(DeleteFinding, { dealId, findingId }));
      expect(store.get().findings[findingId]).toBeUndefined();
      expect(resultValue(await session.dispatch({ name, input: { dealId, findingId } })).kind).toBe('command');
      expect(store.get().findings[findingId]?.title).toBe('Window original');
      return;
    }
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Window original' }));
    const { id: questionId } = Object.values(store.get().questions).find((row) => row.text === 'Window original')!;
    resultValue(await store.dispatch(DeleteQuestion, { dealId, questionId }));
    expect(store.get().questions[questionId]).toBeUndefined();
    expect(resultValue(await session.dispatch({ name, input: { dealId, questionId } })).kind).toBe('command');
    expect(store.get().questions[questionId]?.text).toBe('Window original');
  });
}, processTimeout);

test('RestoreVersion restores the selected retained copy of a deleted question', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Window original' }));
    const question = Object.values(store.get().questions).find((row) => row.text === 'Window original')!;
    resultValue(await store.dispatch(DeleteQuestion, { dealId, questionId: question.id }));
    const snapshot = { ...question, text: 'Peer copy' };
    const id = versionEntryId(question.id, snapshot);
    const data = Tombstone.parse({
      id, kind: 'question', dealId, of: question.id, snapshot, at: question.updatedAt, actor: 'Analyst',
    });
    resultValue(await repo.transaction({
      writes: [{ kind: 'tombstone', id, data, expectedRev: null }],
      index: { dealId, add: [{ kind: 'tombstone', id }] },
    }));
    await store.retryDeal(dealId);
    const input = { dealId, entryId: id };
    expect(resultValue(await session.dispatch({ name: 'RestoreVersion', input })).kind).toBe('command');
    expect(store.get().questions[question.id]?.text).toBe('Peer copy');
    expect(Object.values(store.get().tombstones)).toEqual(expect.arrayContaining([
      expect.objectContaining({ of: question.id, snapshot: expect.objectContaining({ text: 'Window original' }) }),
    ]));
  });
}, processTimeout);

test('a pending window Reassess runs once and a model failure keeps the original finding', async () => {
  await usingPortfolio(async ({ store, dealId, session }) => {
    resultValue(await store.dispatch(CreateFinding, {
      dealId, title: 'Window original', workstream: 'Legal', body: ['Kept'],
    }));
    const finding = Object.values(store.get().findings).find((row) => row.title === 'Window original')!;
    const started = deferred<void>();
    const release = deferred<void>();
    const reassess = vi.fn(async () => {
      started.resolve();
      await release.promise;
      return fail({ kind: 'failed', message: 'Service refused' });
    });
    store.services.ai.reassess = reassess;
    const request = { name: 'Reassess', input: { dealId, findingId: finding.id } };
    const first = session.dispatch(request);
    try {
      await Promise.race([started.promise, first]);
      expect(store.get().ui.reassessing).toContain(finding.id);
      expect(resultValue(await session.dispatch(request)).kind).toBe('action');
      expect(reassess).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await first;
    }
    expect(store.get().ui.reassessing).not.toContain(finding.id);
    expect(store.get().findings[finding.id].body).toEqual(['Kept']);
    expect(store.get().ui.toasts.at(-1)).toMatchObject({
      text: 'Couldn’t update the finding. Nothing was changed.', action: { label: 'Retry' },
    });
  });
}, processTimeout);

type PortfolioWindow = { store: Store; repo: Repository; dealId: string; session: Session };

async function usingPortfolio(run: (window: PortfolioWindow) => Promise<void>) {
  let dealId!: string;
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    await store.loadDeal(dealId);
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    expect(Object.keys(store.get().conflicts)).toHaveLength(101);
    const session = createCatalogSession(store, { kind: 'desktop', window: true });
    try {
      await run({ store, repo, dealId, session });
    } finally {
      session.dispose();
    }
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}

test('a portfolio window conflict receipt preserves a peer edit made at commit time', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    const conflict = Object.values(store.get().conflicts).find(({ kind }) => kind === 'question')!;
    const { id } = store.get().questions[conflict.id];
    const input = { dealId, recordId: id, keep: conflict.versions[0].id };
    const before = resultValue(await repo.list('question', dealId));
    const journal = new Set(resultValue(await repo.list('op')).map((row) => row.id));
    const shown = await preview(session, { name: 'ResolveConflict', input });
    const race = beforeCommit(repo, 'ResolveConflict', async (write) => {
      const current = resultValue(await repo.get('question', id))!;
      const data = { ...Question.parse(current.envelope.data), text: 'Peer edit at commit' };
      resultValue(await write({ writes: [{
        kind: 'question', id, data, expectedRev: current.rev, beside: true,
        resolves: current.conflict?.map((head) => head.id),
      }] }));
    });
    try {
      expect(await session.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: id },
      });
      const after = resultValue(await repo.list('question', dealId));
      expect(after.filter((row) => row.id !== id)).toEqual(before.filter((row) => row.id !== id));
      expect(after.find((row) => row.id === id)?.conflict?.map(({ data }) => Question.parse(data).text))
        .toContain('Peer edit at commit');
      const added = resultValue(await repo.list('op')).filter((row) => !journal.has(row.id));
      expect(added).toMatchObject([{ envelope: { data: { command: 'ResolveConflict', state: 'failed' } } }]);
    } finally {
      race.mockRestore();
    }
  });
}, processTimeout);

test('a portfolio window receipt removes only the imported issues list findings', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    const doc = 'portfolio-list';
    resultValue(await store.dispatch(ImportIssuesList, {
      dealId, doc, list: 'Issues.xlsx',
      points: [{ n: '1', title: 'Deadline', text: 'Check the deadline', workstream: 'Legal' }],
    }));
    const before = resultValue(await repo.list('finding', dealId));
    const shown = await preview(session, { name: 'RemoveIssuesList', input: { dealId, doc } });
    expect(shown.impact).toMatchObject({ removed: 1, kept: 0, joined: 0 });
    expect(shown.affected).toMatchObject([{ kind: 'finding', label: 'Deadline' }]);
    expect(await repo.list('finding', dealId)).toEqual({ ok: true, value: before });
    expect(resultValue(await session.confirm(shown.receipt, { kind: 'approve' })).kind).toBe('command');
    expect(resultValue(await repo.list('finding', dealId))).toEqual(
      before.filter(({ id }) => id !== shown.affected[0].id),
    );
  });
}, processTimeout);

test.each(['cancel', 'approve'] as const)('a %s answer leaves a canceled or stale swap unapplied', async (kind) => {
  await usingWindow(async ({ store, repo }, session) => {
    const dealId = await deal(store);
    resultValue(await bringIn(store, {
      layer: 'technology', name: 'Solar', items: [{ text: 'Module warranties' }], file: 'list.xlsx', fileDate: '',
    }));
    resultValue(await store.dispatch(EditDeal, { dealId, technology: 'Solar', swap: true }));
    const input = { dealId, technology: 'Wind', swap: true };
    const shown = await preview(session, { name: 'EditDeal', input });
    expect(shown).toMatchObject({ checklistSwap: { off: 1, on: 0 } });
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
  await usingWindow(async ({ store, repo }, session) => {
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
    const notice = store.get().ui.toasts.find(({ text }) => text === 'Couldn’t save ·');
    expect(notice).toMatchObject({ action: { label: 'Retry', intentId: expect.any(String) } });
    if (phase !== 'journal') {
      const opId = Object.values(store.get().ops).find(({ command }) => command === 'DeleteQuestion')?.id;
      expect(await session.dispatch({ name: 'Retry', input: { opId } })).toMatchObject({
        ok: false, error: { message: 'This action needs a new confirmation' },
      });
    }
    if (phase === 'changed records') {
      resultValue(await session.dispatch({
        name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'A revised question' },
        base: 'Confirm the deadline',
      }));
    }
    const retried = await session.dispatch({ name: 'RunNotice', input: { intentId: notice?.action?.intentId } });
    expect(retried.ok).toBe(phase !== 'changed records');
    const expectedText = phase === 'changed records' ? 'A revised question' : undefined;
    expect(store.get().questions[questionId]?.text).toBe(expectedText);
  });
}

test('a changed issues list asks for review again when the window approval is stale', async () => {
  await usingWindow(async ({ store }, session) => {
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
      ok: false, error: { message: 'This issues list changed. Review it again before removing it.' },
    });
    expect(store.get().findings[finding.id]).toEqual(finding);
  });
});

test('rename retains the displayed name base on Enter and Keep Mine', async () => {
  await usingWindow(async ({ store }) => {
    const { initializeKeptText } = await import('../../src/app/keptText');
    initializeKeptText(store.services.local);
    const dealId = await deal(store);
    const base = store.get().deals[dealId].name;
    const input = { render: vi.fn(), close: vi.fn(), focus: vi.fn() };
    const { DealRename } = await import('../../src/app/dealRename');
    const rename = new DealRename(store, dealId, input);
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    rename.open();
    rename.typed('Mine');
    await store.dispatch(EditDeal, { dealId, name: 'Peer' });
    await rename.submit('enter');
    expect(dispatch).toHaveBeenCalledWith({ name: 'EditDeal', input: { dealId, name: 'Mine' }, base });
    expect(rename.changedElsewhere).toBe(true);
    expect(rename.text).toBe('Mine');
    expect(input.close).not.toHaveBeenCalled();
    const fresh = store.get().deals[dealId].name;
    await rename.submit('mine');
    expect(dispatch).toHaveBeenCalledWith({
      name: 'EditDeal', input: { dealId, name: 'Mine' }, base: fresh,
    });
    expect(input.close).toHaveBeenCalledTimes(1);
  });
});

test('linked Ask logs exactly once through the record catalog', async () => {
  await usingWindow(async ({ store }) => {
    const { logLinkedQuestion } = await import('../../src/app/windowLinkedQuestion');
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    await store.dispatch(AddDealItems, {
      dealId, items: [{ text: 'Read the signed agreement', from: [{ layer: 'broad', value: '' }] }],
    });
    const [itemId] = Object.keys(store.get().items);
    const finding = { kind: 'finding', findingId, itemId: null } as const;
    const checklist = { kind: 'checklist', itemId, findingId } as const;
    const input = { dealId, text: 'What changed?', askOrigin: finding };
    const outcomes = await Promise.all([logLinkedQuestion(store, input), logLinkedQuestion(store, input)]);
    expect(outcomes.some((outcome) => outcome.ok)).toBe(true);
    expect(await logLinkedQuestion(store, { ...input, dealId: other })).toMatchObject({ ok: false });
    expect(await logLinkedQuestion(store, { ...input, askOrigin: { ...finding, itemId } }))
      .toMatchObject({ ok: false });
    resultValue(await logLinkedQuestion(store, { ...input, askOrigin: checklist }));
    expect(Object.values(store.get().questions)).toMatchObject([
      { dealId, linkedFinding: findingId, workstream: 'Legal' },
      { dealId, linkedItem: { id: itemId }, linkedFinding: findingId, workstream: 'Legal' },
    ]);
  });
});
