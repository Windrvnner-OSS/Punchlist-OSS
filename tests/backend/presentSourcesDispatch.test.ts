// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { modelDocumentListing } from '../../src/backend/modelDocumentListing';
import {
  confirmPrepared, extendPreparation, preparedHandles, prepareSources, sourceKey,
} from '../../src/backend/presentSources';
import { StandInService } from '../../src/backend/service';
import { memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { agentFinds, deal, finding, isAffectsAsk, isAgentAsk, itemsIn, recordsIn } from './reviewKit';
import { roomAtScale } from './presenceRoom';
import { ask, FA, setup } from './aiKit';
import { fencedPattern } from './fence';
import { processTimeout } from '../deadlines';
import { asData } from '../../src/backend/documentData';
import { excludedSources } from '../../src/backend/checklistLosses';

const departed = { dealId: 'd1', rec: { docId: 'gone' }, file: 'gone-file', listing: 'Gone.pdf\n' };
const surviving = {
  dealId: 'd1', rec: { docId: 'here' }, file: 'here-file',
  listing: "vdr/Budget $'000 and US$$ fees $` $&.xlsx",
};
const departure = { docId: 'gone', reason: "Gone.pdf left this PC's copy." };

it('retains literal replacement patterns in the surviving listing and projected family text', async () => {
  const files = [departed.file, surviving.file];
  const listing = departed.listing + surviving.listing;
  const part = { text: 'Family with both drafts', project: () => surviving.listing };
  const preparation = prepareSources([departed, surviving], listing, [part]);
  const checked = await confirmPrepared(
    { files, preparation, prompt: `Documents:\n${listing}\n${part.text}\nQuestion` },
    async () => ({ present: ['here'], missing: [departure] }), () => {},
  );
  expect(checked.prompt).toBe(`Documents:\n${surviving.listing}\n${surviving.listing}\nQuestion`);
});

it('refuses dispatch when every prepared source is gone', async () => {
  const files = [departed.file];
  const preparation = prepareSources([departed]);
  await expect(confirmPrepared(
    { files, preparation, prompt: 'Verify the finding' },
    async () => ({ present: [], missing: [departure] }), () => {},
  )).rejects.toMatchObject({ code: 'source-gone', message: expect.stringContaining(departure.reason) });
});

it('rechecks sources when a caller copies the files array', async () => {
  const files = [departed.file, surviving.file];
  const preparation = prepareSources([departed, surviving]);
  const checked = await confirmPrepared(
    { files: [...files], preparation, prompt: 'Compare both files' },
    async () => ({ present: ['here'], missing: [departure] }), () => {},
  );
  expect(checked.files).toEqual([surviving.file]);
});

it('does not reread an indexed issues list deleted before its retry', async () => {
  const { root, room, records: [record] } = roomAtScale(['Issues List.pdf']);
  let reads = 0;
  const svc = new StandInService(({ prompt }) => {
    if (!prompt.includes('is an issues list')) return '{"points":[]}';
    if (++reads === 1) {
      fs.unlinkSync(path.join(room, record.name));
      return '';
    }
    return '{"points":[{"n":"1","text":"Stale terms"}]}';
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), retry: { sleep: async () => {} } });
  const result = await ai.issuesList!({
    dealId: 'd1', doc: { doc: record.name, docId: record.docId }, findings: [], workstreams: [],
  });
  expect(reads).toBe(1);
  expect(result).toMatchObject({
    ok: false, error: { cause: expect.stringContaining("Issues List.pdf left this PC's copy") },
  });
}, processTimeout);

it('uploads from the path confirmed by the store queue if the document moved after preparation', async () => {
  const { room, office, records: [record] } = roomAtScale();
  const wanted = await office.docs.wanted('d1', [record.docId]);
  fs.renameSync(path.join(room, record.name), path.join(room, 'Renamed.pdf'));
  const files = await office.keeper.ensure(wanted);
  expect(files[record.docId]).toBeDefined();
}, processTimeout);

