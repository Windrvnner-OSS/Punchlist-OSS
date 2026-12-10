// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { describe, expect, it } from 'vitest';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { DeleteFinding, EditFinding } from '../../src/app/commands/findings';
import { DeleteQuestion, SetResponse } from '../../src/app/commands/questions';
import type { Finding, Question } from '../../src/domain/model';
import { Mem, type PC, carry, okd, settle, syncAll, twoPcs } from './pcs';

const FIRST = 'The bond is USD 4m, posted in 2024.';
const SECOND = 'The bond has not been posted.';

function words(snapshot: unknown) {
  return (snapshot as Question | null)?.response ?? (snapshot as Finding | null)?.body?.[0];
}

async function publicDeleted(target: PC, dealId: string) {
  const result = await Deleted.run(target.store, Deleted.input.parse({ deal: dealId }));
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value.items;
}

async function publicConflict(target: PC, dealId: string, kind: 'finding' | 'question', id: string) {
  const result = await Conflicts.run(target.store, Conflicts.input.parse({ deal: dealId, kind }));
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value.items.find((row) => row.recordId === id);
}

describe.each(['question', 'finding'] as const)('Deleted %s visibility', (kind) => {
  it('keeps earlier set-aside words listed during a later conflict and after choosing it', async () => {
    const { A, B, dealId, qid, fid } = await twoPcs();
    const id = kind === 'question' ? qid : fid;
    const edit = async (target: PC, response: string) => {
      const result = kind === 'question'
        ? await target.store.dispatch(SetResponse, { dealId, questionId: qid, response })
        : await target.store.dispatch(EditFinding, {
          dealId, findingId: fid, title: 'Lock-up ratio below covenant', body: [response], workstream: 'Financial',
        });
      await target.store.settled(okd(result).value.opId);
    };
    const remove = async (target: PC) => {
      const result = kind === 'question'
        ? await target.store.dispatch(DeleteQuestion, { dealId, questionId: qid })
        : await target.store.dispatch(DeleteFinding, { dealId, findingId: fid });
      await target.store.settled(okd(result).value.opId);
    };
    const chooseOnA = async (deleted: boolean) => {
      const conflict = await publicConflict(A, dealId, kind, id);
      const version = conflict?.versions.find((item) => !!item.deleted === deleted);
      if (!version) throw new Error('Missing version to choose');
      const { value } = okd(await A.store.dispatch(ResolveConflict, { dealId, recordId: id, keep: version.id }));
      await A.store.settled(value.opId);
    };

    await edit(A, FIRST);
    await remove(A);
    await edit(B, SECOND);
    const fromB = new Mem();
    carry(B.shared, fromB);
    carry(fromB, A.shared);
    okd(await A.repo.sync());
    await settle();
    await chooseOnA(false);
    const [earlier] = await publicDeleted(A, dealId);
    expect(earlier).toMatchObject({ kind, id: expect.stringContaining(`${id}~`) });
    expect(words(earlier?.snapshot)).toBe(FIRST);

    await remove(B);
    await syncAll(A, B);
    for (const target of [A, B]) {
      const conflict = await publicConflict(target, dealId, kind, id);
      expect(conflict?.versions.map(({ data, held }) => words(data ?? held)), target.label).toEqual([SECOND, SECOND]);
      expect((await publicDeleted(target, dealId)), target.label).toEqual([earlier]);
    }

    await chooseOnA(true);
    await syncAll(A, B);
    for (const target of [A, B]) {
      expect(await publicConflict(target, dealId, kind, id), target.label).toBeUndefined();
      expect(await publicDeleted(target, dealId), target.label).toContainEqual(earlier);
    }
  });
});
