// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { steppedRun } from '../fixtures/steppedRun';
import { expectFencedEvidence, fenced } from './fence';
import { cutOff, tooLong } from '../../src/backend/limits';
import {
  affectedAs, ask, deal, doc, earlierFinds, finding, itemsIn, qid, question, runState, setup, val, type Call,
    recordMatches
} from './reviewKit';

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
const firstSentence = new RegExp(`Sentence 1 \\(\\n${fenced(uncited).source}`);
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
  expect(calls[1].prompt).toMatch(firstSentence);
  expect(calls[1].prompt).toContain('quote that could not be matched');
  expect(calls[1].prompt).not.toContain(site === 'reassess' ? 'Sentence 4' : 'Sentence 3');
  expect('text' in result ? result.text : result.body[0]).toBe(
    site === 'reassess' ? `${exact} [1] ${invented} [2]` : good,
  );
  expect(result.sources[0]).toMatchObject({ quote: exact, quoteConfirmed: true });
  if (site === 'reassess') expect(result.sources[1]).toMatchObject({ quote: invented, quoteUnconfirmed: true });
});

const findingWritesPerGroup = 250;

/** Pause at counted finding writes while one real check owns the entire worklist. */
function gateFindingWrites(repo: ReturnType<typeof setup>['repo'], pause: () => Promise<void>) {
  const transaction = repo.transaction.bind(repo);
  let writes = 0;
  let boundary: Promise<void> | undefined;
  repo.transaction = async (change) => {
    if (change.writes.some(({ kind }) => kind === 'finding')) {
      if (writes++ % findingWritesPerGroup === 0) boundary = pause();
      await boundary;
    }
    return transaction(change);
  };
  return () => writes;
}

async function checkCorrectionsAtScale(pause: () => Promise<void>) {
  const checklist = () => ({
    broad: Array.from({ length: 2_000 }, (_, index) => ({
      id: `c${index}`, text: `Credit covenant for facility ${index}`,
    })),
    product: [],
    sector: [],
  });
  // runs of the check go together, so each keeps the ids it was asked about
  const idsOf = runState((call: Call) => /This is turn 1 of/.test(call.prompt)
    ? recordMatches(call.prompt).map((match) => match[1]) : undefined);
  const agent = (call: Call) => {
    const ids = idsOf(call)!;
    if (call.prompt.includes('This is turn 1 of')) return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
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
  const findingWrites = gateFindingWrites(s.repo, pause);
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(findingWrites()).toBe(1_000);
  return s;
}

describe('sends back satisfied places and findings at checklist scale', {
  concurrent: false, shuffle: false,
}, () => {
  let run: ReturnType<typeof steppedRun<Awaited<ReturnType<typeof checkCorrectionsAtScale>>>>;
  beforeAll(() => { run = steppedRun(checkCorrectionsAtScale); });
  afterAll(() => run.close());

  const stages = 1_000 / findingWritesPerGroup;
  for (let stage = 1; stage <= stages; stage++) {
    it(`checks finding corrections in group ${stage} of ${stages}`, async () => {
      await run.advance(stage === stages);
    });
  }

  it('checks correction prompts, all 2,000 citations, and the 1,000 satisfied results', async () => {
    const s = await run.result;
    const corrections = s.calls.filter((call) => call.prompt.includes('This is a second look'));
    expect(corrections.some(({ prompt }) => firstSentence.test(prompt))).toBe(true);
    expect(corrections.some(({ prompt }) => /source 1 \(\n[\s\S]*?\n\) [^\n]*quote/i.test(prompt))).toBe(true);
    const agentCorrections = s.agentCalls.filter(({ prompt }) => prompt.includes('Put the whole answer right'));
    expect(agentCorrections.flatMap(({ prompt }) => prompt.match(/c\d+: Source 1/g) ?? [])).toHaveLength(2_000);
    expect(val(await s.ai.checklist('d1')).filter((row) => row.result === 'satisfied')).toHaveLength(1_000);
  });
});

it('records the readable checklist reply for a named arrival after correction fails', async () => {
  const arrival = doc(201, 'Credit Agreement Amendment.docx');
  const recs = { d1: [CREDIT] };
  const item = { id: 'c1', text: 'The credit agreement states the interest rate' };
  const s = setup((call) => {
    const recheck = recs.d1.includes(arrival);
    if (recheck && call.model === 'fast') {
      return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'more' })) };
    }
    if (recheck && (call.model === 'thorough' || call.prompt.includes('This is a second look'))) {
      throw new Error('The check failed');
    }
    const where = recheck ? [{ ...source(invented), doc: arrival.docId }] : [source(exact)];
    return { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'ok', where })) };
  }, recs, {
    checklist: () => ({ broad: [item], product: [], sector: [] }),
    affects: (call) => affectedAs(call, 'C1 N1'),
    pageText,
  });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  recs.d1.push(arrival);
  val(await s.ai.firstPass('d1'));
  const [row] = val(await s.ai.checklist('d1'));
  expect(row, row?.why).toMatchObject({
    id: item.id,
    result: 'satisfied',
    sources: [{ docId: arrival.docId, quote: invented, quoteUnconfirmed: true }],
  });
});