it('keeps a deep-check finding unchecked when the only document disappears on retry', async () => {
  const { root, room, records: [record] } = roomAtScale();
  const checkedFiles: string[][] = [];
  const svc = new StandInService(({ prompt, files }) => {
    if (prompt.includes('"stands": true')) {
      checkedFiles.push(files.map(({ name }) => name));
      if (checkedFiles.length === 1) {
        fs.unlinkSync(path.join(room, record.rel));
        return '';
      }
      return '{"stands":false}';
    }
    return '{"text":"No other documents.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: [{ docId: record.docId, doc: record.name, loc: 'p. 1' }],
  });
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, turns: 1, retry: { sleep: async () => {} } });
  try {
    const result = val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(checkedFiles).toEqual([[expect.stringContaining(record.name)]]);
    expect(result.toReassess).toBe(0);
    expect(result.unchecked?.findings).toBe(1);
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each([
  { remaining: 0, calls: 1 },
  { remaining: 1, calls: 2 },
])('counts only $remaining accessible files when a folder batch loses evidence on retry', async (scenario) => {
  const { remaining, calls } = scenario;
  const names = ['Permits/Permit.pdf', 'Permits/Other.pdf'];
  const { root, room, records: [record, other] } = roomAtScale(names, remaining + 1);
  let batches = 0;
  let turns = 0;
  let returnedToAgent = '';
  const svc = new StandInService(({ prompt, system }) => {
    if (prompt.includes('which is being read a batch at a time')) {
      if (++batches === 1) {
        fs.unlinkSync(path.join(room, record.rel));
        return '';
      }
      return JSON.stringify({
        text: 'The remaining permit was checked. [1]',
        sources: [{ doc: other?.docId, page: 1, quote: 'Contract 1' }],
      });
    }
    if (!system?.includes('You work in turns')) return '{}';
    if (++turns === 1) return '{"tool":"folder","folder":"Permits","lookFor":"permit expiry"}';
    returnedToAgent = prompt;
    return '{"text":"No permit could be read.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 2, retry: { sleep: async () => {} } });
  try {
    const result = val(await ai.answer({ dealId: 'd1', message: 'Check the permits', history: [], model: 'standard' }));
    expect(batches).toBe(calls);
    expect(returnedToAgent).toContain("Permit.pdf left this PC's copy");
    expect(result.research?.read?.docs ?? 0).toBe(remaining);
  } finally {
    await ai.close();
  }
}, processTimeout);

it('does not send a draft read again when its evidence disappears during the first attempt', async () => {
  const { root, room, records: [record] } = roomAtScale();
  const choose = agentFinds({ d1: [record] }, [[record]]);
  let attempts = 0;
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) return JSON.stringify(choose(call));
    if (call.prompt.startsWith('Describe the document') || !call.prompt.includes('Documents:')) return '{}';
    if (++attempts === 1) {
      fs.unlinkSync(path.join(room, record.rel));
      return '';
    }
    return '{"status":"found","text":"Stale terms."}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const ai = nodeAi({ docs, keeper, service: svc, repo, retry: { sleep: async () => {} } });
  try {
    const result = await ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What are the terms?' });
    expect(attempts).toBe(1);
    expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining(record.name) } });
  } finally {
    await ai.close();
  }
}, processTimeout);

it('does not judge an arrival’s impact on a retry with no arrival left', async () => {
  const { root, room, records: [earlier, arrival] } = roomAtScale(['Earlier.pdf', 'Arrival.pdf'], 2);
  keepLines(root, [earlier]);
  let arrivals = 0;
  const svc = new StandInService((call) => {
    const { prompt } = call;
    if (isAffectsAsk(call)) {
      if (++arrivals === 1) {
        fs.unlinkSync(path.join(room, arrival.rel));
        return '';
      }
      return '{"affected":[]}';
    }
    if (isAgentAsk(call)) {
      if (prompt.includes('This is turn 1 of')) return JSON.stringify({ tool: 'read', docs: ['vdr/Earlier.pdf'] });
      const where = [{ doc: earlier.docId, page: 1, quote: 'Contract 0' }];
      const items = recordsIn(prompt).filter(({ tag }) => tag === 'c1');
      return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where })) });
    }
    return '{"summary":"The agreement.","keywords":["terms"]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const checklist = () => ({ broad: [{ id: 'c1', text: 'Confirm the contract terms.' }], product: [], sector: [] });
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, checklist, retry: { sleep: async () => {} } });
  try {
    val(await ai.firstPass('d1'));
    await finding(repo, 'f_1', 'Contract terms differ', {
      sources: [{ docId: earlier.docId, doc: earlier.name, loc: 'p. 1' }],
    });
    keepLines(root, [earlier, arrival]);
    const result = val(await ai.firstPass('d1'));
    expect(arrivals).toBe(1);
    expect(result.marked).toEqual([]);
  } finally {
    await ai.close();
  }
}, processTimeout);

