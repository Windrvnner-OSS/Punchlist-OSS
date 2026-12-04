import type { DocRecord, Stated } from './documents';
import type { Family } from './families';
import { isObject } from './lenient';

/** Keep each family together at its highest-ranked hit, in the ranking's existing order (#1802). */
export function keepFamiliesTogether(found: readonly Family[], order: DocRecord[]): DocRecord[] {
  const familyOf = new Map(found.flatMap((family) => family.drafts.map(({ docId }) => [docId, family] as const)));
  const grouped = new Map<Family, DocRecord[]>();
  const output: DocRecord[][] = [];
  for (const doc of order) {
    const family = familyOf.get(doc.docId);
    if (!family) {
      output.push([doc]);
      continue;
    }
    let group = grouped.get(family);
    if (!group) {
      group = [];
      grouped.set(family, group);
      output.push(group);
    }
    group.push(doc);
  }
  return output.flat();
}

/** An in-document clue as written by the model, without interpretation (#1799). */
function statedClue(value: unknown): Stated | undefined {
  if (!isObject(value) || typeof value.page !== 'number' || typeof value.quote !== 'string') return undefined;
  return value.quote.trim() ? { page: value.page, quote: value.quote } : undefined;
}

/** The version and date a description reply quotes from the document itself; undefined when it quotes neither (#1799). */
export function statedOf(reply: { version?: unknown; date?: unknown }): { version?: Stated; date?: Stated } | undefined {
  const version = statedClue(reply.version);
  const date = statedClue(reply.date);
  if (!version && !date) return undefined;
  return { ...(version ? { version } : {}), ...(date ? { date } : {}) };
}
