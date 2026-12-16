// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { memRepo } from '../adapters/memRepo';
import { CitationModel as StandInService } from './citationModel';
import { keepLines, pc, pdf, put, val } from './docsKit';
import { agentFinds, deal, finding, isAgentAsk, itemsIn, recordsIn } from './reviewKit';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { ok } from '../../src/domain/result';
import { roomAtScale } from './presenceRoom';
import { processTimeout } from '../deadlines';
import { markedAgainst, storedOutcome } from './comparisonFixture';

it('does not reuse a stored file deleted after preparation, but still sends the remaining file', async () => {
  const { room, office, records: [removed, kept] } = roomAtScale();
  const ids = [removed.docId, kept.docId];
  const first = await office.keeper.ensure(await office.docs.wanted('d1', ids));
  expect(Object.keys(first)).toEqual(ids);
  const prepared = await office.docs.wanted('d1', ids);
  fs.unlinkSync(path.join(room, removed.name));
  expect(await office.keeper.ensure(prepared)).toEqual({ [kept.docId]: first[kept.docId] });
}, processTimeout);

it('does not rank documents seen only by another PC, even when their keywords match', async () => {
  const { root, office } = roomAtScale();
  const home = pc(root, 'home');
  const ai = nodeAi({ docs: home.docs, keeper: home.keeper, service: home.svc, repo: memRepo() });
  expect(office.docs.records('d1')).toHaveLength(2_000);
  expect(val(await ai.rankDocuments!('d1', 'contract')).items).toEqual([]);
}, processTimeout);

it('rejects a new citation to a file deleted during the model call', async () => {
  const { room, records: [removed, kept], root } = roomAtScale();
  const svc = new StandInService((call) => {
    if (!call.system?.includes('You work in turns')) return '{}';
    fs.rmSync(path.join(room, removed.name), { force: true });
    return JSON.stringify({
      text: 'Contract 0 [^1]. Contract 1 [^2].',
      sources: [
        { doc: removed.docId, page: 1, quote: 'Contract 0' },
        { doc: kept.docId, page: 1, quote: 'Contract 1' },
      ],
    });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1 });
  const attachments = [removed, kept].map(({ name, docId }) => ({ doc: name, docId }));
  const answer = val(await ai.answer({
    dealId: 'd1', message: 'Read both contracts', history: [], model: 'standard', attachments,
  }));
  expect(answer.sources.map((source) => source.docId)).toEqual([kept.docId]);
  expect(answer.research?.steps).toContainEqual(expect.objectContaining({
    text: expect.stringContaining(removed.name), result: 'Citation not accepted',
  }));
}, processTimeout);

it('checks attachments again on a model retry without dropping the surviving file', async () => {
  const { room, records: [removed, kept], root } = roomAtScale();
  const batches: string[][] = [];
  const svc = new StandInService((call) => {
    if (!call.system?.includes('You work in turns')) return '{}';
    batches.push(call.files.map(({ name }) => name.split('__')[1]));
    if (batches.length === 1) {
      fs.unlinkSync(path.join(room, removed.name));
      return '';
    }
    return JSON.stringify({ text: 'Finished', sources: [] });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1 });
  const attachments = [removed, kept].map(({ name, docId }) => ({ doc: name, docId }));
  val(await ai.answer({
    dealId: 'd1', message: 'Read both contracts', history: [], model: 'standard', attachments,
  }));
  expect(batches).toEqual([[removed.name, kept.name], [kept.name]]);
}, processTimeout);

