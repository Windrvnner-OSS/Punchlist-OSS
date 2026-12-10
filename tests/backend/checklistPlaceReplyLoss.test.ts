// @vitest-environment node
import { expect, it } from 'vitest';
import { ATTACHED } from '../../src/backend/roomPath';
import { withEvidenceDocs } from './evidenceDocsKit';
import { agentReads, checkLines, deal, doc, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { quotedPlace } from './ownReadsKit';

it.each(['attachment', 'optional'])('keeps surviving Standard support after in-flight %s loss', async (kind) => {
  const survivor = doc(1, 'Agreement.pdf');
  const departing = doc(2, 'Amendment.pdf', { folder: kind === 'attachment' ? ATTACHED : 'vdr' });
  const records = [survivor, departing];
  const item = { id: 'terms', text: 'Confirm the agreement terms' };
  const shared = new Mem();
  const reason = 'Amendment.pdf: The pages could not be read.';
  let lost = false;
  const docs = withEvidenceDocs({
    records: () => records,
    attachedRoom: () => 'Attachments',
    wanted: async (_dealId: string, ids: string[]) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ name, docId }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      const missing = lost && ids.includes(departing.docId) ? [{ docId: departing.docId, reason }] : [];
      return { present: ids.filter((id) => !missing.some(({ docId }) => docId === id)), missing };
    },
  });
  const usual = agentReads({ d1: records });
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    expect(call.model).toBe('standard');
    expect(sentNames(call)).toEqual(['Agreement.pdf', 'Amendment.pdf']);
    lost = true;
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(survivor.docId)] })) };
  }, { d1: records }, {
    agent: (call) => {
      const reply = usual(call);
      return kind === 'attachment' && call.prompt.includes('This is turn 1 of')
        ? { tool: 'read', docs: ['vdr/Agreement.pdf', 'Attachments/Amendment.pdf'] } : reply;
    },
    docs, shared, width: 2, installId: 'pc',
    checklist: () => ({ broad: [item], product: [], sector: [] }),
  });
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.agentCalls.length).toBeGreaterThan(0);
    expect(check.calls.filter((call) => itemsIn(call).length)).toHaveLength(1);
    const line = checkLines(shared).filter(({ item: id }) => id === item.id).at(-1);
    expect(line).toMatchObject({
      result: 'ok', docs: [survivor.docId], where: [{ docId: survivor.docId }],
    });
    expect(line?.where).toHaveLength(1);
    expect((line?.why ?? '').split(reason)).toHaveLength(2);
  } finally {
    await check.ai.close();
  }
});