it('still uploads the remaining file if a sibling disappears during upload preparation', async () => {
  const { root, room, records } = roomAtScale(['First.pdf', 'Gone.pdf', 'Last.pdf'], 3);
  const [first, gone, last] = records;
  const svc = new StandInService(() => '{}');
  const upload = svc.upload.bind(svc);
  svc.upload = async (file) => {
    const id = await upload(file);
    if (file.name.endsWith(first.name)) fs.unlinkSync(path.join(room, gone.rel));
    return id;
  };
  const { docs, keeper } = pc(root, 'office', svc);
  const wanted = await docs.wanted('d1', records.map(({ docId }) => docId), 'model');
  const loaded = await keeper.ensure(wanted);
  expect(Object.keys(loaded)).toEqual([first.docId, last.docId]);
}, processTimeout);

it('does not settle a checklist item on a retry with no source left', async () => {
  const { root, room, records: [record] } = roomAtScale(['Terms.pdf'], 1);
  let attempts = 0;
  const cite = { doc: record.docId, page: 1, quote: 'Contract 0' };
  const svc = new StandInService((call) => {
    if (isAgentAsk(call)) {
      if (call.prompt.includes('This is turn 1 of')) return '{"tool":"read","docs":["vdr/Terms.pdf"]}';
      const items = recordsIn(call.prompt).filter(({ tag }) => tag === 'c1');
      return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where: [cite] })) });
    }
    const items = itemsIn(call);
    if (!items.length) return '{"summary":"The agreement.","keywords":["terms"]}';
    if (++attempts === 1) {
      fs.unlinkSync(path.join(room, record.rel));
      return '';
    }
    return JSON.stringify({ items: items.map(({ tag }) => ({ id: tag, result: 'ok', where: [cite] })) });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper, shared } = pc(root, 'office', svc);
  const repo = memRepo();
  await deal(repo);
  const checklist = () => ({ broad: [{ id: 'c1', text: 'Confirm the contract.' }], product: [], sector: [] });
  const ai = nodeAi({ docs, keeper, shared, service: svc, repo, checklist, retry: { sleep: async () => {} } });
  try {
    val(await ai.firstPass('d1'));
    const [item] = val(await ai.checklist('d1'));
    expect(attempts).toBe(1);
    expect(item.result).toBe('unsettled');
    expect(item.why).toContain("Terms.pdf left this PC's copy");
  } finally {
    await ai.close();
  }
}, processTimeout);