it('withholds a comparison whose revised draft is gone without substituting another draft', async () => {
  const names = ['Agreement v1.pdf', 'Agreement v2.pdf', 'Agreement Blackline.pdf'];
  const { room, records: [removed, kept, blackline], root } = roomAtScale(names);
  fs.unlinkSync(path.join(room, removed.name));
  const prompts: string[] = [];
  const svc = new StandInService((call) => {
    if (!call.system?.includes('You work in turns')) return '{}';
    prompts.push(call.prompt);
    return JSON.stringify({ text: 'Reviewed the agreement', sources: [] });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  docs.describe('d1', blackline.docId, { summary: 'Marked changes', keywords: [] });
  const outcome = storedOutcome([removed, kept, { ...blackline, ...markedAgainst(removed, kept) }]);
  const records = docs.records.bind(docs);
  const ai = nodeAi({
    docs: {
      ...docs, familyView: (id) => ({ ...docs.familyView(id), projected: [outcome] }),
      records: (dealId) => records(dealId).filter(({ docId }) => docId !== removed.docId),
      goneRecords: () => [removed],
    },
    keeper, service: svc, repo: memRepo(), turns: 1,
  });
  val(await ai.answer({
    dealId: 'd1', message: 'Review the agreement', history: [], model: 'standard',
    attachments: [{ doc: blackline.name, docId: blackline.docId }],
  }));
  expect(prompts[0]).toContain('Unavailable clean draft:');
  expect(prompts[0]).toContain(removed.name);
  expect(prompts[0]).not.toContain(kept.name);
  expect(prompts[0]).not.toContain(`${blackline.docId}: vdr/`);
}, processTimeout);

it('omits a file deleted during upload preparation and still reads the other attachment', async () => {
  const { room, records: [removed, kept], root } = roomAtScale();
  const svc = new StandInService(() => JSON.stringify({ text: 'Reviewed the contracts', sources: [] }));
  (svc as { converse?: unknown }).converse = undefined;
  const upload = svc.upload.bind(svc);
  svc.upload = async (file) => {
    const uploaded = await upload(file);
    if (file.name.endsWith(kept.name)) fs.rmSync(path.join(room, removed.name), { force: true });
    return uploaded;
  };
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1 });
  const attachments = [removed, kept].map(({ name, docId }) => ({ doc: name, docId }));
  val(await ai.answer({
    dealId: 'd1', message: 'Read both contracts', history: [], model: 'standard', attachments,
  }));
  const call = svc.calls.find(({ system }) => system?.includes('You work in turns'));
  expect(call?.files?.map((id) => svc.files.get(id)?.name.split('__')[1])).toEqual([kept.name]);
}, processTimeout);

it('converts verified bytes for a quote even if the original is replaced before the converter reads it', async () => {
  const { root, room, records: [record] } = roomAtScale(['Terms.odt']);
  const original = path.join(room, record.name);
  const convert = Object.assign(async (file: string, folder: string, name: string) => {
    fs.writeFileSync(original, pdf('Replacement terms'));
    return put(folder, name, fs.readFileSync(file));
  }, { id: 'stand-in' });
  const { docs } = pc(root, 'office', undefined, { convert });
  expect(await docs.pageText!('d1', record.docId, 'p. 1')).toContain('Contract 0');
}, processTimeout);

it('does not reuse cached quote text after deletion', async () => {
  const { room, office, records: [record] } = roomAtScale();
  expect(await office.docs.pageText!('d1', record.docId, 'p. 1')).toContain('Contract 0');
  fs.unlinkSync(path.join(room, record.name));
  expect(await office.docs.pageText!('d1', record.docId, 'p. 1')).toBeNull();
}, processTimeout);

it('does not describe a queued file that goes away after preparation', async () => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const svc = new StandInService(() => JSON.stringify({ summary: 'Contract terms.', keywords: ['terms'] }));
  const models = svc.models.bind(svc);
  svc.models = async () => {
    fs.rmSync(path.join(room, removed.name), { force: true });
    return models();
  };
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), retry: { sleep: async () => {} } });
  ai.describeSoon('d1', [removed.docId, kept.docId]);
  await ai.described('d1');
  const described = svc.calls.filter(({ prompt }) => prompt.startsWith('Describe the document'));
  expect(described.map(({ prompt }) => prompt.split('\n')[0])).toEqual([`Describe the document ${kept.name}.`]);
  expect(docs.records('d1').find(({ docId }) => docId === kept.docId)?.summary).toBe('Contract terms.');
}, processTimeout);

it.each(['draft', 'memo'] as const)('%s skips a document deleted after the search agent chose it', async (kind) => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const search = agentFinds({ d1: [removed, kept] }, [[removed, kept]]);
  const used: string[][] = [];
  const svc = new StandInService((call) => {
    if (call.prompt.includes('Find the documents that answer the request below')) {
      if (call.files.length) fs.rmSync(path.join(room, removed.name), { force: true });
      return JSON.stringify(search(call));
    }
    if (call.prompt.startsWith('Describe the document')) return '{}';
    if (call.files.length) used.push(call.files.map(({ name }) => name.split('__')[1]));
    return JSON.stringify(kind === 'draft' ? { status: 'none' } : { paragraphs: ['The contract is in the room.'] });
  });
  const converse = svc.converse;
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({ docs, keeper, service: svc, repo, retry: { sleep: async () => {} } });
  svc.converse = converse;
  if (kind === 'draft') {
    val(await ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the scope of the contract?' }));
  } else {
    val(await ai.memo!('d1'));
  }
  expect(used).toEqual([[kept.name]]);
}, processTimeout);

