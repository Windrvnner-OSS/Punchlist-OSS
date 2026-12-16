import type { ChecklistItem } from './ai';
import type { AgentKit, Ask, Sent } from './agentKit';
import { CHECK_ROWS_KEYS } from './agentCheckTools';
import { checklistDispatchSnapshot, type ChecklistDispatchSnapshot } from './checklistDispatch';
import { checklistReplyRows, checkUnusable } from './checklistEvidence';
import { checkPrompt, checkRowsShape } from './fencedPrompts';
import type { CheckHow } from './ownReads';
import { extendPreparation, preparedHandles, preparedPresent } from './presentSources';
import { rangeDispatchPrompt, readRangeDispatch, type ListedDispatch } from './rangeDispatch';
import { workbookReply, withoutRangeRequests, type RangeReply } from './rangeRequests';
import { docHandle } from './recordIds';

type Reply = { items?: unknown; ranges?: unknown };
type Asked = { reply: Reply | null; cut: boolean; cutText?: string; error?: Error };

function keepChecklistRows(reply: Reply, earlier: Reply): Reply {
  const rows = checklistReplyRows(earlier, false);
  if (!rows) return reply;
  const merged = new Map(rows.filter((row) => row && typeof row.id === 'string').map((row) => [row.id, row]));
  for (const row of checklistReplyRows(reply, false) ?? []) {
    if (row && typeof row.id === 'string') merged.set(row.id, row);
  }
  return { ...reply, items: [...merged.values()] };
}

type ChecklistInput = {
  items: ChecklistItem[];
  how: CheckHow;
  carried: ReadonlyMap<string, Sent[]>;
  system: string;
  where: AgentKit['where'];
  prepare: AgentKit['prepareWorkbook'];
  send: (docs: Sent[]) => Promise<ListedDispatch>;
  ask: (input: Ask, fix: boolean, contract: RangeReply) => Promise<Asked>;
};

/** #2248: A row's need describes a gap. Only top-level ranges request another attachment. */
export async function checklistRangeRounds(first: ListedDispatch, input: ChecklistInput) {
  const { items, how, carried, where, system, prepare, send } = input;
  const { quick, model, redo, scope, earlier, shared, cacheDocuments, fix } = how;
  const shape = checkRowsShape(quick, scope?.rule);
  let current = first;
  let snapshot: ChecklistDispatchSnapshot | undefined;
  let last: Asked = { reply: null, cut: false };
  const present = (docs: Sent[]) => docs.filter(({ dealId, rec }) =>
    preparedPresent(current.preparation, dealId, rec.docId));
  const listed = () => preparedHandles(current.listedHandles, current.preparation, (doc) => docHandle(doc, false));
  const unusable = checkUnusable(items, () => present(current.got), (id) => present(carried.get(id) ?? []),
    listed, where);
  const result = await readRangeDispatch(first, {
    prepare, send, keep: keepChecklistRows,
    ask: async (dispatch, prior) => {
      current = dispatch;
      const { files, preparation, listing, got } = dispatch;
      if (prior) {
        extendPreparation(preparation, [...carried.values()].flat(), []);
        preparation.checklistMissing = first.preparation.checklistMissing;
        preparation.isolateOnMissing = first.preparation.isolateOnMissing;
        preparation.missing = first.preparation.missing;
      }
      const contract = workbookReply({ keys: CHECK_ROWS_KEYS, shape }, got, !!prepare);
      const body = checkPrompt(listing, items, quick, redo, scope?.rule, earlier, contract.shape);
      const asked = {
        kind: quick ? 'glance' : 'check', split: true, model, system, files, preparation,
        prompt: rangeDispatchPrompt(body, got, contract, prior),
        unusable: contract.ranges ? (text: string) => unusable(withoutRangeRequests(text, contract.keys)) : unusable,
        memory: how.memory,
        captureChecklistDispatch: () => { snapshot = checklistDispatchSnapshot(items, got, carried, preparation); },
        ...(shared ? { shared } : {}),
        ...(cacheDocuments ? { cacheDocuments } : {}),
      };
      last = await input.ask(asked, fix && !redo, contract);
      return { sent: [...(snapshot?.current ?? [])], reply: last.cut ? null : last.reply };
    },
  });
  const answer = result.reply ? { ...last, reply: result.reply } : last;
  return { answer, snapshot, listed, unusable, preparation: current.preparation };
}
