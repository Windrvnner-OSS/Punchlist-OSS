import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ListFamilies } from '../../src/app/actions/readFamilies';
import { CATALOG } from '../fixtures/catalogEntries';
import { control } from '../../src/control';
import { familyLinkId } from '../../src/domain/familyLink';
import { fail, ok, resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import type { DocumentService, DraftFamily, FamilyLinkProblem } from '../../src/ports';
import { emptyDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

function families(): DraftFamily[] {
  return Array.from({ length: 120 }, (_, group) => ({
    name: `Facility agreement for parcel ${group + 1}`,
    mode: group % 2 === 0 ? 'linked' : 'auto',
    drafts: Array.from({ length: 17 }, (_, index) => {
      const docId = `doc_${group}_${index}`;
      const path = `Data room/Finance/Facility ${group + 1} v${index + 1}.pdf`;
      return {
        docId, path, gone: false, current: group === 0 && index === 3,
        clues: [{ kind: 'File name', text: path }],
      };
    }),
  }));
}

async function sample(
  held = families(),
  problems: FamilyLinkProblem[] = [],
  docs: Partial<DocumentService> = {},
) {
  let finishQueue!: (value: ReturnType<typeof ok<void>>) => void;
  const queued = new Promise<ReturnType<typeof ok<void>>>((resolve) => {
    finishQueue = resolve;
  });
  const queue = vi.fn(() => queued);
  const made = make({ docs: {
    families: async () => ok({ families: held, problems }),
    queueFamilyDescriptions: queue,
    ...docs,
  } });
  const dealId = await emptyDeal(made);
  const entry = CATALOG.find(({ name }) => name === 'ListFamilies');
  if (entry?.kind !== 'action') throw new Error('ListFamilies is missing from the action catalog');
  const action: typeof ListFamilies = entry;
  const list = async (page?: number) => resultValue(await action.run(made.store, { deal: dealId, page }));
  const close = () => {
    finishQueue(ok(undefined));
    made.store.dispose();
  };
  return { close, dealId, list, queue, made };
}

it('lists automatic and linked families with each draft and the current one', async () => {
  const all = families();
  const { close, list } = await sample(all);
  try {
    const result = await list();
    expect(CATALOG.find(({ name }) => name === 'ListFamilies')).toBe(ListFamilies);
    expect(result.families.slice(0, 2)).toMatchObject(all.slice(0, 2));
    expect(result.families[0].drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['doc_0_3']);
    expect(result.families[1].drafts.every(({ current }) => !current)).toBe(true);
  } finally {
    close();
  }
});

const linkReviewTest = 'lists the links that need review (a record in two versions, a family with two current members)'
  + ' and each draft that is gone, linked or not, marked gone';

it(linkReviewTest, async () => {
  const all = families();
  all[0].drafts[0].gone = true;
  all[1].drafts[0].gone = true;
  const problems: FamilyLinkProblem[] = [
    { docId: 'doc_0_1', reason: 'conflict' },
    { docId: 'doc_1_1', reason: 'severalCurrent' },
  ];
  const { close, dealId, list, queue } = await sample(all, problems);
  try {
    const listed = await list();
    expect(listed.problems).toEqual(problems);
    expect(listed.families[0].drafts[0]).toMatchObject({ docId: 'doc_0_0', gone: true });
    expect(listed.families[1].drafts[0]).toMatchObject({ docId: 'doc_1_0', gone: true });
    const live = listed.families.flatMap(({ drafts }) => drafts.filter(({ gone }) => !gone).map(({ docId }) => docId));
    expect(queue).toHaveBeenCalledExactlyOnceWith(dealId, live);
  } finally {
    close();
  }
});

it('dates a family from the first draft the data room still knows, none for a family it does not know', async () => {
  const all = families().slice(0, 2);
  const known = all[0].drafts.slice(1).map((draft) => (
    { ...draft, doc: draft.docId, date: '2026-03-31', folder: 'Data room/Finance' }
  ));
  const drafts = vi.fn(async (_deal: string, docId: string) => ok(docId === 'doc_0_0' ? [] : known));
  const { close, list } = await sample(all, [], { drafts: async (deal, docId) => (
    docId.startsWith('doc_1_') ? ok([]) : drafts(deal, docId)
  ) });
  try {
    const listed = await list();
    expect(listed.families[0].drafts[0]).toMatchObject({ docId: 'doc_0_0', date: null, folder: null });
    expect(listed.families[0].drafts[1]).toMatchObject({ date: '2026-03-31', folder: 'Data room/Finance' });
    expect(listed.families[1].drafts.every((draft) => draft.date === null && draft.folder === null)).toBe(true);
  } finally {
    close();
  }
});

it('pages 120 families', async () => {
  const all = families();
  const { close, list } = await sample(all);
  try {
    const first = await list();
    expect(first.total).toBe(120);
    expect(first.families).toMatchObject(all.slice(0, control.limits.searchPage));
    const last = await list(first.pages);
    expect(last.page).toBe(first.pages);
    expect(last.families).toMatchObject(all.slice((first.pages - 1) * control.limits.searchPage));
    expect((await list(first.pages + 1)).families).toEqual([]);
  } finally {
    close();
  }
});

it('gives a link in two versions its record id and versions, enough for ResolveConflict to choose one', async () => {
  const all = families();
  const problems: FamilyLinkProblem[] = [{ docId: 'doc_0_1', reason: 'conflict' }];
  const { close, dealId, list, made } = await sample(all, problems);
  try {
    const recordId = familyLinkId(dealId, 'doc_0_1');
    const version = (id: string, by: string, here: boolean) =>
      ({ id, by, from: `${by}-pc`, at: '2026-01-01T00:00:00.000Z', here, data: null, raw: {} });
    made.store.get().familyLinkConflicts[recordId] = {
      kind: 'familyLink', id: recordId, dealId, versions: [version('v1', 'one', true), version('v2', 'two', false)],
    };
    const [problem] = (await list()).problems;
    expect(problem).toMatchObject({ docId: 'doc_0_1', reason: 'conflict', recordId });
    expect(problem.versions?.map(({ id }) => id)).toEqual(['v1', 'v2']);
  } finally {
    close();
  }
});

it('keeps the failure of the description queue in the failure log', async () => {
  const failing = { queueFamilyDescriptions: async () => fail({ kind: 'failed' as const, message: 'queue refused' }) };
  const { close, list } = await sample(families(), [], failing);
  const notes: string[] = [];
  installErrorNotes((note) => notes.push(`${note.what}: ${note.text}`));
  try {
    await list();
    await vi.waitFor(() => expect(notes.join('\n')).toContain('queue refused'));
  } finally {
    installErrorNotes(undefined);
    close();
  }
});