it('does not correct a kept fence echo after its only document leaves', async () => {
  const { root, room, records: [record] } = roomAtScale(['Terms.pdf'], 1);
  let sentEvidence = false;
  let corrections = 0;
  const svc = new StandInService(({ prompt, files, conversation }) => {
    if (!conversation) return '{}';
    if (prompt.includes('not a name or a source')) {
      corrections++;
      return '{"text":"Stale terms.","sources":[]}';
    }
    if (files.some(({ name }) => name.endsWith(record.name))) {
      sentEvidence = true;
      const code = fencedPattern('[\\s\\S]*?').exec(asData('Contract terms'))![1];
      fs.unlinkSync(path.join(room, record.rel));
      return `[Document ${code}]`;
    }
    return '{"tool":"read","docs":["vdr/Terms.pdf"]}';
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 2, retry: { sleep: async () => {} } });
  try {
    const reply = await ai.answer({ dealId: 'd1', message: 'Check the terms', history: [], model: 'standard' });
    expect(sentEvidence).toBe(true);
    expect(corrections).toBe(0);
    expect(reply).toMatchObject({ ok: false, error: { cause: expect.stringContaining(record.name) } });
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each(['before listing', 'during annotations'])(
  'skips a cached deck deleted %s and still reads the surviving PDF', async (when) => {
    const { root, room, records: [deck, pdf] } = roomAtScale(['Approval.pptx', 'Terms.pdf'], 2);
    keepLines(root, [{ ...deck, notes: 1 }, pdf]);
    const readFiles: string[][] = [];
    const svc = new StandInService(({ prompt, files, conversation }) => {
      if (!conversation) return '{}';
      if (prompt.includes('This is turn 1 of')) return '{"tool":"read","docs":["vdr/Approval.pptx","vdr/Terms.pdf"]}';
      readFiles.push(files.map(({ name }) => path.basename(name)));
      return '{"text":"The terms are in the PDF. [absent]","sources":[]}';
    });
    const { docs, keeper } = pc(root, 'office', svc);
    const cached = await keeper.ensure(await docs.wanted('d1', [deck.docId], 'model'));
    expect(cached[deck.docId]).toBeDefined();
    const removeDeck = () => fs.unlinkSync(path.join(room, deck.rel));
    if (when === 'before listing') removeDeck();
    else {
      const notes = docs.notes;
      docs.notes = (dealId, docId) => {
        removeDeck();
        return notes(dealId, docId);
      };
    }
    const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 2, retry: { sleep: async () => {} } });
    try {
      const answer = await ai.answer({ dealId: 'd1', message: 'Check the terms', history: [], model: 'standard' });
      expect(answer).toMatchObject({ ok: true });
      const reply = val(answer);
      expect(readFiles).toEqual([[expect.stringMatching(/Terms\.pdf$/)]]);
      expect(reply.research?.steps).toEqual(expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(deck.name), result: 'Not sent' }),
      ]));
    } finally {
      await ai.close();
    }
  },
  processTimeout,
);

it('does not reassess a finding on a partial batch when a document goes missing at dispatch', async () => {
  const { root, room, records: [here, lost] } = roomAtScale(['Agreement.pdf', 'Amendment.pdf'], 2);
  const svc = new StandInService(({ prompt }) => {
    if (!prompt.includes('Title: Contract terms differ')) return '{}';
    return JSON.stringify({
      body: ['The original agreement still applies. [1]'],
      sources: [{ doc: here.docId, page: 1, quote: 'Contract 0' }],
    });
  });
  const { docs, keeper } = pc(root, 'office', svc);
  const confirm = docs.confirmPresent;
  let removed = false;
  docs.confirmPresent = (dealId, ids) => {
    if (!removed && ids.includes(here.docId) && ids.includes(lost.docId)) {
      fs.unlinkSync(path.join(room, lost.rel));
      removed = true;
    }
    return confirm(dealId, ids);
  };
  const repo = memRepo();
  await deal(repo);
  await finding(repo, 'f_1', 'Contract terms differ', {
    sources: [here, lost].map(({ docId, name }) => ({ docId, doc: name, loc: 'p. 1' })),
  });
  const ai = nodeAi({ docs, keeper, service: svc, repo });
  try {
    expect(await ai.reassess({ dealId: 'd1', findingId: 'f_1' })).toMatchObject({
      ok: false, error: { cause: expect.stringContaining("Amendment.pdf left this PC's copy") },
    });
  } finally {
    await ai.close();
  }
}, processTimeout);

it('does not dispatch an attachment read if its only source disappeared before upload', async () => {
  const { root, room, records: [record] } = roomAtScale(['Agreement.pdf'], 1);
  fs.unlinkSync(path.join(room, record.rel));
  const svc = new StandInService(() => '{"text":"The agreement was reviewed.","sources":[]}');
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  let attempted = false;
  const wanted = docs.wanted;
  docs.wanted = async (dealId, ids, mode) => {
    if (ids.includes(record.docId)) attempted = true;
    return wanted(dealId, ids, mode);
  };
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1 });
  try {
    const result = await ai.answer({
      dealId: 'd1', message: 'Review this agreement', history: [], model: 'standard',
      attachments: [{ doc: record.name, docId: record.docId }],
    });
    expect(result).toMatchObject({
      ok: false, error: { cause: expect.stringContaining("Agreement.pdf left this PC's copy") },
    });
    expect(attempted).toBe(false);
    expect(svc.calls.filter(({ system }) => system?.includes('You work in turns'))).toEqual([]);
  } finally {
    await ai.close();
  }
}, processTimeout);

