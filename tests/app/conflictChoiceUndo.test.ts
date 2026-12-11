// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { describe, expect, it } from 'vitest';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { RestoreVersion, type ShownNote } from '../../src/app/commands/keptVersions';
import { DeleteQuestion, EditQuestionField, SetResponse } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { type PC, carry, okd, pc, row, syncAll, twoPcs } from './pcs';

const WORDS_A = 'The bond is USD 4m, posted in 2024.';
const WORDS_B = 'The bond has not been posted.';
const WORDS_C = 'The bond is due at financial close.';

function snapshotWords(snapshot: unknown): string | undefined {
  const record = snapshot as { response?: string; body?: string[] } | undefined;
  return record?.response ?? record?.body?.[0];
}

async function deliver(from: PC, to: PC) {
  for (const [name, contents] of from.shared.files) {
    if (contents.length > (to.shared.files.get(name)?.length ?? 0)) to.shared.files.set(name, contents);
  }
  await to.store.refreshSync();
  await to.drain();
}

async function peer(source: PC, dealId: string, label = 'PC C') {
  const fresh = pc(label, 'kroe', 3_000);
  carry(source.shared, fresh.shared);
  await fresh.store.boot();
  await fresh.store.loadDeal(dealId, { gaps: false });
  await fresh.drain();
  return fresh;
}

async function wordsInConflict(target: PC, dealId: string, id: string, kind: 'question' | 'finding') {
  const result = await Conflicts.run(target.store, Conflicts.input.parse({ deal: dealId, kind }));
  if (!result.ok) throw chained(result.error.message, result.error);
  const conflict = result.value.items.find((item) => item.recordId === id);
  return conflict?.versions.map(({ data, held }) => snapshotWords(data ?? held)) ?? [];
}

async function recordOnTwoPcs(kind: 'question' | 'finding') {
  const { A, B, dealId, qid, fid } = await twoPcs();
  const id = kind === 'question' ? qid : fid;
  const edit = async (target: PC, words: string) => {
    const result = kind === 'question'
      ? await target.store.dispatch(SetResponse, { dealId, questionId: qid, response: words })
      : await target.store.dispatch(EditFinding, {
        dealId, findingId: fid, title: 'Lock-up ratio below covenant', body: [words], workstream: 'Financial',
      });
    await target.store.settled(okd(result).value.opId);
  };
  const remove = async (target: PC) => {
    const result = kind === 'question'
      ? await target.store.dispatch(DeleteQuestion, { dealId, questionId: qid })
      : await target.store.dispatch(DeleteFinding, { dealId, findingId: fid });
    await target.store.settled(okd(result).value.opId);
  };
  const choose = async (target: PC, deleted: boolean, words?: string): Promise<string> => {
    const conflict = target.store.get().conflicts[id];
    const keep = conflict?.versions.find((version) =>
      !!version.deleted === deleted && (words === undefined || snapshotWords(version.data) === words));
    if (!keep) throw new Error('Missing version to choose');
    const { value } = okd(await target.store.dispatch(ResolveConflict, { dealId, recordId: id, keep: keep.id }));
    await target.store.settled(value.opId);
    return value.opId;
  };
  const primary = (target: PC): ShownNote | undefined => target.store.get().tombstones[id];
  const deletedRows = async (target: PC) => {
    const result = await Deleted.run(target.store, Deleted.input.parse({ deal: dealId }));
    if (!result.ok) throw chained(result.error.message, result.error);
    return result.value.items.filter((row) => row.id === id || row.id.startsWith(`${id}~`));
  };
  const conflictedWords = (target: PC) => wordsInConflict(target, dealId, id, kind);
  const discoverable = async (target: PC) => {
    const live = kind === 'question' ? target.store.get().questions[id] : target.store.get().findings[id];
    const deleted = (await deletedRows(target)).map((row) => snapshotWords(row.snapshot));
    return [snapshotWords(live), ...await conflictedWords(target), ...deleted];
  };
  return { A, B, dealId, id, edit, remove, choose, primary, deletedRows, conflictedWords, discoverable };
}

async function undoChoice(target: PC, opId: string) {
  const result = await target.store.dispatch(Undo, { opId });
  if (result.ok) await target.store.settled(result.value.opId);
  return result;
}

