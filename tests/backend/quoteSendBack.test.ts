// @vitest-environment node
import { expect, it } from 'vitest';
import { ask, deal, doc, finding, itemsIn, setup, val, type Call } from './reviewKit';

const CREDIT = doc(1, 'Credit Agreement.docx', { summary: 'Credit margin and maturity.', keywords: ['margin'] });
const exhibits = Array.from({ length: 199 }, (_, index) => doc(index + 2, `Data Room Exhibit ${index + 1}.pdf`));
const documents = [CREDIT, ...exhibits];
const room = { d1: documents };
const exact = 'Interest accrues at three percent.';
const invented = 'Interest accrues at five percent.';
const uncited = 'The rate changes on completion.';
const missing = 'The consent date is unavailable. [absent]';
const source = (quote: string) => ({ doc: CREDIT.docId, page: 1, quote });
const bad = `${uncited} ${invented} [1] ${missing}`;
const good = `${exact} [1] ${missing}`;
const firstSentence = 'Sentence 1 (“The rate changes on completion.”)';
const message = 'What margin does the credit agreement state?';
const pageText = async () => exact;

it.each(['chat', 'draft', 'reassess'] as const)('%s sends back a broken reply and keeps the last one', async (site) => {
  const calls: Call[] = [];
  const s = setup((call) => {
    calls.push(call);
    const last = calls.length > 1;
    if (site === 'reassess') {
      const text = last ? `${exact} [1] ${invented} [2]` : `${uncited} ${exact} [1] ${invented} [2] ${missing}`;
      return { body: [text], sources: [source(exact), { ...source(invented), page: 2 }] };
    }
    const text = last ? good : bad;
    return { status: 'found', text, sources: [source(last ? exact : invented)] };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const attachments = [{ docId: CREDIT.docId, doc: CREDIT.name }];
  const result = site === 'chat' ? val(await s.ai.answer(ask(message, { attachments })))
    : site === 'draft' ? val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }))
      : val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
  expect(calls).toHaveLength(site === 'reassess' ? 3 : 2);
  expect(calls[1].prompt).toContain(firstSentence);
  expect(calls[1].prompt).toContain('quote that could not be matched');
  expect(calls[1].prompt).not.toContain(site === 'reassess' ? 'Sentence 4' : 'Sentence 3');
  expect('text' in result ? result.text : result.body[0]).toBe(
    site === 'reassess' ? `${exact} [1] ${invented} [2]` : good,
  );
  expect(result.sources[0]).toMatchObject({ quote: exact, quoteConfirmed: true });
  if (site === 'reassess') expect(result.sources[1]).toMatchObject({ quote: invented, quoteUnconfirmed: true });
});

it('sends back satisfied places and findings at checklist scale', async () => {
  const checklist = () => ({
    broad: Array.from({ length: 2_000 }, (_, index) => ({
      id: `c${index}`, text: `Credit covenant for facility ${index}`,
    })),
    product: [],
    sector: [],
  });
  let ids: string[] = [];
  const agent = (call: Call) => {
    if (call.prompt.includes('This is turn 1 of')) {
      ids = [...call.prompt.matchAll(/^(c\d+): /gm)].map((match) => match[1]);
      return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
    }
    const quote = call.prompt.includes('Put the whole answer right') ? exact : invented;
    return { items: ids.map((id) => ({ id, result: 'finding', where: [source(quote)] })) };
  };
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const corrected = call.prompt.includes('This is a second look');
      return Number(text.match(/\d+$/)?.[0]) % 2
        ? { id: tag, result: 'ok', where: [source(corrected ? exact : '')] }
        : { id: tag, result: 'finding', title: text, body: [corrected ? good : bad],
          sources: [source(corrected ? exact : invented)] };
    }),
  }), room, { checklist, pageText, agent });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const corrections = s.calls.filter((call) => call.prompt.includes('This is a second look'));
  expect(corrections.some(({ prompt }) => prompt.includes(firstSentence))).toBe(true);
  expect(corrections.some(({ prompt }) => /source 1 .*quote/i.test(prompt))).toBe(true);
  const agentCorrections = s.agentCalls.filter(({ prompt }) => prompt.includes('Put the whole answer right'));
  expect(agentCorrections.flatMap(({ prompt }) => prompt.match(/c\d+: Source 1/g) ?? [])).toHaveLength(2_000);
  expect(val(await s.ai.checklist('d1')).filter((row) => row.result === 'satisfied')).toHaveLength(1_000);
}, 120_000);

