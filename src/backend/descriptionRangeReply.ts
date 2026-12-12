import { list, isObject } from './lenient';

/** #2248: A description revision may update just the document it requested. */
export function keepCombinedReply(reply: Record<string, unknown>, earlier: Record<string, unknown>) {
  const descriptions = new Map<unknown, unknown>();
  for (const row of [...list(earlier.descriptions), ...list(reply.descriptions)]) {
    if (isObject(row) && typeof row.docId === 'string') descriptions.set(row.docId, row);
  }
  return { ...earlier, ...reply, descriptions: [...descriptions.values()] };
}