describe.each(['question', 'finding'] as const)('Undo of a %s conflict choice', (kind) => {
  it('keeps the deleted words when another PC deletes without seeing the choice', async () => {
    const { A, B, edit, remove, choose, primary, discoverable } = await recordOnTwoPcs(kind);
    await edit(A, WORDS_A);
    await remove(A);
    await edit(B, WORDS_B);
    await deliver(B, A);
    const original = primary(A);
    expect(snapshotWords(original?.snapshot)).toBe(WORDS_A);
    const choice = await choose(A, false, WORDS_B);
    expect(primary(A)).toBeUndefined();
    expect(await discoverable(A)).toContain(WORDS_A);

    okd(await undoChoice(A, choice));
    expect.soft(primary(A)).toMatchObject({
      snapshot: original?.snapshot, actor: original?.actor, at: original?.at,
    });
    await remove(B);
    await syncAll(A, B);
    for (const target of [A, B]) {
      expect(await discoverable(target)).toEqual(expect.arrayContaining([WORDS_A, WORDS_B]));
    }
  });

  it('keeps both deleted snapshots when no live version was chosen', async () => {
    const { A, B, edit, remove, discoverable } = await recordOnTwoPcs(kind);
    await edit(A, WORDS_A);
    await remove(A);
    await edit(B, WORDS_B);
    await deliver(B, A);
    await remove(B);
    await syncAll(A, B);
    for (const target of [A, B]) {
      expect(await discoverable(target)).toEqual(expect.arrayContaining([WORDS_A, WORDS_B]));
    }
  });

  it('sets the deleted words aside when the choice is not undone', async () => {
    const { A, B, edit, remove, choose, deletedRows } = await recordOnTwoPcs(kind);
    await edit(A, WORDS_A);
    await remove(A);
    await edit(B, WORDS_B);
    await deliver(B, A);
    await choose(A, false, WORDS_B);
    await syncAll(A, B);
    for (const target of [A, B]) {
      expect((await deletedRows(target)).map((row) => snapshotWords(row.snapshot))).toEqual([WORDS_A]);
    }
  });

  it.each(['after', 'before'] as const)('keeps both edits when the remote restore arrives %s Undo', async (order) => {
    const { A, B, dealId, edit, choose, deletedRows, conflictedWords } = await recordOnTwoPcs(kind);
    const both = [WORDS_A, WORDS_B].sort();
    await edit(A, WORDS_A);
    await edit(B, WORDS_B);
    await syncAll(A, B);
    const choice = await choose(A, false, WORDS_A);
    await syncAll(A, B);
    const entry = (await deletedRows(B)).find((row) => snapshotWords(row.snapshot) === WORDS_B);
    if (!entry) throw new Error('Missing set-aside version');
    const restored = okd(await B.store.dispatch(RestoreVersion, { dealId, entryId: entry.id }));
    await B.store.settled(restored.value.opId);
    expect((await conflictedWords(B)).sort()).toEqual(both);

    if (order === 'before') {
      await deliver(B, A);
      const record = kind === 'question' ? 'Q1' : 'Lock-up ratio below covenant';
      expect(await undoChoice(A, choice)).toMatchObject({
        ok: false, error: {
          message: `Not undone: “Keep this version” still stands because “${record}” and 1 more changed since.`,
        },
      });
    } else {
      okd(await undoChoice(A, choice));
      expect((await conflictedWords(A)).sort()).toEqual(both);
    }
    await syncAll(A, B);
    const C = await peer(A, dealId);
    for (const target of [A, B, C]) expect((await conflictedWords(target)).sort(), target.label).toEqual(both);
  });
});

it('Undo keeps both independent deletion snapshots when the choice had one displayed deletion', async () => {
  const { A, B, dealId, edit, remove, choose, primary, discoverable } = await recordOnTwoPcs('question');
  const C = await peer(A, dealId);
  await edit(A, WORDS_A);
  await remove(A);
  await edit(B, WORDS_B);
  await remove(B);
  await edit(C, WORDS_C);
  await deliver(B, A);
  await deliver(C, A);
  const original = primary(A);
  expect([original?.snapshot, ...(original?.copies ?? []).map((copy) => copy.snapshot)]
    .map(snapshotWords).sort()).toEqual([WORDS_B, WORDS_A].sort());
  const choice = await choose(A, false, WORDS_C);
  okd(await undoChoice(A, choice));
  // Once the last live branch is deleted, none of the original words should need History for recovery.
  await remove(C);
  await syncAll(A, B, C);
  for (const target of [A, B, C]) {
    expect(await discoverable(target)).toEqual(expect.arrayContaining([WORDS_A, WORDS_B, WORDS_C]));
  }
});

it.each(['primary', 'copy'] as const)('Undo preserves the source PC of a deletion shown as a %s', async (position) => {
  const { A, B, dealId, edit, remove, choose, deletedRows } = await recordOnTwoPcs('question');
  await edit(A, WORDS_A);
  const C = await peer(A, dealId);
  await edit(B, WORDS_B);
  await remove(B);
  expect((await deletedRows(B))[0]).not.toHaveProperty('from');
  await deliver(B, A);
  const choice = await choose(A, false, WORDS_A);
  okd(await undoChoice(A, choice));
  if (position === 'copy') await edit(C, WORDS_C);
  await remove(C);
  await syncAll(A, B, C);
  for (const target of [A, B, C]) {
    const original = (await deletedRows(target)).find((deleted) => snapshotWords(deleted.snapshot) === WORDS_B);
    expect(original).toMatchObject({ actor: 'sroe', from: 'PC B' });
    expect(Boolean(original?.copy)).toBe(position === 'copy');
  }
});