it.each([
  { route: 'chat', chat: true, annotations: false },
  { route: 'chat annotation preparation', chat: true, annotations: true },
  { route: 'check', chat: false, annotations: false },
])('withholds a cached comparison when its clean draft is unavailable in $route',
  async ({ chat, annotations }) => {
    const cleanName = 'Clean.pdf';
    const { room, office, records: roomRecords } = roomAtScale([cleanName, 'Blackline.pdf', 'Other.pdf']);
    const records = roomRecords.slice(0, 3).map((record) =>
      annotations && record.name === cleanName ? { ...record, tracked: 1 } : record);
    const [clean, comparison] = records;
    const docs = records.map((rec) => ({ dealId: 'd1', rec }));
    const ids = Object.fromEntries(records.map(({ docId, name }) => [docId, name]));
    const listing = modelDocumentListing({
      load: async () => ids, describe: () => {}, records: () => records, path: () => (doc) => doc.name,
      missing: () => {}, room: () => '', shut: () => new Set(), annotations: async () => [],
      confirm: office.docs.confirmPresent,
      blackline: () => 'Comparison details',
      kinds: () => ({
        pairs: new Map([[comparison.docId, clean.docId]]), against: new Map(), candidates: new Map(),
      }),
    });
    const cleanPath = path.join(room, clean.name);
    const original = fs.readFileSync(cleanPath);
    if (annotations) fs.unlinkSync(cleanPath);
    const { files, preparation, listing: prompt } = await listing(
      docs, false, { listed: 0 } as Parameters<typeof listing>[2], ({ rec }) => rec.name, 'standard', chat,
    );
    const missing: string[] = [];
    if (annotations) fs.writeFileSync(cleanPath, original);
    else fs.unlinkSync(cleanPath);
    const checked = await confirmPrepared(
      { files, preparation, prompt }, office.docs.confirmPresent, (_, reason) => missing.push(reason),
    );
    expect(checked.files).toEqual(['Other.pdf']);
    expect(checked.prompt).not.toContain('Blackline.pdf');
    expect(missing.join(' ')).toContain('Blackline.pdf');
    expect(missing.join(' ')).toContain('Clean.pdf');
  }, processTimeout);

it('keeps a provider upload refusal as the answer cause instead of answering without the document', async () => {
  const s = setup(() => ({ text: 'The agreement says 1.2x.', sources: [] }), { d1: [FA] });
  const cause = Object.assign(new Error('claude said 413: file refused'), {
    provider: 'claude', model: 'claude-opus-5-5', status: 413,
  });
  s.svc.upload = async () => { throw cause; };

  const result = await s.ai.answer(ask('What does the agreement say?', {
    attachments: [{ doc: FA.name, docId: FA.docId }],
  }));

  expect(result).toMatchObject({
    ok: false,
    error: { kind: 'failed', cause: 'claude (claude-opus-5-5): claude said 413: file refused' },
  });
  expect(s.turns).toHaveLength(0);
});