it('does not correct a reply in a kept conversation that still holds a now-deleted file', async () => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const calls: { conversation?: string; names: string[] }[] = [];
  const svc = new StandInService((call) => {
    if (!call.conversation) return '{}';
    calls.push({ conversation: call.conversation, names: call.files.map(({ name }) => name.split('__')[1]) });
    if (calls.length === 1) {
      fs.unlinkSync(path.join(room, removed.name));
      return 'Not a JSON reply';
    }
    return JSON.stringify({ text: 'Reviewed the remaining file', sources: [] });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1, toolCalls: 'inline' });
  const attachments = [removed, kept].map(({ name, docId }) => ({ doc: name, docId }));
  val(await ai.answer({
    dealId: 'd1', message: 'Read both contracts', history: [], model: 'standard', attachments,
  }));
  expect(calls.map(({ names }) => names)).toEqual([[removed.name, kept.name], [kept.name]]);
  expect(calls[0].conversation).not.toBe(calls[1].conversation);
}, processTimeout);

it('trims a provider copy only after the document has gone from every known scope', async () => {
  const dealId = 'd_00000000000000000000000000';
  const other = 'd_00000000000000000000000001';
  const { root, room, office, records: [record] } = roomAtScale();
  fs.rmSync(path.join(root, 'shared', 'docs-office-d1.jsonl'));
  keepLines(root, [record], dealId);
  keepLines(root, [record], other);
  const ids = await office.keeper.ensure(await office.docs.wanted(dealId, [record.docId]));
  expect(ids[record.docId]).toBeDefined();
  fs.unlinkSync(path.join(room, record.name));
  const left = {
    v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: record.docId,
    left: { folder: room, rel: record.rel },
  };
  keepLines(root, [record, left], dealId);
  await office.docs.trimModelStore();
  expect(office.svc.removed).toEqual([]);
  keepLines(root, [record, left], other);
  await office.docs.trimModelStore();
  expect(office.svc.removed).toEqual([ids[record.docId]]);
}, processTimeout);

it('does not validate a PDF quote from replacement bytes found after locate', async () => {
  const { room, office, records: [record] } = roomAtScale();
  const original = path.join(room, record.name);
  const replacement = put(room, 'Replacement.pdf', pdf('Different contract'));
  const stat = fs.statSync.bind(fs);
  let originalStats = 0;
  const swap = vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike) => {
    const result = stat(file);
    if (file === original && ++originalStats === 2) fs.renameSync(replacement, original);
    return result;
  }) as typeof fs.statSync);
  try {
    await expect(office.docs.pageText!('d1', record.docId, 'p. 1')).rejects.toThrow(/Reading indexed bytes/);
    expect(originalStats).toBeGreaterThanOrEqual(2);
  } finally {
    swap.mockRestore();
  }
}, processTimeout);

