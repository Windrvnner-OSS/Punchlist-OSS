import { codeOf, type Ask } from './agentKit';
import { isDocumentAccessFailure } from './documentAccess';
import { isStopCut } from './stopped';
import { unreachable } from './aiFailure';
import type { DocRecord } from './documents';
import { COMBINED_SHAPE } from './fencedPrompts';
import { isCutOff, isTooLong, withFewerChanges } from './limits';
import type { preparedImpact } from './presentArrivals';
import { preparedPresent, SOURCE_GONE, type Preparation } from './presentSources';
import { rangeDispatchPrompt, readRangeDispatch, type ListedDispatch } from './rangeDispatch';
import { workbookReply, type RangeReply } from './rangeRequests';
import { presentDocs, type WorkbookDispatch } from './workbookDispatch';
import { list, isObject } from './lenient';

/** #2248: A description revision may update just the document it requested. */
function keepCombinedReply(reply: Record<string, unknown>, earlier: Record<string, unknown>) {
  const descriptions = new Map<unknown, unknown>();
  for (const row of [...list(earlier.descriptions), ...list(reply.descriptions)]) {
    if (isObject(row) && typeof row.docId === 'string') descriptions.set(row.docId, row);
  }
  return { ...earlier, ...reply, descriptions: [...descriptions.values()] };
}

type KeepFailure = (what: string, id: string, error: unknown) => void;

/** documents attached to an affects question so the same reply describes them (#1442) */
export type Attached = ListedDispatch & {
  dealId: string; docs: DocRecord[];
  replied?: { model: string; text?: string; open: ReadonlySet<string> };
  ranges?: boolean;
  /** what the impact named without being shown, for the call that asks for it again without the files */
  refused?: string;
};

export async function askCombinedRanges(
  kit: WorkbookDispatch,
  attached: Attached, model: string, promptOf: (source: Attached) => ReturnType<typeof preparedImpact>,
  part: DocRecord[], keptFailure: KeepFailure,
) {
  let lastReply: string | undefined;
  let impactText: string | undefined;
  let last: (NonNullable<Awaited<ReturnType<typeof askCombined>>> & { preparation: Preparation }) | undefined;
  let present = part;
  const why: NonNullable<Ask['why']> = {};
  const answer = await withFewerChanges((share) => readRangeDispatch(attached, {
    prepare: kit.prepare,
    send: (docs) => kit.send(docs, share, model),
    keep: keepCombinedReply,
    ask: async (dispatch, prior) => {
      const contract = workbookReply({
        shape: COMBINED_SHAPE,
        keys: ['descriptions', 'affected', 'ranges'],
      }, dispatch.got, !!kit.prepare);
      const text = promptOf({ ...attached, ...dispatch, ranges: contract.ranges });
      const prompt = rangeDispatchPrompt(text.prompt, dispatch.got, contract, prior);
      const input: Ask & { split: boolean } = {
        kind: 'affects', split: true, model, system: kit.jsonOnly, ...text, prompt, why,
        unusable: (reply) => {
          lastReply = reply;
          return false;
        },
      };
      const result = await askCombined(kit, input, attached, contract, keptFailure);
      // A later range can revise the descriptions while leaving the earlier impact in place.
      if (result?.reply && 'affected' in result.reply) impactText = result.text ?? lastReply;
      last = result && codeOf(why.error) !== SOURCE_GONE ? { ...result, preparation: text.preparation } : undefined;
      present = presentCombinedSources(attached, part, text.preparation, why);
      const sent = presentDocs(dispatch.got, text.preparation);
      return { sent, reply: result?.cut ? null : result?.reply ?? null };
    },
  }));
  return { asked: last && { ...last, reply: answer.reply ?? last.reply }, present, lastReply, impactText };
}

/** An impact read with no accessible arrivals cannot fall back to a read of their paths (#417). */
function presentCombinedSources(
  attached: Attached, part: DocRecord[], preparation: Preparation, why: NonNullable<Ask['why']>,
) {
  const present = ({ docId }: DocRecord) => preparedPresent(preparation, attached.dealId, docId);
  attached.docs = attached.docs.filter(present);
  const arrivals = part.filter(present);
  if (!arrivals.length && codeOf(why.error) === SOURCE_GONE) throw why.error;
  return arrivals;
}
type Combined = { descriptions?: unknown; affected?: unknown };
/** the reply to a question that carries files, as far as it was written; undefined if it failed, the service apart */
async function askCombined(
  kit: WorkbookDispatch, input: Ask, attached: Attached, contract: RangeReply, keptFailure: KeepFailure,
): Promise<{ reply: Combined | null; cut: boolean; text?: string } | undefined> {
  try {
    const reply = await kit.askJson(input, contract.keys, contract.ranges ? contract.shape : undefined);
    return { reply, cut: false };
  } catch (e) {
    if (unreachable(e) || isStopCut(e) || isDocumentAccessFailure(e) || (contract.ranges && isTooLong(e))) throw e;
    if (!isCutOff(e)) {
      keptFailure('reading arrival descriptions', attached.dealId, e);
      return undefined;
    }
    const { partial, text } = e as { partial?: Combined | null; text?: string };
    return { reply: partial ?? null, cut: true, text };
  }
}