it.each(['search', 'folder'] as const)('%s sends back the helper reply once', async (site) => {
  const calls: Call[] = [];
  const folder = { ...CREDIT, rel: 'Debt/Credit Agreement.docx' };
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) {
      calls.push(call);
      return calls.length === 1 ? { text: bad, sources: [source(invented)] }
        : { text: good, sources: [source(exact)] };
    }
    if (call.prompt.includes('This is turn 1 of')) {
      return site === 'search' ? { tool: 'search', what: 'documents', query: 'margin' }
        : { tool: 'folder', folder: 'Debt', lookFor: 'margin' };
    }
    return { text: missing, sources: [] };
  }, { d1: [folder, ...documents.slice(1)] }, { pageText });
  await deal(s.repo);
  val(await s.ai.answer(ask(message)));
  expect(calls).toHaveLength(2);
  expect(calls[1].prompt).toContain(firstSentence);
  expect(s.calls.some(({ prompt }) => prompt.includes(exact) && prompt.includes('p. 1'))).toBe(true);
});

it('sends back the memo write-up without adding a new retry path', async () => {
  const calls: Call[] = [];
  const s = setup((call) => {
    if (call.prompt.includes('Write up')) {
      calls.push(call);
      const first = calls.length === 1;
      return { paragraphs: [first ? bad : good], sources: [source(first ? invented : exact)] };
    }
    if (call.prompt.includes('"ratings"')) return { ratings: [{ id: 'f_1', rating: 'High' }] };
    return { paragraphs: ['A credit facility.'] };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = val(await s.ai.memo!('d1'));
  expect(calls).toHaveLength(2);
  expect(calls[1].prompt).toContain(firstSentence);
  expect(result.risks?.[0]).toMatchObject({ body: [good], sources: [{ quoteConfirmed: true }] });
});


it('sends back both written and covered issues from a report before filing them', async () => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const calls: Call[] = [];
  const cite = (quote: string) => [{ doc: report.docId, page: 1, quote }];
  const s = setup(() => ({}), { d1: [...documents, report] }, {
    checklist: () => ({ broad: [], product: [], sector: [] }),
  });
  s.svc.reports = (call) => {
    if (!call.prompt.includes('List every issue')) {
      return JSON.stringify({ reports: call.prompt.includes(report.docId) ? [report.docId] : [], unsure: [] });
    }
    calls.push(call);
    const first = calls.length === 1;
    const issues = Array.from({ length: 120 }, (_, index) => ({
      title: `Unresolved consent for parcel ${index + 1}`,
      body: [first ? bad : good],
      sources: cite(first ? '' : exact),
    }));
    return JSON.stringify({ advisor: 'Independent engineer', issues: [
      ...issues, { covered: 'f_1', sources: [...cite(''), { doc: report.docId, page: 999, quote: exact }] },
    ] });
  };
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Existing construction permit issue', {
    sources: [{ doc: report.name, docId: report.docId, loc: 'p. 1', quote: exact }],
  });
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  expect(calls).toHaveLength(2);
  expect(calls[1].prompt).toContain(firstSentence);
  expect(calls[1].prompt).toContain('Issue 121: Source 1');
  expect(calls[1].prompt).toContain('Source 2 needs a valid document and page or cell.');
  const rows = val(await s.repo.list('finding', 'd1'));
  expect(rows.filter((row) => (row.envelope.data as { body: string[] }).body[0] === good)).toHaveLength(120);
  const existing = rows.find((row) => (row.envelope.data as { id: string }).id === 'f_1');
  expect(existing?.envelope.data).toMatchObject({ sources: [{ quote: exact }, { quoteUnconfirmed: true }] });
});


it('returns no draft when all allowed replies lack sources', async () => {
  const replies = [uncited, 'The rate still needs approval.', 'The rate remains disputed.'];
  const s = setup((_call, attempt) => ({
    status: 'found', text: replies[attempt - 1], sources: [],
  }), room, { pageText });
  await deal(s.repo);
  const draft = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }));
  expect(s.calls).toHaveLength(3);
  expect(draft).toEqual({ status: 'none', text: '', sources: [] });
});