it.each([
  ['search', 'with corrected text', { text: good, sources: [source(exact)] }, exact],
  ['folder', 'with corrected text', { text: good, sources: [source(exact)] }, exact],
  ['search', 'with a sources-only correction', { sources: [source(exact)] }, uncited],
  ['folder', 'with a sources-only correction', { sources: [source(exact)] }, uncited],
  ['search', 'and keeps the passage after an empty correction', { text: '', sources: [] }, invented],
  ['folder', 'and keeps the passage after an empty correction', { text: '', sources: [] }, invented],
] as const)('%s sends back the helper reply once %s', async (site, _case, correction, expectedText) => {
  const calls: Call[] = [];
  const folder = { ...CREDIT, rel: 'Debt/Credit Agreement.docx' };
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) {
      calls.push(call);
      return calls.length === 1 ? { text: bad, sources: [source(invented)] } : correction;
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
  expect(calls[1].prompt).toMatch(firstSentence);
  const turns = s.calls.filter(({ prompt }) => !prompt.includes('Find what '));
  expect(turns.at(-1)?.prompt).toContain(expectedText);
  expect(turns.at(-1)?.prompt).toContain('p. 1');
});

const helperCorrections = (['search', 'folder'] as const).flatMap((site) =>
  [2, 120].flatMap((count) => (['omitted passage', 'dropped place'] as const).map((change) => ({
    site, count, change,
  }))));

it.each(helperCorrections)('$site keeps $count passages after a correction with $change', async ({
  site, count, change,
}) => {
  const folder = { ...CREDIT, rel: 'Debt/Credit Agreement.docx' };
  const text = Array.from({ length: count }, (_, index) => `Passage ${index + 1} describes the margin. [1]`);
  text[1] = `${invented} [1] [2]`;
  const original = {
    text: text.join('\n\n'),
    sources: [source(invented), { ...source(exact), page: 2 }],
  };
  const correctedText = [...text];
  if (change === 'omitted passage') correctedText.shift();
  else correctedText[1] = `${invented} [1]`;
  const corrected = {
    text: correctedText.join('\n\n'),
    sources: change === 'omitted passage' ? [source(exact), { ...source(exact), page: 2 }] : [source(exact)],
  };
  let reads = 0;
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) return ++reads === 1 ? original : corrected;
    if (call.prompt.includes('This is turn 1 of')) {
      return site === 'search' ? { tool: 'search', what: 'documents', query: 'margin' }
        : { tool: 'folder', folder: 'Debt', lookFor: 'margin' };
    }
    return { text: missing, sources: [] };
  }, { d1: [folder] }, { pageText });
  await deal(s.repo);
  val(await s.ai.answer(ask(message)));
  expect(reads).toBe(2);
  const lastTurn = s.calls.filter(({ prompt }) => !prompt.includes('Find what ')).at(-1)?.prompt;
  expect(lastTurn).toContain('Passage 1 describes the margin.');
  expect(lastTurn).toContain('p. 2');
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
  expect(calls[1].prompt).toMatch(firstSentence);
  expect(result.risks?.[0]).toMatchObject({ body: [good], sources: [{ quoteConfirmed: true }] });
});

