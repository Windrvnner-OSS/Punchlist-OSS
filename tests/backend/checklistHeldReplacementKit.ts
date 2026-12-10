import { spyChecklistSelection, wantedChecklistDocs } from './checklistSelectionKit';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

export const replacement = doc(3, 'Executed Agreement.pdf');
export const exhibit = doc(4, 'Exhibit.pdf');
export const failure = 'The pages could not be read.';

type ReplacementSelection = { records: string[]; unresolved: string[] };
type Outcome = { asks: string[][]; lines: ReturnType<typeof checkLines>; replacementSelection?: ReplacementSelection };

export async function withHeldReplacement(
  newLoss: boolean, inspect: (outcome: Outcome) => void, recoverNamed = false,
) {
  const records = [agreement, license, replacement, ...(newLoss ? [exhibit] : [])];
  const shared = new Mem();
  seedNamedWork(shared, records.map(({ docId }) => docId), true);
  let selecting = false;
  let returned = false;
  let replacementSelection: ReplacementSelection | undefined;
  const spy = spyChecklistSelection((select) => {
    selecting = true;
    try {
      const selected = select();
      if (returned) replacementSelection = {
        records: selected.records.map(({ docId }) => docId),
        unresolved: selected.unresolved.map(({ docId }) => docId),
      };
      return selected;
    } finally {
      selecting = false;
    }
  });
  const docs = withEvidenceDocs({
    records: () => selecting ? [license, replacement, ...(returned ? [agreement] : [])] : records,
    attachedRoom: () => 'Attachments',
    all: () => new Map(records.map((record) => [record.docId,
      (record === agreement && !returned) || record === exhibit ? { ...record, readError: failure } : record])),
    wanted: wantedChecklistDocs(records),
  });
  const asks: string[][] = [];
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    asks.push(sentNames(call));
    return { items: rows.map(({ tag }) => ({
      id: tag, result: 'ok', where: [quotedPlace(tag === terms.id ? replacement.docId : license.docId)],
    })) };
  }, { d1: records }, {
    docs, shared, width: 3, installId: 'office',
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
    agent: ({ prompt }) => {
      const sources = newLoss ? [replacement, exhibit] : [replacement];
      if (prompt.includes('This is turn 1 of')) {
        return { tool: 'read', docs: sources.map(({ name }) => `vdr/${name}`) };
      }
      returned = recoverNamed;
      return { items: [{ id: terms.id, result: 'ok', where: sources.map(({ docId }) => quotedPlace(docId)) }] };
    },
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    inspect({ asks, lines: checkLines(shared), replacementSelection });
  } finally {
    spy();
    await check.ai.close();
  }
}