it('keeps a readable chat answer when its citation correction cannot be read', async () => {
  const s = setup((_call, attempt) => attempt === 1
    ? { text: bad, sources: [source(invented)] }
    : 'Unreadable correction', room, { pageText });
  await deal(s.repo);
  const attachments = [{ docId: CREDIT.docId, doc: CREDIT.name }];
  const answer = val(await s.ai.answer(ask(message, { attachments })));
  expect(answer.text).toBe(bad);
  expect(answer.sources).toMatchObject([{ quote: invented, quoteUnconfirmed: true }]);
});

it('keeps readable search passages when the citation correction exceeds the call budget', async () => {
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) return { text: bad, sources: [source(invented)] };
    if (call.prompt.includes('This is turn 1 of')) return { tool: 'search', what: 'documents', query: 'margin' };
    return { text: missing, sources: [] };
  }, room, { pageText, searchCalls: 1 });
  await deal(s.repo);
  val(await s.ai.answer(ask(message)));
  expect(s.calls.filter(({ prompt }) => prompt.includes('Find what '))).toHaveLength(1);
  expect(s.calls.some(({ prompt }) => prompt.includes(uncited) && prompt.includes(invented))).toBe(true);
});

it('keeps a checklist finding when its citation corrections cannot be read', async () => {
  const checklist = () => ({
    broad: [{ id: 'c1', text: 'Credit margin is agreed' }], product: [], sector: [],
  });
  const agent = (call: Call) => call.prompt.includes('This is turn 1 of')
    ? { tool: 'read', docs: ['vdr/Credit Agreement.docx'] }
    : { items: [{ id: 'c1', result: 'finding', where: [source(exact)] }] };
  const s = setup((call, attempt) => attempt === 1 ? {
    items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'finding', title: 'Disputed margin', body: [bad], sources: [source(invented)],
    })),
  } : 'Unreadable correction', room, { checklist, pageText, agent });
  await deal(s.repo);
  const result = val(await s.ai.firstPass('d1'));
  expect(result.written).toHaveLength(1);
  const found = val(await s.repo.get('finding', result.written[0]));
  expect(found?.envelope.data).toMatchObject({
    body: [bad], sources: [{ quote: invented, quoteUnconfirmed: true }],
  });
});

it('keeps a cited draft when the same-model correction is unusable', async () => {
  const s = setup((_call, attempt) => attempt === 1
    ? { status: 'found', text: `${invented} [1]`, sources: [source(invented)] }
    : { status: 'found', text: '', sources: [], reused: ['unshown'] }, room, { pageText });
  s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  const draft = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }));
  expect(s.calls).toHaveLength(2);
  expect(draft).toMatchObject({
    status: 'found', text: `${invented} [1]`, sources: [{ quote: invented, quoteUnconfirmed: true }],
  });
});

it.each([
  ['names an unshown response', { status: 'found', text: '', sources: [], reused: ['unshown'] }],
  ['drops document support', { status: 'found', text: missing, sources: [] }],
] as const)('keeps a cited draft when the thorough model %s', async (_fault, unusableReply) => {
  const s = setup((_call, attempt) => attempt === 1
    ? { status: 'found', text: `${invented} [1]`, sources: [source(invented)] }
    : unusableReply, room, { pageText });
  await deal(s.repo);
  const draft = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }));
  expect(s.calls.map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
  expect(draft).toMatchObject({
    status: 'found', text: `${invented} [1]`, sources: [{ quote: invented, quoteUnconfirmed: true }],
  });
});

it('rejects a source-free reassessment', async () => {
  const s = setup(() => ({ body: [missing], sources: [] }), room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  expect(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).toMatchObject({ ok: false });
});

it('keeps a cited draft when its same-model correction loses the document support', async () => {
  const s = setup((_call, attempt) => attempt === 1
    ? { status: 'found', text: `${invented} [1]`, sources: [source(invented)] }
    : { status: 'found', text: missing, sources: [] }, room, { pageText });
  s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  const draft = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }));
  expect(s.calls).toHaveLength(2);
  expect(draft).toMatchObject({
    status: 'found', text: `${invented} [1]`, sources: [{ quote: invented, quoteUnconfirmed: true }],
  });
});