const listCorrections = [
  ['partial', 'send-back'],
  ['complete', 'send-back'],
  ['partial', 'escalation'],
  ['complete', 'escalation'],
] as const;

it.each([
  ['memo', 'empty', 'send-back'] as const,
  ['memo', 'empty', 'escalation'] as const,
  ['memo', 'duplicate paragraph', 'send-back'] as const,
  ['memo', 'id-only paragraph', 'send-back'] as const,
  ['memo', 'marker-only duplicate', 'send-back'] as const,
  ['memo', 'marker-only duplicate at another place', 'send-back'] as const,
  ['reassess', 'empty', 'send-back'] as const,
  ['reassess', 'empty', 'escalation'] as const,
  ['reassess', 'duplicate paragraph', 'send-back'] as const,
  ['reassess', 'blank paragraph', 'send-back'] as const,
  ['reassess', 'marker-only duplicate', 'send-back'] as const,
  ['reassess', 'marker-only duplicate at another place', 'send-back'] as const,
  ...listCorrections.map(([size, path]) => ['memo', size, path] as const),
  ...listCorrections.map(([size, path]) => ['reassess', size, path] as const),
])('%s paragraphs handle a citation correction with %s content on %s', async (site, size, path) => {
  const retained = 'The facility matures in 2030. [2]';
  const field = site === 'memo' ? 'paragraphs' : 'body';
  const reads: Call[] = [];
  const s = setup((call) => {
    if (call.prompt.includes('"ratings"')) return { ratings: [{ id: 'f_1', rating: 'High' }] };
    if (site === 'memo' && !call.prompt.includes('Write up')) return { paragraphs: ['A credit facility.'] };
    reads.push(call);
    const correcting = path === 'escalation' ? call.model === 'thorough' : reads.length > 1;
    const paragraphs = [correcting ? good : bad, retained];
    const sources = [source(correcting ? exact : invented), { ...source(exact), page: 2 }];
    if (!correcting) return { [field]: paragraphs, sources };
    if (size === 'id-only paragraph' || size === 'blank paragraph') {
      return { [field]: [good, size === 'id-only paragraph' ? '(f_1)' : '   '], sources: sources.slice(0, 1) };
    }
    if (size === 'marker-only duplicate' || size === 'marker-only duplicate at another place') {
      const second = size === 'marker-only duplicate' ? sources[1] : { ...sources[1], page: 3 };
      return { [field]: [good, good.replace('[1]', '[2]')], sources: [sources[0], second] };
    }
    if (size === 'duplicate paragraph') {
      return { [field]: [good, ` ${good} `], sources: sources.slice(0, 1) };
    }
    const count = { empty: 0, partial: 1, complete: 2 }[size];
    return { [field]: paragraphs.slice(0, count), sources: sources.slice(0, count) };
  }, { d1: [CREDIT] }, { pageText });
  if (path === 'send-back') s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = site === 'memo' ? val(await s.ai.memo!('d1')).risks?.[0]
    : val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
  const accepted = size === 'complete' || size === 'marker-only duplicate';
  expect(result).toMatchObject({
    body: [accepted ? good : bad, size === 'marker-only duplicate' ? good.replace('[1]', '[2]') : retained],
    sources: [
      accepted ? { quote: exact, quoteConfirmed: true } : { quote: invented, quoteUnconfirmed: true },
      { loc: 'p. 2', quote: exact, quoteConfirmed: true },
    ],
  });
  expect(reads.map(({ model }) => model)).toEqual(
    path === 'escalation' || (site === 'memo' && !accepted)
      ? ['standard', 'standard', s.svc.offered.thorough] : ['standard', 'standard'],
  );
  expect(reads[1].prompt).toContain('Send the whole reply again');
});