it.each(['with', 'without'] as const)('restores an independently imported answer %s Undo', async (mode) => {
  const { A, B, dealId } = await twoPcs();
  const question = 'What does the covenant say about cash distributions?';
  for (const [target, response] of [[A, WORDS_A], [B, WORDS_B]] as const) {
    const rows = [{ ...row(2, question), response }];
    const imported = await target.store.dispatch(ImportQuestions, { dealId, rows });
    await target.store.settled(okd(imported).value.opId);
  }
  await syncAll(A, B);
  const conflict = Object.values(A.store.get().conflicts).find((clash) => clash.kind === 'question');
  if (!conflict) throw new Error('Missing import conflict');
  const keep = conflict.versions.find((version) => snapshotWords(version.data) === WORDS_A);
  if (!keep) throw new Error('Missing answer from A');
  const choice = okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: conflict.id, keep: keep.id }));
  await A.store.settled(choice.value.opId);
  await syncAll(A, B);

  const deleted = await Deleted.run(B.store, Deleted.input.parse({ deal: dealId }));
  if (!deleted.ok) throw chained(deleted.error.message, deleted.error);
  const entry = deleted.value.items.find((item) => snapshotWords(item.snapshot) === WORDS_B);
  if (!entry) throw new Error('Missing answer from B in Deleted');
  const restored = okd(await B.store.dispatch(RestoreVersion, { dealId, entryId: entry.id }));
  await B.store.settled(restored.value.opId);
  const both = [WORDS_A, WORDS_B].sort();
  expect.soft((await wordsInConflict(B, dealId, conflict.id, 'question')).sort()).toEqual(both);

  if (mode === 'with') okd(await undoChoice(A, choice.value.opId));
  await syncAll(A, B);
  for (const target of [A, B, await peer(A, dealId)]) {
    expect((await wordsInConflict(target, dealId, conflict.id, 'question')).sort(), target.label).toEqual(both);
  }
});

it('Undo restores the previous primary when a keep-deleted choice uses a different deletion snapshot', async () => {
  const { A, B, dealId, id, edit, remove, choose, primary, deletedRows } = await recordOnTwoPcs('question');
  const C = await peer(A, dealId);
  const D = await peer(A, dealId, 'PC D');
  // A sees three equivalent edits, so its deleted snapshot has the highest revision.
  for (const target of [A, C, D]) {
    okd(await target.store.dispatch(EditQuestionField, { dealId, questionId: id, field: 'text', value: WORDS_A }));
  }
  await deliver(C, A);
  await deliver(D, A);
  await remove(A);
  // B's deletion has the deeper history and represents the deleted version of the conflict.
  await edit(B, WORDS_C);
  await edit(B, WORDS_B);
  await remove(B);
  await edit(C, WORDS_C);
  await deliver(B, A);
  await deliver(C, A);
  const original = primary(A);
  expect(original?.snapshot).toMatchObject({ text: WORDS_A, response: '' });
  const choice = await choose(A, true, WORDS_B);
  expect(snapshotWords(primary(A)?.snapshot)).toBe(WORDS_B);
  okd(await undoChoice(A, choice));
  expect.soft(primary(A)).toMatchObject({
    snapshot: original?.snapshot, actor: original?.actor, at: original?.at,
  });
  await remove(C);
  await syncAll(A, B, C, D);
  for (const target of [A, B, C, D]) {
    const snapshots = (await deletedRows(target)).map((row) => row.snapshot);
    expect(snapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: WORDS_A, response: '' }),
      expect.objectContaining({ response: WORDS_B }),
      expect.objectContaining({ response: WORDS_C }),
    ]));
  }
});

it('Undo leaves a preexisting Deleted entry as it was before choosing its words again', async () => {
  const { A, B, dealId, qid } = await twoPcs();
  const edit = async (target: PC, value: string) => {
    okd(await target.store.dispatch(EditQuestionField, { dealId, questionId: qid, field: 'text', value }));
  };
  const choose = async () => {
    const keep = A.store.get().conflicts[qid].versions
      .find(({ data }) => (data as { text?: string })?.text === WORDS_A);
    if (!keep) throw new Error('Missing version to choose');
    const { value } = okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: qid, keep: keep.id }));
    return value.opId;
  };
  await edit(A, WORDS_A);
  await edit(B, WORDS_B);
  const C = await peer(B, dealId);
  await syncAll(A, B);
  await choose();
  const entry = Object.values(A.store.get().tombstones).find((note) => (note as ShownNote).of === qid);
  if (!entry) throw new Error('The first choice did not set the other words aside');
  // C edits B's branch without receiving the first choice, ending at the same wording.
  await edit(C, WORDS_C);
  await edit(C, WORDS_B);
  await deliver(C, A);
  okd(await undoChoice(A, await choose()));
  expect(A.store.get().tombstones[entry.id]).toEqual(entry);
});