it.each(['remote', 'unreadable'])('names a %s document when asked to read its folder', async (mode) => {
  const { root, records: [remote, local], records } = roomAtScale(['Permits/Remote.pdf', 'Permits/Local.pdf']);
  const unavailable = mode === 'remote' ? { ...remote, pc: 'remote' }
    : { ...remote, words: undefined, pages: undefined, readError: 'Cannot read pages' };
  keepLines(root, [unavailable, local, ...records.slice(2)]);
  let turns = 0;
  let returned = '';
  const svc = new StandInService(({ prompt, system }) => {
    if (prompt.includes('which is being read a batch at a time')) return '{"text":"Reviewed","sources":[]}';
    if (!system?.includes('You work in turns')) return '{}';
    if (++turns === 1) return '{"tool":"folder","folder":"Permits","lookFor":"permit expiry"}';
    returned = prompt;
    return '{"text":"Reviewed the available files.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 2, retry: { sleep: async () => {} } });
  try {
    val(await ai.answer({ dealId: 'd1', message: 'Check the permits', history: [], model: 'standard' }));
    expect(returned).toContain('Unavailable files:\n- vdr/Permits/Remote.pdf');
  } finally {
    await ai.close();
  }
});

function projectedUploadLoss() {
  const excluded = { dealId: 'd1', rec: { docId: 'bad' }, file: 'bad-file', listing: 'Rejected.pdf\n' };
  const key = sourceKey('d1', 'bad');
  const reason = new Error('Could not read  pages\nInvalid format');
  const loss = { kind: 'upload' as const, name: 'Rejected.pdf', reason };
  const part = {
    text: 'Family: bad and here',
    project: (gone: ReadonlySet<string>) => gone.has(key) ? 'Family: here' : 'Family: bad and here',
  };
  const listing = excluded.listing + departed.listing + surviving.listing;
  const view = excludedSources(new Map([[key, [loss]]]), [key]);
  const preparation = prepareSources([excluded, departed, surviving], listing, [part], view);
  const input = { files: [excluded.file, departed.file, surviving.file], preparation, prompt: listing + part.text };
  const handles = () => preparedHandles(['bad', 'gone', 'here'], preparation, ({ rec }) => rec.docId);
  return { input, preparation, loss, key, handles };
}

it('does not project an upload-excluded handle after live confirmation', async () => {
  const { input, preparation, handles } = projectedUploadLoss();
  const missing: string[] = [];
  const checked = await confirmPrepared(input, async () => ({
    present: ['bad', 'here'], missing: [departure],
  }), ({ rec }) => missing.push(rec.docId));
  expect(checked.files).toEqual([surviving.file]);
  expect(checked.prompt).toBe(surviving.listing + 'Family: here');
  expect(handles()).toEqual(['here']);
  expect(missing).toEqual(['gone']);
  expect([...preparation.missing.keys()]).toEqual(['d1/gone']);
});

it('retains rejected upload snapshot across two confirmations', async () => {
  const { input, preparation, loss, key, handles } = projectedUploadLoss();
  const missing: string[] = [];
  const note = ({ rec }: { rec: { docId: string } }) => missing.push(rec.docId);
  const first = await confirmPrepared(input, async () => ({
    present: ['bad', 'gone', 'here'], missing: [],
  }), note);
  expect(first.files).toEqual([departed.file, surviving.file]);
  expect(preparation.excluded?.get(key)?.[0]).toBe(loss);
  expect(preparation.missing.size).toBe(0);
  const second = await confirmPrepared(input, async () => ({
    present: ['here'], missing: [departure],
  }), note);
  expect(preparation.excluded?.get(key)?.[0]).toBe(loss);
  expect([...preparation.missing]).toEqual([['d1/gone', departure.reason]]);
  expect(missing).toEqual(['gone']);
  expect(second.files).toEqual([surviving.file]);
  expect(second.prompt).toBe(surviving.listing + 'Family: here');
  expect(handles()).toEqual(['here']);
});

it('does not confirm or accept a carried source rejected since the last tier', async () => {
  const { input, loss, key } = projectedUploadLoss();
  const [carried, , current] = input.preparation.sources;
  const view = excludedSources(new Map([[key, [loss]]]), ['d1/here']);
  const preparation = prepareSources([current], '', [], view);
  extendPreparation(preparation, [{ dealId: carried.dealId, rec: carried.rec }], []);
  await confirmPrepared({ prompt: '', files: [surviving.file], preparation }, async (_, ids) => {
    expect(ids).toEqual(['here']);
    return { present: [...ids], missing: [] };
  }, () => {});
  expect(preparedHandles(['bad', 'here'], preparation, ({ rec }) => rec.docId)).toEqual(['here']);
  expect(preparation.missing.size).toBe(0);
});

it('refuses an evidence dispatch when its only cached file was upload-excluded', async () => {
  const { input, loss } = projectedUploadLoss();
  const preparation = prepareSources(input.preparation.sources.slice(0, 1), '', [], input.preparation.excluded);
  await expect(confirmPrepared(
    { preparation, prompt: '', files: input.files.slice(0, 1) },
    async (_, ids) => ({ present: [...ids], missing: [] }), () => {},
  )).rejects.toBe(loss.reason);
  expect(preparation.missing.size).toBe(0);
});