it.each([
  ...listCorrections,
  ['duplicate response', 'send-back'],
  ['swapped response', 'send-back'],
] as const)('draft reused responses handle a %s citation correction on %s', async (size, path) => {
  const ids = [qid(1), qid(2)];
  const correctedIds = {
    partial: ids.slice(0, 1),
    complete: ids,
    'duplicate response': [ids[0], ids[0]],
    'swapped response': [ids[0], qid(4)],
  }[size];
  const s = setup((call, attempt) => {
    const correcting = path === 'escalation' ? call.model === 'thorough' : attempt > 1;
    return {
      status: 'found',
      text: correcting ? good : bad,
      sources: [source(correcting ? exact : invented)],
      reused: correcting ? correctedIds : ids,
    };
  }, { d1: [CREDIT] }, { pageText, earlier: earlierFinds('credit margin', /Credit margin/) });
  if (path === 'send-back') s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  const written = ['The pricing grid is final.', 'The floor is unchanged.'];
  for (const [index, id] of ids.entries()) {
    await question(s.repo, id, index + 1, 'Credit margin', written[index], { status: 'answered' });
  }
  // a third earlier response the swapped correction names in place of the second
  await question(s.repo, qid(4), 4, 'Credit margin', 'The margin ratchets down.', { status: 'answered' });
  const result = val(await s.ai.draft({ dealId: 'd1', questionId: qid(3), questionText: message }));
  expect(s.calls.map(({ model }) => model)).toEqual(
    path === 'escalation' ? ['standard', 'standard', 'thorough'] : ['standard', 'standard'],
  );
  expect(s.calls[1].prompt).toContain('Send the whole reply again');
  for (const response of written) expect(result.text.split(response)).toHaveLength(2);
  expect(result.sources).toMatchObject([
    size === 'complete' ? { quote: exact, quoteConfirmed: true } : { quote: invented, quoteUnconfirmed: true },
  ]);
});

it.each([
  ['search', [source(invented)]],
  ['folder', [source(invented)]],
  ['search', []],
  ['folder', []],
] as const)('%s keeps the helper text after a correction without usable content (%j)', async (site, sources) => {
  const folder = { ...CREDIT, rel: 'Debt/Credit Agreement.docx' };
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) {
      return call.prompt.includes('Send the whole reply again')
        ? { sources: [{ ...source(exact), page: 999 }] }
        : { text: sources.length ? `${invented} [1]` : invented, sources };
    }
    if (call.prompt.includes('This is turn 1 of')) {
      return site === 'search' ? { tool: 'search', what: 'documents', query: 'margin' }
        : { tool: 'folder', folder: 'Debt', lookFor: 'margin' };
    }
    return { text: missing, sources: [] };
  }, { d1: [folder, ...documents.slice(1)] }, { pageText });
  await deal(s.repo);
  val(await s.ai.answer(ask(message)));
  expect(s.calls.filter(({ prompt }) => prompt.includes('Send the whole reply again'))).toHaveLength(1);
  const turns = s.calls.filter(({ prompt }) => !prompt.includes('Find what '));
  expect(turns.some(({ prompt }) => prompt.includes(invented) && (!sources.length || prompt.includes('p. 1'))))
    .toBe(true);
});

it.each(['no issues list', 'no supported issue', 'no issue body'] as const)(
  'first pass keeps the report finding when the citation correction has %s',
  async (fault) => {
    const report = doc(201, 'Independent Engineer Report.pdf');
    const advisor = 'Independent engineer';
    const issue = {
      title: 'Unresolved construction consent',
      body: ['The independent engineer flagged an unresolved construction consent. [1]'],
      sources: [{ doc: report.docId, page: 1 }],
    };
    const s = setup(() => ({}), { d1: [report] }, {
      checklist: () => ({ broad: [], product: [], sector: [] }),
    });
    const corrections: Call[] = [];
    s.svc.reports = (call) => {
      if (!call.prompt.includes('List every issue')) {
        return JSON.stringify({ reports: [report.docId], unsure: [] });
      }
      if (!call.prompt.includes('Send the whole reply again')) return JSON.stringify({ advisor, issues: [issue] });
      corrections.push(call);
      if (fault === 'no issues list') return JSON.stringify({ advisor });
      if (fault === 'no issue body') {
        const incomplete = { title: issue.title, sources: [{ doc: report.docId, page: 1, quote: exact }] };
        return JSON.stringify({ advisor, issues: [incomplete] });
      }
      const unsupported = { ...issue, sources: [{ doc: report.docId, page: 999, quote: exact }] };
      return JSON.stringify({ advisor, issues: [unsupported] });
    };
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await s.ai.settled();
    const rows = val(await s.repo.list('finding', 'd1'));
    expect(rows.map((row) => row.envelope.data)).toMatchObject([{
      title: issue.title,
      body: issue.body,
      sources: [{ docId: report.docId, loc: 'p. 1', quoteUnconfirmed: true }],
    }]);
    expect(corrections).toHaveLength(1);
  },
);

