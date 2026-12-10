import { memoryText, PARTIES_TOPIC } from '../domain/dealMemory';
import { DealMemory, type Deal, type Question } from '../domain/model';
import { ListRecord, Item, firmOf, orderItems } from '../domain/checklist';
import { ok, resultValue, type Failure, type Result } from '../domain/result';
import type { Repository } from '../ports';

export class UnreadCheckRecords extends Error {
  constructor(readonly refusal: Failure, options?: ErrorOptions) {
    // #457: a failure rebuilt as an exception must still report the original read error.
    const cause = options?.cause ?? ('cause' in refusal ? refusal.cause : undefined);
    super(refusal.message, { cause });
  }
}
export function checkedRecords<T>(result: Result<T>): T {
  if (!result.ok) throw new UnreadCheckRecords(result.error);
  return result.value;
}

/** an item's section and subsection headings as one line, "Section / Subsection"; empty when it has neither */
export const headsOf = (item: { heads?: string; section?: string; subsection?: string }): string =>
  item.heads || [item.section, item.subsection].filter(Boolean).join(' / ');

/** an item's words as the model is shown them, headings first: what the party scope checks read the subject from */
export const itemWords = (item: { text: string; heads?: string; section?: string; subsection?: string }): string => {
  const heads = headsOf(item);
  return heads ? `${heads}: ${item.text}` : item.text;
};

/**
 * The deal's own items, when it has any (linking design, section 5): those not turned off, in the order of the firm's
 * list. Null for a deal with none, which is then checked against the checklist the backend was given, as before.
 */
export async function readDealItems(repo: Repository, dealId: string) {
  const own = resultValue(await repo.list('item', dealId));
  if (!own.length) return null;
  const firm = resultValue(await repo.list('firmList'));
  const lists = firm.flatMap((row) => {
    const parsed = ListRecord.safeParse({ ...(row.envelope.data as object), rev: row.rev });
    return parsed.success ? [parsed.data] : [];
  });
  const items = own.flatMap((row) => {
    const parsed = Item.safeParse({ ...(row.envelope.data as object), rev: row.rev });
    return parsed.success ? [parsed.data] : [];
  });
  return orderItems(items.filter((item) => item.dealId === dealId && !item.off), firmOf(lists)).map((item) => {
    const { id, text, section, subsection } = item;
    const heads = headsOf({ section, subsection });
    return { id, text, section, subsection, ...(heads ? { heads } : {}) };
  });
}

export type DealAbout = Partial<Pick<Deal, 'name' | 'product' | 'sector'>>;
export type DealContext = { about: DealAbout & Record<string, unknown>; parties: string };

/** Read the deal header and its parties from the same stored version. */
export async function readDealContext(repo: Repository, dealId: string): Promise<Result<DealContext | null>> {
  const result = await repo.get('deal', dealId);
  if (!result.ok) return result;
  const about = result.value?.envelope.data as DealContext['about'] | undefined;
  if (!about) return ok(null);
  const memory = DealMemory.default([]).parse(about.memory);
  return ok({ about, parties: memoryText({ memory }, PARTIES_TOPIC) });
}

/** a response already given on the deal, to a question that reads like the one being drafted for */
type AlikeQuestion = Pick<Question, 'id'> & Partial<Pick<Question,
  'n' | 'text' | 'response' | 'askedBy' | 'status' | 'provenance'>>;
export type Reusable = AlikeQuestion & Required<Pick<Question, 'n' | 'text' | 'response'>>;
/** the questions a draft may reuse: others a person marked Answered or Closed, each with its response */
export async function answeredBeforeDraft(repo: Repository, dealId: string, questionId: string): Promise<Reusable[]> {
  const rows = resultValue(await (repo.draftAnswerCandidates?.(dealId) ?? repo.list('question', dealId)));
  const questions = rows.map((row) => row.envelope.data as AlikeQuestion);
  return questions.filter((q): q is Reusable =>
    q.id !== questionId && !!q.text?.trim() && !!q.response?.trim() && typeof q.n === 'number'
    && (q.status === 'answered' || q.status === 'closed'));
}
