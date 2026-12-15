import { describe, expect, it } from 'vitest';
import { fitModelCitations } from '../../src/backend/fitModelCitations';
import { fitMemoRisk } from '../../src/backend/memoRiskCitations';
import { pageWorkbook } from '../../src/backend/modelWorkbook';
import { read } from '../../src/backend/reportRead';
import { kit } from './reportsFixtures';
import { confirming } from '../../src/backend/quoteCheck';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { Mem } from '../adapters/memRepo';
import { ask, deal, doc, finding, isFirstTurn, isTurn, searchFor, setup, val } from './aiKit';
import { agentReads, isAgentAsk, itemsIn } from './reviewKit';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';

const rec = doc(1, 'Model.xlsx', { summary: 'Loan terms' });
const records = { d1: [rec] };
const sheets = [{ name: 'Rates', grid: [['Rate'], ['Fixed']] }, { name: 'Other', grid: [['Value']] }];
const bytes = modelWorkbookFixture(sheets);
const source = { doc: rec.docId, sheet: 'Rates', cell: 'A2', quote: 'Fixed' };
const sources = [
  { ...source, cell: 'A999' }, { ...source, sheet: 'Missing' }, { ...source, cell: 'B2' }, source,
];
const text = [[{ sentence: 'The rate is fixed.', cites: [1, 2, 3, 4] }]];
const fitSources = fitModelCitations({
  records: () => [rec], where: (record) => record.name, cleanOf: () => new Map(), reportInvalid: () => {},
});

async function workbookRun(limit: number, standard = false) {
  const agent = agentReads(records, () => standard ? 'finding' : undefined);
  const service = Object.assign(new StandInService(), {
    prepareWorkbook: async () => pageWorkbook({ sheets, comments: [] }, limit),
  });
  Object.assign(service, { converse: undefined });
  service.script = (call) => {
    if (isAgentAsk(call)) {
      const answer = agent(call) as { items?: { where: typeof sources }[] };
      for (const item of answer.items ?? []) item.where = sources;
      return JSON.stringify(answer);
    }
    if (isTurn(call)) return JSON.stringify(isFirstTurn(call) ? searchFor('Model') : { text, sources });
    const items = itemsIn(call);
    if (items.length) return JSON.stringify({
      items: items.map(({ tag }) => ({ id: tag, result: 'ok', where: sources })),
    });
    return JSON.stringify({ status: 'found', text, body: text, sources });
  };
  const result = setup(() => ({}), records, {
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0 }),
    wanted: async () => [{ docId: rec.docId, name: rec.name, read: () => bytes }],
    pageText: async (_, _id, loc) => loc === 'Rates!A2' ? 'Fixed' : null,
    checklist: () => ({ broad: [{ id: 'c1', text: 'Check the rate' }], product: [], sector: [] }),
  });
  service.converse = StandInService.prototype.converse;
  await deal(result.repo);
  return result;
}

describe.each([['whole', 3], ['paged', 2]] as const)('%s workbook citations', (_, limit) => {
  const workbook = val(pageWorkbook({ sheets, comments: [] }, limit));
  const sent = [{ dealId: 'd1', rec, workbook }];

  it('keeps only the real cell and renumbers it', () => {
    const fitted = fitSources('Rate [^4]', sources, sent);
    expect(fitted.sources.map(({ loc }) => loc)).toEqual(['Rates!A2']);
    expect(fitted.unplaced).toEqual([1, 2, 3]);
    expect(fitted.text).toBe('Rate [^1]');
  });

  it('keeps only the real cell on a report finding', async () => {
    const issue = { title: 'Rate', body: text, sources };
    const { k, findings } = kit([rec], { answer: () => ({ advisor: 'Engineer', issues: [issue] }) });
    const send = k.send;
    k.send = async (...args) => ({ ...(await send(...args))!, sent });
    k.fit = confirming(fitSources);
    await read(k, rec, [], true);
    const places = [...findings.values()].flatMap(({ issue }) => issue?.sources.map(({ loc }) => loc) ?? []);
    expect(places).toEqual(['Rates!A2']);
  });

  it('keeps only the real cell in a memo risk', async () => {
    const reply = { paragraphs: text, sources };
    const group = { title: 'Rate', findings: [] };
    const risk = await fitMemoRisk(group, { reply, sent }, new Set(), confirming(fitSources), () => {});
    expect(risk.sources?.map(({ loc }) => loc)).toEqual(['Rates!A2']);
  });

  it('keeps only the real cell in a chat answer', async () => {
    const { ai } = await workbookRun(limit);
    const answer = val(await ai.answer(ask('Check the rate')));
    expect(answer.sources.map(({ loc }) => loc)).toEqual(['Rates!A2']);
  });

  it.each([true, false])('keeps only the real checklist source (standard %s)', async (standard) => {
    const { ai } = await workbookRun(limit, standard);
    val(await ai.firstPass('d1'));
    const [item] = val(await ai.checklist('d1'));
    expect(item.sources?.map(({ loc }) => loc)).toEqual(['Rates!A2']);
  });

  it('keeps only the real cell when reassessing a finding', async () => {
    const { ai, repo } = await workbookRun(limit);
    await finding(repo, 'f_1', 'Rate', { sources: [{ doc: rec.name, docId: rec.docId, loc: 'Rates!A1' }] });
    const answer = val(await ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    expect(answer.sources.map(({ loc }) => loc)).toEqual(['Rates!A2']);
  });

  it('keeps only the real cell in a draft', async () => {
    const { ai } = await workbookRun(limit);
    const draft = val(await ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: 'Rate?' }));
    expect(draft.sources.map(({ loc }) => loc)).toEqual(['Rates!A2']);
  });
});

describe('a cited page range', () => {
  const paged = { dealId: 'd1', rec: doc(2, 'Agreement.pdf', { pages: 5 }) };
  const cite = (page: string) => [{ doc: paged.rec.docId, page, quote: 'Fixed' }];

  it('is kept as the range, and dropped when it runs past the last page or backwards', () => {
    expect(fitSources('Rate [^1]', cite('pp. 2-4'), [paged]).sources.map(({ loc }) => loc)).toEqual(['p. 2-4']);
    expect(fitSources('Rate [^1]', cite('4-6'), [paged]).sources).toEqual([]);
    expect(fitSources('Rate [^1]', cite('4-2'), [paged]).sources).toEqual([]);
  });
});
