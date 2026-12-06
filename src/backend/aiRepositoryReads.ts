import { ListRecord, Item, firmOf, orderItems } from '../domain/checklist';
import { resultValue, type Failure, type Result } from '../domain/result';
import type { Repository } from '../ports';

export class UnreadCheckRecords extends Error {
  constructor(readonly refusal: Failure) {
    super(refusal.message);
  }
}
export function checkedRecords<T>(result: Result<T>): T {
  if (!result.ok) throw new UnreadCheckRecords(result.error);
  return result.value;
}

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
  return orderItems(items.filter((item) => !item.off), firmOf(lists)).map((item) => {
    const heads = [item.section, item.subsection].filter(Boolean).join(' / ');
    const { id, text, dealId, section, subsection } = item;
    return { id, text, ...(heads ? { heads, headings: { dealId, section, subsection } } : {}) };
  });
}
