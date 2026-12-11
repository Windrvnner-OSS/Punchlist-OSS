import { waitForStep } from '../deadlines';
import { expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { CreateQuestion, DeleteQuestion } from '../../src/app/commands/questions';
import { CreateFinding, DeleteFinding } from '../../src/app/commands/findings';
import { Question, Tombstone } from '../../src/domain/model';
import { fail, resultValue } from '../../src/domain/result';
import { entryId as versionEntryId } from '../../src/app/commands/keptVersions';
import { ImportIssuesList } from '../../src/app/commands/issuesList';
import { beforeCommit } from '../host/dispatchCatalogFixture';
import { deferred, processTimeout } from '../host/hostLifecycleHarness';
import { preview, usingPortfolio } from './recordCatalogFixture';

test.each(['RestoreQuestion', 'RestoreFinding'])('%s restores the original record', async (name) => {
  await usingPortfolio(async ({ store, dealId, session }) => {
    if (name === 'RestoreFinding') {
      resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original record', workstream: 'Legal' }));
      const { id: findingId } = Object.values(store.get().findings).find((row) => row.title === 'Original record')!;
      resultValue(await store.dispatch(DeleteFinding, { dealId, findingId }));
      expect(store.get().findings[findingId]).toBeUndefined();
      expect(resultValue(await session.dispatch({ name, input: { dealId, findingId } })).kind).toBe('command');
      expect(store.get().findings[findingId]?.title).toBe('Original record');
      return;
    }
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Original record' }));
    const { id: questionId } = Object.values(store.get().questions).find((row) => row.text === 'Original record')!;
    resultValue(await store.dispatch(DeleteQuestion, { dealId, questionId }));
    expect(store.get().questions[questionId]).toBeUndefined();
    expect(resultValue(await session.dispatch({ name, input: { dealId, questionId } })).kind).toBe('command');
    expect(store.get().questions[questionId]?.text).toBe('Original record');
  });
}, processTimeout);

test('RestoreVersion restores the selected retained copy of a deleted question', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Original record' }));
    const question = Object.values(store.get().questions).find((row) => row.text === 'Original record')!;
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
      expect.objectContaining({ of: question.id, snapshot: expect.objectContaining({ text: 'Original record' }) }),
    ]));
  });
}, processTimeout);

test('a pending hosted Reassess runs once and a model failure keeps the original finding', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    resultValue(await store.dispatch(CreateFinding, {
      dealId, title: 'Original record', workstream: 'Legal', body: ['Kept'],
    }));
    const finding = Object.values(store.get().findings).find((row) => row.title === 'Original record')!;
    const before = resultValue(await repo.get('finding', finding.id));
    const history = resultValue(await repo.audit(finding.id));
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
      const submitted = resultValue(await first);
      if (submitted.kind !== 'command') throw new Error('Expected a reassessment operation');
      await waitForStep(started.promise, 'the pending Reassess model call to start');
      expect(await session.dispatch(request)).toMatchObject({ ok: false, error: { reason: 'busy' } });
    } finally {
      release.resolve();
      const submitted = await first;
      if (submitted.ok && submitted.value.kind === 'command') await store.settled(submitted.value.opId);
    }
    expect(reassess).toHaveBeenCalledExactlyOnceWith({ dealId, findingId: finding.id });
    expect(resultValue(await repo.get('finding', finding.id))).toEqual(before);
    expect(resultValue(await repo.audit(finding.id))).toEqual(history);
    expect(await session.dispatch({ name: 'AppStatus', input: {} })).toMatchObject({
      ok: true,
      value: { data: { notices: expect.arrayContaining([expect.objectContaining({
        text: 'Couldn’t update the finding. Nothing was changed.', action: expect.objectContaining({ label: 'Retry' }),
      })]) } },
    });
  });
}, processTimeout);

test('a portfolio hosted conflict receipt preserves a peer edit made at commit time', async () => {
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

test('a portfolio hosted receipt removes only the imported issues list findings', async () => {
  await usingPortfolio(async ({ store, repo, dealId, session }) => {
    const doc = 'portfolio-list';
    resultValue(await store.dispatch(ImportIssuesList, {
      dealId, doc, list: 'Issues.xlsx',
      points: [{ n: '1', title: 'Deadline', text: 'Check the deadline', workstream: 'Legal' }],
    }));
    resultValue(await store.dispatch(ImportIssuesList, {
      dealId, doc: 'other-list', list: 'Other issues.xlsx',
      points: [{ n: '1', title: 'Renewal', text: 'Confirm renewal terms', workstream: 'Legal' }],
    }));
    const before = resultValue(await repo.list('finding', dealId));
    const shown = await preview(session, { name: 'RemoveIssuesList', input: { dealId, doc } });
    expect(shown.impact).toMatchObject({ removed: 1, kept: 0 });
    expect(shown.affected).toMatchObject([{ kind: 'finding', label: 'Deadline' }]);
    expect(await repo.list('finding', dealId)).toEqual({ ok: true, value: before });
    expect(resultValue(await session.confirm(shown.receipt, { kind: 'approve' })).kind).toBe('command');
    expect(resultValue(await repo.list('finding', dealId))).toEqual(
      before.filter(({ id }) => id !== shown.affected[0].id),
    );
  });
}, processTimeout);


vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