it.each([
  ['retained', 120],
  ['dropped', 1],
  ['expanded', 2],
  ['merged', 2],
  ['split', 2],
] as const)('sends back written and covered report issues with a covered row %s', async (coveredRow, count) => {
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
    const issues = Array.from({ length: count }, (_, index) => ({
      title: `Unresolved consent for parcel ${index + 1}`,
      body: [first ? bad : good],
      sources: cite(first ? '' : exact),
    }));
    const pages = {
      expanded: first ? [[3], [30]] : [[3, 30], [3]],
      merged: first ? [[3], [30]] : [[3, 30]],
      split: first ? [[3, 30]] : [[3], [30]],
      retained: [[3]],
      dropped: first ? [[3], [30]] : [[3]],
    }[coveredRow];
    const covered = coveredRow === 'retained'
      ? [{ covered: 'f_1', sources: [...cite(''), { doc: report.docId, page: 999, quote: exact }] }]
      : pages.map((locations) => ({
        covered: 'f_1',
        sources: locations.map((page) => ({ doc: report.docId, page, quote: exact })),
      }));
    return JSON.stringify({ advisor: 'Independent engineer', issues: [...issues, ...covered] });
  };
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Existing construction permit issue', {
    sources: [{ doc: report.name, docId: report.docId, loc: 'p. 1', quote: exact }],
  });
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  expect(calls).toHaveLength(2);
  expect(calls[1].prompt).toMatch(firstSentence);
  const rows = val(await s.repo.list('finding', 'd1'));
  const existing = rows.find((row) => (row.envelope.data as { id: string }).id === 'f_1');
  if (coveredRow === 'dropped') {
    expect(existing?.envelope.data).toMatchObject({ sources: [
      { loc: 'p. 1', quote: exact },
      { loc: 'p. 3', quote: exact },
      { loc: 'p. 30', quote: exact },
    ] });
    return;
  }
  expect(rows.filter((row) => (row.envelope.data as { body: string[] }).body[0] === good)).toHaveLength(count);
  if (coveredRow === 'retained') {
    expect(calls[1].prompt).toContain('Issue 121: Source 1');
    expect(calls[1].prompt).toContain('Source 2 needs a valid document and page or cell.');
    expect(existing?.envelope.data).toMatchObject({ sources: [{ quote: exact }, { quoteUnconfirmed: true }] });
  }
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

it.each([
  ['none', 'send-back'],
  ['none', 'escalation'],
  ['blank found', 'send-back'],
  ['blank found', 'escalation'],
] as const)('keeps a cited draft after a %s reply on %s', async (fault, path) => {
  const text = `${invented} [1]`;
  const unusableReply = fault === 'none' ? { status: 'none', text: '', sources: [] }
    : { status: 'found', text: ' ', sources: [source(exact)] };
  const s = setup((_call, attempt) => attempt === 1
    ? { status: 'found', text, sources: [source(invented)] }
    : unusableReply, room, { pageText });
  if (path === 'send-back') s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  const draft = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }));
  expect(draft).toMatchObject({
    status: 'found', text, sources: [{ quote: invented, quoteUnconfirmed: true }],
  });
  expect(s.calls.map(({ model }) => model)).toEqual(
    path === 'escalation' ? ['standard', 'standard', 'thorough'] : ['standard', 'standard'],
  );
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

