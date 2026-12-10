import { expect } from 'vitest';
import type { AiDocs, AiOptions } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { shownPath } from '../../src/backend/roomPath';
import { checklistWriteEvents, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { wantedChecklistDocs } from './checklistSelectionKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPlace } from './ownReadsKit';
import { checkLines, deal, doc, itemsIn, Mem, recordsIn, sentNames, setup, val, type Call } from './reviewKit';

export const permitSource = doc(3, 'Permit Conditions.pdf');

type Placement = {
  owner?: DocRecord[];
  peer?: DocRecord[];
  records?: DocRecord[];
  width?: number;
  docs?: Partial<AiDocs>;
  failures?: AiOptions['failures'];
  named?: readonly string[];
  events?: string[];
  placed?: () => void;
  reply?: (tag: string, call: Call) => object;
};

export async function runPlacement(options: Placement = {}) {
  const { owner = [license], peer = [permitSource], width = 2 } = options;
  const records = options.records ?? [...new Set([...owner, ...peer])];
  const shared = new Mem();
  const named = [...(options.named ?? [])];
  seedNamedWork(shared, records.map(({ docId }) => docId), false, named, named, []);
  if (options.events) checklistWriteEvents(shared, options.events);
  const asks: { rows: string[]; names: string[] }[] = [];
  let searches = 0;
  let nextRead = 0;
  const paths = [...new Set([...owner, ...peer])].map((record) => shownPath(record, 'Attachments'));
  const check = setup((call) => {
    const rows = itemsIn(call).map(({ tag }) => tag);
    if (call.model !== 'standard' || !rows.length) return '{}';
    asks.push({ rows, names: sentNames(call) });
    options.events?.push(`ask ${rows.join(',')}`);
    return { items: rows.map((tag) => ({
      id: tag,
      ...(options.reply?.(tag, call) ?? {
        result: 'ok', where: [quotedPlace((tag === terms.id ? owner : peer).at(-1)!.docId)],
      }),
    })) };
  }, { d1: records }, {
    docs: withEvidenceDocs({
      records: () => records, attachedRoom: () => 'Attachments', wanted: wantedChecklistDocs(records),
      ...options.docs,
    }),
    shared, width, installId: 'office', failures: options.failures,
    checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
    agent: ({ prompt }) => {
      if (prompt.includes('This is turn 1 of')) {
        searches++;
        expect(recordsIn(prompt).map(({ tag }) => tag)).toEqual(expect.arrayContaining([terms.id, permit.id]));
        nextRead = 0;
      }
      if (nextRead < paths.length) {
        const docs = paths.slice(nextRead, nextRead + width);
        nextRead += docs.length;
        return { tool: 'read', docs };
      }
      options.placed?.();
      return { items: ([[terms, owner], [permit, peer]] as const).map(([row, sources]) => ({
        id: row.id, result: 'ok',
        where: sources.map(({ docId }) => quotedPlace(docId)),
      })) };
    },
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const lines = checkLines(shared);
    return { asks, searches, ownerLines: lines.filter(({ item }) => item === terms.id),
      peerLines: lines.filter(({ item }) => item === permit.id) };
  } finally {
    await check.ai.close();
  }
}
