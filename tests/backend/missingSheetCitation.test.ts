// @vitest-environment node
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { pageWorkbook } from '../../src/backend/modelWorkbook';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { Mem } from '../adapters/memRepo';
import { ask, deal, doc, finding, isFirstTurn, isTurn, searchFor, setup, val } from './aiKit';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import { agentReads, isAgentAsk, itemsIn } from './reviewKit';
import { idOf, indexAll, pc, put, tmp, val as docVal } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const sheets = [{ name: 'Sheet1', grid: [['Scenario', 'Ratio'], ['Base', '1.20']] }];
const csvBytes = new TextEncoder().encode('Scenario,Ratio\nBase,1.20\n');
const xlsxBytes = modelWorkbookFixture(sheets);
const missing = [{ doc: 'DOC', sheet: 'MissingSheet', cell: 'B2', quote: '1.20' }];
const real = [{ doc: 'DOC', sheet: 'Sheet1', cell: 'B2', quote: '1.20' }];
const text = [[{ sentence: 'The ratio is 1.50.', cites: [1] }]];

async function run(cited: typeof missing, project: boolean, standard = false) {
  const rec = doc(1, project ? 'Debt.xlsx' : 'Debt.csv', { summary: 'Debt coverage' });
  const records = { d1: [rec] };
  const bytes = project ? xlsxBytes : csvBytes;
  const where = cited.map((c) => ({ ...c, doc: rec.docId }));
  const agent = agentReads(records, () => standard ? 'finding' : undefined);
  const service = Object.assign(new StandInService(), project ? {
    prepareWorkbook: async () => pageWorkbook({ sheets, comments: [] }, 1000),
  } : {});
  Object.assign(service, { converse: undefined });
  service.script = (call) => {
    if (isAgentAsk(call)) {
      const answer = agent(call) as { items?: { where: typeof where }[] };
      for (const item of answer.items ?? []) item.where = where;
      return JSON.stringify(answer);
    }
    if (isTurn(call)) return JSON.stringify(isFirstTurn(call) ? searchFor('Debt') : { text, sources: where });
    const items = itemsIn(call);
    if (items.length) return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where })) });
    return JSON.stringify({ status: 'found', text, body: text, sources: where });
  };
  const result = setup(() => ({}), records, {
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async () => [{ docId: rec.docId, name: rec.name, read: () => bytes }],
    pageText: async (_d, _id, loc) => loc === 'Sheet1!B2' ? '1.20' : null,
    checklist: () => ({ broad: [{ id: 'c1', text: 'Debt coverage ratio is at least 1.50' }], product: [], sector: [] }),
  });
  service.converse = StandInService.prototype.converse;
  await deal(result.repo);
  return { ...result, rec };
}

const kinds = [['xlsx with projected sheets', true], ['CSV sent as plain text', false]] as const;

describe.each(kinds)('%s', (_, project) => {
  it.each([true, false])('control: a real Sheet1!B2 citation is kept (standard %s)', async (standard) => {
    const { ai } = await run(real, project, standard);
    val(await ai.firstPass('d1'));
    const [item] = val(await ai.checklist('d1'));
    // if this control found nothing the missing-sheet cases below would pass for the wrong reason
    expect(item.sources?.map(({ loc }) => loc)).toEqual(['Sheet1!B2']);
  });

  it.each([true, false])('#42 checklist: MissingSheet!B2 is not a Satisfied source (standard %s)', async (standard) => {
    const { ai } = await run(missing, project, standard);
    val(await ai.firstPass('d1'));
    const [item] = val(await ai.checklist('d1'));
    expect(item.sources?.map(({ loc }) => loc) ?? []).toEqual([]);
    expect(item.result).not.toBe('satisfied');
  });

  it('#114 chat answer does not keep MissingSheet!B2', async () => {
    const { ai } = await run(missing, project);
    const answer = val(await ai.answer(ask('Debt coverage ratio')));
    expect(answer.sources.map(({ loc }) => loc)).toEqual([]);
  });

  it('#114 finding reassessment does not keep MissingSheet!B2', async () => {
    const { ai, repo, rec } = await run(missing, project);
    await finding(repo, 'f_1', 'Ratio', { sources: [{ doc: 'Debt', docId: rec.docId, loc: 'Sheet1!A1' }] });
    const answer = await ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    // a refusal to save an unsupported citation is also correct; keeping the citation is not
    expect(answer.ok ? answer.value.sources.map(({ loc }) => loc) : []).toEqual([]);
  });
});

describe('#42/#114 opening a citation of a missing tab (docs.page on an indexed CSV)', () => {
  it('reports the sheet unavailable instead of showing Sheet1', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    const csv = 'Scenario,Ratio\nBase,1.20\n';
    put(vdr, 'Debt.csv', csv);
    const a = pc(root, 'office');
    await indexAll(a, vdr);
    const ref = { doc: 'Debt.csv', docId: idOf(csv) };
    const ok = docVal(await a.docs.page('d1', ref, 'Sheet1!B2'));
    expect(ok).toMatchObject({ kind: 'sheet', cell: 'B2' });
    const result = await a.docs.page('d1', ref, 'MissingSheet!B2');
    expect(result.ok ? `opened ${JSON.stringify(result.value).slice(0, 200)}` : 'refused').toBe('refused');
  });
});
