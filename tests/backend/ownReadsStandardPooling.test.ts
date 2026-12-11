// @vitest-environment node
import { StandInService } from '../../src/backend/service';
import { nodeAi } from '../../src/backend/ai';
import { pc } from './docsKit';
import { roomAtScale } from './presenceRoom';
import { memRepo } from '../adapters/memRepo';
import { docsHash, type RoundDef } from '../../src/backend/rounds';
import * as checklistDispatch from '../../src/backend/checklistDispatch';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { items } from './arrivalEvidenceKit';
import { ownChecklist } from './ownReadsKit';
import { checkLines, deal, itemsIn, Mem, val } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

function seedWideNamedRound(
  records: ReturnType<typeof roomAtScale>['records'], rows: typeof items, namedId: string,
) {
  const shared = new Mem();
  const docList = records.map(({ docId }) => docId);
  const plan: RoundDef = {
    id: 'r_wide', by: 'peer', kind: 'quick', docs: docsHash(docList), docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: rows.map(({ id, text }) => ({
      key: `item:${id}`, text, stage: 'check', reason: 'new', ...(id === rows[0].id ? { also: [namedId] } : {}),
    })),
  };
  const entry = { v: 1, at: records[0].at, pc: 'peer', n: 1, plan };
  shared.append('checks-peer-d1.jsonl', JSON.stringify(entry) + '\n');
  return shared;
}

function wideStandardService(
  records: ReturnType<typeof roomAtScale>['records'], rows: typeof items, ordered: typeof records,
) {
  const [missing, common, namedSuffix, candidateSuffix] = ordered;
  const [namedRow, candidateRow, unrelated] = rows;
  const place = (doc: (typeof records)[number]) => ({
    doc: doc.docId, page: 1, quote: `Contract ${records.indexOf(doc)}`,
  });
  const asks: { items: string[]; docs: string[] }[] = [];
  let agentReplied = false;
  const service = new StandInService((call) => {
    if (call.prompt.startsWith('Describe the document')) return JSON.stringify({ summary: 'Terms', keywords: [] });
    const turn = /This is turn ([12]) of/.exec(call.prompt);
    if (turn) {
      const group = turn[1] === '1' ? [missing, common] : [namedSuffix, candidateSuffix];
      return JSON.stringify({ tool: 'read', docs: group.map(({ rel }) => `vdr/${rel}`) });
    }
    if (call.prompt.includes('This is turn 3 of')) {
      agentReplied = true;
      const result = (id: string, suffix: typeof namedSuffix) => ({
        id, result: 'ok', where: [missing, common, suffix].map(place),
      });
      return JSON.stringify({ items: [
        result(namedRow.id, namedSuffix), result(candidateRow.id, candidateSuffix),
        { id: unrelated.id, result: 'gap' },
      ] });
    }
    const asked = itemsIn(call).map(({ tag }) => tag);
    if (asked.length && !agentReplied) {
      return JSON.stringify({ items: asked.map((id) => ({ id, result: 'more', need: 'Check supporting terms' })) });
    }
    const sent = records.filter(({ name }) => call.files.some((file) => file.name.endsWith(`__${name}`)));
    if (asked.length) asks.push({ items: asked, docs: sent.map(({ docId }) => docId).sort() });
    return JSON.stringify({ items: asked.map((id) => ({ id, result: 'ok', where: sent.slice(-1).map(place) })) });
  });
  return { service, asks, agentReplied: () => agentReplied };
}

it.each([false, true])('pools named and candidate owners in one Standard attempt (lost=%s)', async (lost) => {
  const { root, records } = roomAtScale(['Agreement.pdf', 'Permit.pdf', 'Schedule.pdf', 'License.pdf'], 4);
  const [missing, common, namedSuffix, candidateSuffix] = [...records].sort((a, b) => a.docId.localeCompare(b.docId));
  const [namedRow, candidateRow, unrelated] = items.slice(0, 3);
  const shared = seedWideNamedRound(records, [namedRow, candidateRow, unrelated], namedSuffix.docId);
  const ordered = [missing, common, namedSuffix, candidateSuffix];
  const { service, asks, agentReplied } = wideStandardService(records, [namedRow, candidateRow, unrelated], ordered);
  const { docs, keeper } = pc(root, 'office', service);
  const confirm = docs.confirmPresent;
  const reason = `${missing.name}: The file is only on another PC.`;
  let away = false;
  docs.confirmPresent = async (dealId, ids) => {
    const checked = await confirm(dealId, ids);
    if (lost && agentReplied() && ids.length === 2 && ids.includes(missing.docId) && ids.includes(common.docId)) {
      away = true;
    }
    if (!away || !ids.includes(missing.docId)) return checked;
    const present = checked.present.filter((id) => id !== missing.docId);
    return { present, missing: [{ docId: missing.docId, reason }] };
  };
  const repo = memRepo();
  const ai = nodeAi({
    docs, keeper, shared, service, repo, installId: 'office', width: 2,
    checklist: () => ownChecklist([namedRow, candidateRow, unrelated]),
    retry: { sleep: async () => {} },
  });
  const dispatch = vi.spyOn(checklistDispatch, 'dispatchChecklistRows');
  try {
    await deal(repo);
    val(await ai.checkAll({ dealId: 'd1' }));
    const first = dispatch.mock.calls.find(([input]) => input.using.some(({ rec }) => rec.docId === missing.docId));
    const owners = [candidateRow.id, namedRow.id];
    expect(first?.[0].items.map(({ id }) => id)).toEqual(owners);
    expect(asks[0]?.items).toEqual(owners);
    expect(asks.map(({ docs }) => docs)).toEqual([
      lost ? [common.docId] : [missing.docId, common.docId],
      [namedSuffix.docId], [candidateSuffix.docId],
    ]);
    const results = new Map(checkLines(shared).filter(({ item }) => item).map((line) => [line.item, line]));
    expect(results.get(namedRow.id)?.result).toBe('ok');
    expect(results.get(candidateRow.id)?.result).toBe('ok');
    if (lost) {
      expect(results.get(namedRow.id)?.why).toContain(reason);
      expect(results.get(candidateRow.id)?.why).toContain(reason);
    }
    expect(results.get(unrelated.id)?.why ?? '').not.toContain(reason);
  } finally {
    dispatch.mockRestore();
    await ai.close();
  }
});