it.each([
  ['draft', 'cut-off', cutOff],
  ['reassess', 'cut-off', cutOff],
  ['draft', 'too-long', tooLong],
  ['reassess', 'too-long', tooLong],
] as const)('%s keeps its readable reply after a %s escalation failure', async (site, _limit, limitError) => {
  const text = `${invented} [1]`;
  const s = setup((call, attempt) => {
    if (call.model === 'thorough') throw limitError('Model limit');
    const sources = attempt === 1 ? [source(invented)] : [];
    return site === 'draft' ? { status: 'found', text, sources } : { body: [text], sources };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = site === 'draft'
    ? await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message })
    : await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
  expect(s.calls.slice(0, 3).map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
  expect(result).toMatchObject({
    ok: true,
    value: {
      ...(site === 'draft' ? { status: 'found', text } : { body: [text] }),
      sources: [{ quote: invented, quoteUnconfirmed: true }],
    },
  });
});

it.each([
  ['cut-off', cutOff],
  ['too-long', tooLong],
] as const)('reassess keeps a readable correction of an empty reply after a %s escalation failure', async (_l, limit) => {
  const text = `${invented} [1]`;
  const s = setup((call, attempt) => {
    if (call.model === 'thorough') throw limit('Model limit');
    return attempt === 1 ? { body: [], sources: [] } : { body: [text], sources: [source(invented)] };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
  expect(result).toMatchObject({
    ok: true,
    value: { body: [text], sources: [{ quote: invented, quoteUnconfirmed: true }] },
  });
});

it('reassess keeps a readable correction of an empty reply when the escalation comes back empty', async () => {
  const text = `${invented} [1]`;
  const s = setup((call, attempt) => {
    if (call.model === 'thorough') return { body: [], sources: [] };
    return attempt === 1 ? { body: [], sources: [] } : { body: [text], sources: [source(invented)] };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
  expect(result).toMatchObject({
    ok: true,
    value: { body: [text], sources: [{ quote: invented, quoteUnconfirmed: true }] },
  });
});

it('reassess keeps the places of a readable correction of an empty reply when the escalation drops one', async () => {
  const interest = `${invented} [1]`;
  const maturity = 'The loan matures in 2031. [2]';
  const page2 = { doc: CREDIT.docId, page: 2, quote: 'The loan matures in 2031.' };
  const s = setup((call, attempt) => {
    if (call.model === 'thorough') return { body: [interest], sources: [source(invented)] };
    return attempt === 1
      ? { body: [], sources: [] }
      : { body: [interest, maturity], sources: [source(invented), page2] };
  }, room, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const result = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
  expect(result.body).toHaveLength(2);
  expect(result.sources.map((x: { loc: string }) => x.loc)).toEqual(['p. 1', 'p. 2']);
});

it('reports an unreachable service during draft citation escalation', async () => {
  const s = setup((call, attempt) => {
    if (call.model === 'thorough') throw Object.assign(new Error('Offline'), { code: 'unreachable' });
    return { status: 'found', text: bad, sources: attempt === 1 ? [source(invented)] : [] };
  }, room, { pageText });
  await deal(s.repo);
  const result = await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message });
  expect(result).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
});

it.each(['partial', 'failed', 'capped'] as const)('keeps both satisfied items after a %s correction', async (end) => {
  const checklist = () => ({
    broad: [{ id: 'c1', text: 'Credit margin is agreed' }, { id: 'c2', text: 'Interest is stated' }],
    product: [],
    sector: [],
  });
  const item = (id: string, quote: string) => ({ id, result: 'ok', where: [source(quote)] });
  const agent = (call: Call) => {
    if (call.prompt.includes('This is turn 1 of')) return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
    if (!call.prompt.includes('Put the whole answer right')) {
      return { items: [item('c1', invented), item('c2', exact)] };
    }
    if (end === 'failed') return 'Unreadable correction';
    if (end === 'capped') return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
    return { items: [item('c1', exact)] };
  };
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag }) => item(tag, exact)),
  }), room, { checklist, pageText, agent });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(s.agentCalls.some(({ prompt }) => prompt.includes('Put the whole answer right'))).toBe(true);
  const satisfied = val(await s.ai.checklist('d1')).filter((row) => row.result === 'satisfied');
  expect(satisfied).toHaveLength(2);
});