it.each([false, true])('drops an earlier source and its kept context after removal (indexed: %s)', async (indexed) => {
  const { root, room, records: [removed, kept] } = roomAtScale([], 2);
  const svc = new StandInService((call) => {
    if (!call.conversation) return '{}';
    return JSON.stringify({
      text: 'Contract 0 [^1]. Contract 1 [^2].',
      sources: [
        { doc: removed.docId, page: 1, quote: 'Contract 0' },
        { doc: kept.docId, page: 1, quote: 'Contract 1' },
      ],
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1, toolCalls: 'inline' });
  const question = { dealId: 'd1', history: [], model: 'standard' };
  const attachments = [removed, kept].map(({ name, docId }) => ({ doc: name, docId }));
  const first = val(await ai.answer({ ...question, message: 'Read both contracts', attachments }));
  expect(first.sources.map(({ docId }) => docId)).toEqual([removed.docId, kept.docId]);
  fs.unlinkSync(path.join(room, removed.name));
  if (indexed) {
    keepLines(root, [removed, kept, {
      v: 1, pc: 'office', at: '2026-11-01T01:00:00.000Z', docId: removed.docId,
      left: { folder: room, rel: removed.rel },
    }]);
    expect(docs.records('d1').map(({ docId }) => docId)).not.toContain(removed.docId);
  }
  const next = val(await ai.answer({ ...question, message: 'Confirm those sources', thread: first.thread }));
  expect(next.sources.map(({ docId }) => docId)).toEqual([kept.docId]);
  expect(next.thread?.id).not.toBe(first.thread?.id);
}, processTimeout);

it('does not read or cite a report removed after the report-sort call', async () => {
  const names = ['Geotechnical Advisor Report.pdf', 'Insurance Advisor Report.pdf'];
  const { root, room, records: [removed, kept] } = roomAtScale(names);
  const svc = new StandInService(() => JSON.stringify({ items: [] }));
  const reported: string[] = [];
  svc.reports = (call) => {
    if (call.prompt.startsWith('These are files in the data room')) {
      const reports = [removed, kept].filter(({ docId }) => call.prompt.includes(docId)).map(({ docId }) => docId);
      if (reports.includes(removed.docId)) fs.rmSync(path.join(room, removed.name), { force: true });
      return JSON.stringify({ reports, unsure: [] });
    }
    for (const file of call.files) reported.push(file.name.split('__')[1]);
    return JSON.stringify({ advisor: 'Insurance advisor', issues: [] });
  };
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  for (const record of [removed, kept]) {
    docs.describe('d1', record.docId, { summary: 'Advisor report', keywords: [] });
  }
  const repo = memRepo();
  await deal(repo);
  const evidence = { ...docs, describe: undefined };
  const ai = nodeAi({
    docs: evidence, keeper, shared, service: svc, repo, retry: { sleep: async () => {} },
  });
  val(await ai.firstPass('d1'));
  await ai.settled();
  expect(reported).toContain(kept.name);
  expect(reported).not.toContain(removed.name);
}, processTimeout);

it('hides remote-only meaning hits and unembedded tail entries without erasing their ranking data', async () => {
  const { root, room, office, records } = roomAtScale();
  const [scored, tail, local] = records;
  const bytes = [scored, tail].map(({ name }) => fs.readFileSync(path.join(room, name)));
  for (const { name } of [scored, tail]) fs.unlinkSync(path.join(room, name));
  keepLines(root, [{ ...scored, pc: 'remote' }, { ...tail, pc: 'remote' }, ...records.slice(2)]);
  const scores = new Map([[scored.docId, 1], [local.docId, 0.5]]);
  const meaning: MeaningSearch = {
    async needs() { return false; },
    async missing() { return []; },
    async put() {},
    async cover() {},
    async endIngestion() {},
    async close() {},
    async scoreCandidatePairs() {
      throw new Error('Unexpected meaning pair scoring');
    },
    async rank(_dealId, _query, ids) {
      const ranked = new Map([...scores].filter(([id]) => ids.includes(id)));
      return {
        result: ok(ranked),
        status: { serving: 'small', indexed: ranked.size, total: ids.length, unembedded: ids.length - ranked.size },
      };
    },
  };
  const ai = nodeAi({ docs: office.docs, keeper: office.keeper, service: office.svc, repo: memRepo(), meaning });
  const before = val(await ai.rankDocuments!('d1', 'contract'));
  expect(before.items).toHaveLength(1_998);
  expect(before.items[0].docId).toBe(local.docId);
  expect(before.items.some(({ docId }) => docId === scored.docId || docId === tail.docId)).toBe(false);
  for (const [index, { name }] of [scored, tail].entries()) put(room, name, bytes[index]);
  const updated = [scored, tail].map((record) => ({ ...record, at: '2026-11-01T01:00:00.000Z' }));
  keepLines(root, [{ ...scored, pc: 'remote' }, { ...tail, pc: 'remote' }, ...records.slice(2), ...updated]);
  const after = val(await ai.rankDocuments!('d1', 'contract'));
  expect(after.items).toHaveLength(2_000);
  expect(after.items[0].docId).toBe(scored.docId);
  expect(after.items.some(({ docId }) => docId === tail.docId)).toBe(true);
}, processTimeout);

it('does not reuse a stored file deleted while another file is being uploaded', async () => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const svc = new StandInService();
  const { docs, keeper } = pc(root, 'office', svc);
  const loaded = await keeper.ensure(await docs.wanted('d1', [removed.docId]));
  expect(loaded[removed.docId]).toBeDefined();
  const upload = svc.upload.bind(svc);
  svc.upload = async (file) => {
    fs.unlinkSync(path.join(room, removed.name));
    return upload(file);
  };
  const mixed = await keeper.ensure(await docs.wanted('d1', [removed.docId, kept.docId]));
  expect(Object.keys(mixed)).toEqual([kept.docId]);
}, processTimeout);

it('settles a checklist item only on the source still present when the reply arrives', async () => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const svc = new StandInService((call) => {
    if (call.prompt.startsWith('Describe the document')) return '{}';
    if (call.prompt.includes('This is turn 1 of')) {
      return JSON.stringify({ tool: 'read', docs: [removed, kept].map(({ name }) => `vdr/${name}`) });
    }
    const has = (docId: string) => call.files.some(({ name }) => name.startsWith(docId));
    if (has(removed.docId)) fs.rmSync(path.join(room, removed.name), { force: true });
    const where = [removed, kept].flatMap(({ docId }, index) =>
      has(docId) ? [{ doc: docId, page: 1, quote: `Contract ${index}` }] : []);
    const items = isAgentAsk(call) ? recordsIn(call.prompt).filter(({ tag }) => tag === 'c1') : itemsIn(call);
    return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where })) });
  });
  const converse = svc.converse;
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const checklist = () => ({
    broad: [{ id: 'c1', text: 'Confirm the contract is included.' }], product: [], sector: [],
  });
  const evidence = { ...docs, describe: undefined };
  const ai = nodeAi({
    docs: evidence, keeper, shared, service: svc, repo, checklist, retry: { sleep: async () => {} },
  });
  svc.converse = converse;
  val(await ai.firstPass('d1'));
  const [item] = val(await ai.checklist('d1'));
  expect(item.result, JSON.stringify(item)).toBe('satisfied');
  expect(item.sources?.map(({ docId }) => docId)).toEqual([kept.docId]);
  await ai.settled();
}, processTimeout);

