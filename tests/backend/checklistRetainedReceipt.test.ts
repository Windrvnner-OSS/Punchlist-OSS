// @vitest-environment node
import { expect, it } from 'vitest';
import { checklistReplySettler } from '../../src/backend/checklistEvidence';
import { checklistLiveFootprint } from '../../src/backend/checklistLiveFootprint';
import { narrowChecklistPlace } from '../../src/backend/checklistReadPolicy';
import type { Seen } from '../../src/backend/ownReads';
import { doc } from './reviewKit';

it.each([true, false])('reconfirms retained cites and receipt after a correction (cited loss=%s)', async (cited) => {
  const agreement = doc(1, 'Agreement.pdf');
  const permit = doc(2, 'Permit.pdf');
  const row = { id: 'terms', text: 'Review the agreement' };
  const amendment = doc(3, 'Amendment.pdf');
  const missing = cited ? agreement : permit;
  const reason = `${missing.name}: The copy left this PC.`;
  const retained: Seen = {
    kind: 'ok', where: [{ docId: agreement.docId, doc: agreement.name, loc: 'p. 1', quote: 'Executed' }],
  };
  const readFor = new Map<string, Set<string>>();
  const footprint = checklistLiveFootprint({
    dealId: 'd1', required: () => false, ledger: () => new Map(), note: () => {},
    confirm: async (_deal, ids) => ({
      present: ids.filter((id) => id !== missing.docId),
      missing: ids.includes(missing.docId) ? [{ docId: missing.docId, reason }] : [],
    }),
  });
  const deps = {
    readFor, standard: 'standard', thorough: 'thorough', standardRoom: () => undefined,
    revalidateRetained: (id: string, reply: Seen, reads: typeof readFor) => footprint.accept(id, reply, reads),
    ask: async (...[, , , { redo }]: Parameters<Parameters<typeof checklistReplySettler>[0]['ask']>) => {
      const credit = new Set(redo ? [amendment.docId] : [agreement.docId, permit.docId]);
      readFor.set(row.id, credit);
      const reply: Seen = redo ? { kind: 'none', need: 'Signed copy' }
        : { kind: 'weak', why: 'Correct the references', beforeCorrection: retained };
      return Object.assign(new Map([[row.id, reply]]), { readFor: new Map([[row.id, credit]]) });
    },
  };
  const result = await checklistReplySettler(deps)([row], [agreement, permit, amendment], true, undefined,
    narrowChecklistPlace(new Map()));
  if (cited) {
    expect(result.get(row.id)).toMatchObject({ kind: 'weak', away: true, reason });
    expect(result.readFor?.has(row.id)).toBe(false);
    expect([...readFor.get(row.id) ?? []]).toEqual([]);
  } else {
    expect(result.get(row.id)).toEqual(retained);
    expect(result.readFor?.get(row.id)).toEqual(new Set([agreement.docId]));
    expect(readFor.get(row.id)).toEqual(new Set([agreement.docId]));
  }
});