it('fences the chat agent’s reply when asking for a citation correction', async () => {
  const reply = { text: bad, sources: [source(invented)] };
  const s = setup((call) => {
    if (call.prompt.includes('Put the whole answer right')) return { text: good, sources: [source(exact)] };
    if (call.prompt.includes('This is turn 1 of')) return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
    return reply;
  }, room, { pageText });
  await deal(s.repo);
  const answer = val(await s.ai.answer(ask(message)));
  expect(answer.text).toBe(good);
  const correction = s.calls.find((call) => call.prompt.includes('Put the whole answer right'));
  expectFencedEvidence(correction!.prompt, invented, JSON.stringify(reply));
});

it('keeps a written report issue when a correction swaps it for another row of a covered finding', async () => {
  const report = doc(201, 'Independent Engineer Report.pdf');
  const calls: Call[] = [];
  const written = (index: number, quote: string) => ({
    title: `Unresolved consent for parcel ${index}`,
    body: [good],
    sources: [{ doc: report.docId, page: 1, quote }],
  });
  const covered = (page: number) => ({ covered: 'f_1', sources: [{ doc: report.docId, page, quote: exact }] });
  const s = setup(() => ({}), { d1: [...documents, report] }, {
    checklist: () => ({ broad: [], product: [], sector: [] }),
  });
  s.svc.reports = (call) => {
    if (!call.prompt.includes('List every issue')) {
      return JSON.stringify({ reports: call.prompt.includes(report.docId) ? [report.docId] : [], unsure: [] });
    }
    calls.push(call);
    const issues = calls.length === 1
      ? [written(1, ''), written(2, exact), covered(2)]
      : [written(2, exact), covered(2), covered(3)];
    return JSON.stringify({ advisor: 'Independent engineer', issues });
  };
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Existing construction permit issue', {
    sources: [{ doc: report.name, docId: report.docId, loc: 'p. 1', quote: exact }],
  });
  val(await s.ai.firstPass('d1'));
  await s.ai.settled();
  const titles = val(await s.repo.list('finding', 'd1')).map((row) => (row.envelope.data as { title: string }).title);
  expect(titles).toContain('Unresolved consent for parcel 1');
  expect(titles).toContain('Unresolved consent for parcel 2');
});

it('keeps a draft own text backed by a document when the correction keeps only the reused responses', async () => {
  const ids = [qid(1), qid(2)];
  const own = 'The margin is five percent.';
  const s = setup((_call, attempt) => attempt > 1
    ? { status: 'found', text: 'Nothing else applies. [absent]', sources: [], reused: ids }
    : { status: 'found', text: `${own} [1]`, sources: [source(invented)], reused: ids },
  { d1: [CREDIT] }, { pageText, earlier: earlierFinds('credit margin', /Credit margin/) });
  await deal(s.repo);
  for (const [index, id] of ids.entries()) {
    await question(s.repo, id, index + 1, 'Credit margin', `Response ${index + 1}.`, { status: 'answered' });
  }
  const result = val(await s.ai.draft({ dealId: 'd1', questionId: qid(3), questionText: message }));
  expect(result.text).toContain(own);
  expect(result.sources).toMatchObject([{ quote: invented, quoteUnconfirmed: true }]);
});

const correctionKinds = ['ok', 'finding'] as const;
type CorrectionKind = typeof correctionKinds[number];

async function movedPlace(count: number, kind: CorrectionKind, pause?: () => Promise<void>) {
  const credit = { ...CREDIT, pages: 2 };
  const broad = Array.from({ length: count }, (_, index) => ({
    id: `c${index + 1}`, text: `Credit covenant for facility ${index + 1}`,
  }));
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const correcting = call.prompt.includes('This is a second look');
      const moving = text === broad[0].text;
      const places = [{ ...source(moving && !correcting ? invented : exact), page: moving && correcting ? 2 : 1 }];
      return kind === 'ok'
        ? { id: tag, result: 'ok', where: places }
        : { id: tag, result: 'finding', title: text, body: [`${exact} [1]`], sources: places };
    }),
  }), { d1: [credit] }, {
    checklist: () => ({ broad, product: [], sector: [] }),
    flags: () => 'finding',
    pageText: async () => `${exact} As the item requires.`,
  });
  const findingWrites = pause && kind === 'finding' ? gateFindingWrites(s.repo, pause) : undefined;
  if (pause && kind === 'ok') {
    const answer = s.svc.script;
    let runs = 0;
    let boundary: Promise<void> | undefined;
    s.svc.script = async (call) => {
      if (call.system?.includes('You are checking a batch of due-diligence') && /This is turn 1 of/.test(call.prompt)) {
        if (runs++ % 100 === 0 && runs <= 500) boundary = pause();
        await boundary;
      }
      return answer(call);
    };
  }
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  if (findingWrites) expect(findingWrites()).toBe(count);
  return { s, itemId: broad[0].id };
}