it('rechecks a completed risk write-up when its memo summary runs later', async () => {
  const { root, room, records: [removed, kept] } = roomAtScale();
  const search = agentFinds({ d1: [removed, kept] }, [[removed, kept]]);
  const svc = new StandInService((call) => {
    const { prompt } = call;
    if (isAgentAsk(call)) return JSON.stringify(search(call));
    if (prompt.startsWith('Rate each of these open findings')) {
      return JSON.stringify({ ratings: [{ id: 'f_1', rating: 'High' }] });
    }
    if (prompt.includes('Write up this risk on the deal')) {
      return JSON.stringify({
        paragraphs: [[{ sentence: 'Contract 0.', cites: [1] }, { sentence: 'Contract 1.', cites: [2] }]],
        sources: [
          { doc: removed.docId, page: 1, quote: 'Contract 0' },
          { doc: kept.docId, page: 1, quote: 'Contract 1' },
        ],
      });
    }
    if (prompt.includes('Write the summary of a deal memo')) {
      fs.rmSync(path.join(room, removed.name), { force: true });
      return JSON.stringify({ paragraphs: ['The deal has a contract.'] });
    }
    return '{}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const sources = [{ doc: kept.name, docId: kept.docId, loc: 'p. 1' }];
  await finding(repo, 'f_1', 'Contract terms differ', { sources });
  const ai = nodeAi({ docs, keeper, service: svc, repo, width: 2, retry: { sleep: async () => {} } });
  const memo = val(await ai.memo!('d1'));
  expect(memo.risks?.flatMap((risk) => risk.sources ?? []).map(({ docId }) => docId)).toEqual([kept.docId]);
  expect(memo.risks?.flatMap((risk) => risk.body ?? []).join(' ')).toBe('Contract 0. Contract 1. [^1]');
}, processTimeout);

it('keeps a risk group but drops its write-up when every risk source is gone', async () => {
  const { root, room, records: [removed] } = roomAtScale();
  const svc = new StandInService((call) => {
    const { prompt } = call;
    if (isAgentAsk(call)) return JSON.stringify(agentFinds({ d1: [removed] }, [[removed]])(call));
    if (prompt.startsWith('Rate each of these open findings')) {
      return JSON.stringify({ ratings: [{ id: 'f_1', rating: 'High' }] });
    }
    if (prompt.includes('Write up this risk on the deal')) {
      return JSON.stringify({
        paragraphs: [[{ sentence: 'Contract 0.', cites: [1] }]],
        sources: [{ doc: removed.docId, page: 1, quote: 'Contract 0' }],
      });
    }
    if (prompt.includes('Write the summary of a deal memo')) {
      fs.rmSync(path.join(room, removed.name), { force: true });
      return JSON.stringify({ paragraphs: ['The deal has a contract.'] });
    }
    return '{}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ');
  const ai = nodeAi({ docs, keeper, service: svc, repo, retry: { sleep: async () => {} } });
  const memo = val(await ai.memo!('d1'));
  expect(memo.risks?.[0]).toMatchObject({ title: 'Contract terms differ', findings: ['f_1'], body: [], sources: [] });
}, processTimeout);

it('records a disappeared file when confirming a planned read', async () => {
  const { room, office, records: [removed] } = roomAtScale([], 2);
  const [wanted] = await office.docs.wanted('d1', [removed.docId], 'plan');
  fs.unlinkSync(path.join(room, removed.rel));
  await wanted.confirm!([removed.docId]);
  expect(office.docs.goneRecords('d1').map(({ docId }) => docId)).toEqual([removed.docId]);
}, processTimeout);
vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