async function checkMovedPlace(
  count: number, kind: CorrectionKind, { s, itemId }: Awaited<ReturnType<typeof movedPlace>>,
) {
  const rows = kind === 'ok' ? val(await s.ai.checklist('d1'))
    : val(await s.repo.list('finding', 'd1')).map(({ envelope }) =>
      envelope.data as { itemId: string; sources: unknown[] });
  expect(rows).toHaveLength(count);
  const first = rows.find((row) => ('itemId' in row ? row.itemId : row.id) === itemId);
  expect(first?.sources).toMatchObject([{ loc: 'p. 1', quote: invented, quoteUnconfirmed: true }]);
}

it.each(correctionKinds)('keeps a two-item checklist when a %s correction moves a citation', async (kind) => {
  await checkMovedPlace(2, kind, await movedPlace(2, kind));
});

describe.each(correctionKinds)('a %s citation correction at 2,000 items', (kind) => {
  let run: ReturnType<typeof steppedRun<Awaited<ReturnType<typeof movedPlace>>>>;
  beforeAll(() => { run = steppedRun((pause) => movedPlace(2_000, kind, pause)); });
  afterAll(() => run.close());

  const stages = kind === 'finding' ? 2_000 / findingWritesPerGroup : 5;
  for (let stage = 1; stage <= stages; stage++) {
    it(`checks batch group ${stage} of ${stages}`, async () => { await run.advance(stage === stages); });
  }

  it('keeps all 2,000 results and the place of the unconfirmed citation', async () => {
    await checkMovedPlace(2_000, kind, await run.result);
  });
});

it('accepts a thorough checklist correction that keeps the original place after a second look moves it', async () => {
  const credit = { ...CREDIT, pages: 2 };
  const broad = [{ id: 'c1', text: 'Credit margin is agreed' }, { id: 'c2', text: 'Interest is stated' }];
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const target = text === broad[0].text;
      const second = call.prompt.includes('This is a second look');
      const quote = target && call.model !== 'thorough' ? invented : exact;
      return { id: tag, result: 'ok', where: [{ ...source(quote), page: target && second ? 2 : 1 }] };
    }),
  }), { d1: [credit] }, { checklist: () => ({ broad, product: [], sector: [] }), pageText });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const rows = val(await s.ai.checklist('d1'));
  expect(rows.find((row) => row.id === 'c1')?.sources).toMatchObject([
    { loc: 'p. 1', quote: exact, quoteConfirmed: true },
  ]);
});

it('keeps an item the first look satisfied when a second look withdraws it', async () => {
  const credit = { ...CREDIT, pages: 2 };
  const broad = [{ id: 'c1', text: 'Credit margin is agreed' }, { id: 'c2', text: 'Interest is stated' }];
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const target = text === broad[0].text;
      const second = call.prompt.includes('This is a second look');
      if (target && second) return { id: tag, result: 'more', need: 'The margin is not in the documents.' };
      return { id: tag, result: 'ok', where: [{ ...source(target ? invented : exact), page: 1 }] };
    }),
  }), { d1: [credit] }, { checklist: () => ({ broad, product: [], sector: [] }), pageText });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const rows = val(await s.ai.checklist('d1'));
  const first = rows.find((row) => row.id === 'c1');
  expect(first).toMatchObject({
    result: 'satisfied', sources: [{ loc: 'p. 1', quote: invented, quoteUnconfirmed: true }],
  });
});
