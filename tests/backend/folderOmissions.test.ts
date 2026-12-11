import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { markedAgainst } from './comparisonFixture';
import { quotedPage } from './citedReplyKit';
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { tooLong } from '../../src/backend/limits';
import type { AiDocs, AiOptions } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { familyLinkId } from '../../src/domain/familyLink';
import { ask, clauseChanges, doc, expectAskedAgainNaming, nth, sentNames, setup, val, type Call } from './reviewKit';

vi.setConfig(processDeadlines('testTimeout'));

function readPermits(records: DocRecord[], wanted?: AiDocs['wanted'], more: {
  compactAt?: number; width?: number; reply?: (call: Call) => object | string;
  next?: (turn: number) => object;
  linksNow?: AiOptions['linksNow'];
} = {}) {
  const turns: Call[] = [];
  const batches: Call[] = [];
  const { compactAt = 40_000, width = 8, reply = () => ({ text: '', sources: [] }) } = more;
  // This fixture varies the room after the service's fixed instructions, not the full input limit.
  const fixedTokens = 10_000;
  const s = setup((call) => {
    if (call.system?.includes('You work in turns')) {
      turns.push(call);
      if (turns.length === 1) return { tool: 'folder', folder: 'Permits', lookFor: 'permit expiry' };
      return more.next?.(turns.length) ?? { text: 'The folder read is complete for the files available.', sources: [] };
    }
    if (call.prompt.includes('which is being read a batch at a time')) {
      batches.push(call);
      return reply(call);
    }
    return { text: '', sources: [] };
  }, { d1: records }, {
    wanted, compactAt: fixedTokens + compactAt, folderDocs: records.length, width, linksNow: more.linksNow,
  });
  const converse = s.svc.converse.bind(s.svc);
  s.svc.converse = async (input, report) => ({ ...await converse(input, report), tokens: fixedTokens });
  return { ...s, turns, batches, room: compactAt * control.limits.charsPerToken / 2 };
}

it.each([false, true])('fits the result for a 2,000-document folder with available evidence: %s', async (mixed) => {
  const sites = [
    'Alder Ridge', 'Beacon Fell', 'Brookmere', 'Cedar Bluff', 'Clifton Heath', 'Dunwich Moor', 'Elmgate',
    'Fairhaven', 'Gannet Bay', 'Hawthorn Point', 'Ivy Downs', 'Juniper Hill', 'Kestrel Vale', 'Longwater',
    'Maple Ford', 'Northfield', 'Oakmere', 'Pine Rigg', 'Quarry Bank', 'Redcliff',
  ];
  const facilities = ['Battery Yard', 'Substation', 'Access Road', 'Transmission Spur', 'Water Treatment',
    'Control Building', 'Switchyard', 'Laydown Area', 'Operations Center', 'Grid Connection'];
  const kinds = ['Flood Risk Review', 'Stormwater Approval', 'Environmental Statement', 'Construction Consent',
    'Grid Access Permit', 'Habitat Assessment', 'Building Certificate', 'Archaeology Opinion',
    'Public Consultation Record', 'Planning Determination'];
  const folder = 'Permits/Planning Authorisations/Validated Environmental Assessments/Local Planning Rulings';
  const names = sites.flatMap((site) => facilities.flatMap((facility) => kinds.map((kind) =>
    `${site} ${facility} - ${kind}.pdf`,
  )));
  const records = names.map((name, index) => doc(index + 1, name, { rel: `${folder}/${name}` }));
  const quote = 'The approval remains in force for twelve months after issue.';
  const wanted: AiDocs['wanted'] = async (_, [first]) => records.filter((record) => mixed && record.docId === first)
    .map((record) => ({ docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name) }));
  const s = readPermits(records, wanted, {
    compactAt: 800,
    reply: (call) => ({ text: `${quote} [^1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] }),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    const read = mixed ? 250 : 0;
    expect(result.research?.read).toEqual({ docs: read, of: 2000 });
    expect(s.batches).toHaveLength(read);
    const prompt = s.turns[1].prompt;
    const report = prompt.split(/\n\n(?:Documents opened since|This is turn)/)[0];
    if (mixed) {
      const found = result.research?.steps.flatMap((step) => step.found ?? []);
      expect(found?.some((source) => source.quote.includes(quote))).toBe(true);
      expect(report).toMatch(/doc_\d{24} p\. 2/);
      const displayed = report.match(/^Documents \d+–\d+:/gm)?.length ?? 0;
      const beyond = Number(/(\d+) more batches found passages/.exec(report)?.[1] ?? 0);
      expect(displayed + beyond).toBe(read);
    }
    expect(prompt.slice(0, prompt.lastIndexOf('\n\nThis is turn')).length).toBeLessThanOrEqual(s.room);
    expect(prompt.length).toBeLessThanOrEqual(s.room * 2);
    expect(report.match(/\d+ unavailable files\./g)).toEqual([`${2000 - read} unavailable files.`]);
  } finally {
    await s.ai.close();
  }
});

it('keeps an unavailable file retryable when passages fill the folder result', async () => {
  const permits = ['Flood Risk Review', 'Stormwater Approval', 'Environmental Statement', 'Construction Consent',
    'Grid Access Permit', 'Habitat Assessment', 'Building Certificate', 'Archaeology Opinion',
    'Public Consultation Record', 'Planning Determination'];
  const sites = ['Alder Ridge', 'Elmgate', 'Cedar Bluff', 'Hawthorn Point', 'Longwater'];
  const names = permits.flatMap((kind) => sites.map((site) => `${site} - ${kind}.pdf`));
  const records = names.map((name, index) => doc(index + 1, name, { rel: `Permits/${name}` }));
  const missing = records.at(-1)!;
  const quote = 'The approval remains in force for twelve months after issue.';
  const s = readPermits(records, async (_, ids) => records.filter((r) => r !== missing && ids.includes(r.docId))
    .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })), {
    compactAt: 800,
    width: 1,
    reply: (call) => ({ text: `${quote} [^1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] }),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(result.research?.read).toEqual({ docs: 49, of: 50 });
    expect(s.turns[1].prompt).toContain('1 unavailable file.');
    expect(s.turns[1].prompt).toContain(`- vdr/${missing.rel}`);
    expect(s.turns[1].prompt).toMatch(/doc_\d{24} p\. 2/);
    const found = result.research?.steps.flatMap((step) => step.found ?? []);
    expect(found?.some((source) => source.quote.includes(quote))).toBe(true);
    const report = s.turns[1].prompt.split(/\n\n(?:Documents opened since|This is turn)/)[0];
    expect(report.length).toBeLessThanOrEqual(s.room);
  } finally {
    await s.ai.close();
  }
});

it('reports both kinds of failure and retries only the unread files', async () => {
  const missed = doc(1, 'Grid Connection Consent.pdf', { rel: 'Permits/Grid Connection Consent.pdf' });
  const unread = doc(2, 'Drainage Determination.pdf', { rel: 'Permits/Drainage Determination.pdf' });
  const read = doc(3, 'Habitats Approval.pdf', { rel: 'Permits/Habitats Approval.pdf' });
  const quote = 'the ecological plan was approved';
  let retrying = false;
  const s = readPermits([missed, unread, read], async (_, ids) => [missed, unread, read]
    .filter((r) => ids.includes(r.docId) && (retrying || r !== missed))
    .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })), {
    width: 2,
    reply: (call) => {
      if (sentNames(call).includes(unread.name) && !retrying) return 'Unreadable reply';
      return { text: `${quote} [^1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] };
    },
    next: (turn) => {
      if (turn === 3) return { text: 'Reviewed the available files.', sources: [] };
      retrying = true;
      return { tool: 'folder', folder: 'Permits', lookFor: 'permit expiry' };
    },
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(s.turns[1].prompt).toContain('1 batch could not be read.');
    expect(s.turns[1].prompt).toContain('1 unavailable file.');
    expect(s.turns[1].prompt).toContain(`- vdr/${missed.rel}`);
    expect(result.research?.read).toEqual({ docs: 3, of: 3 });
    expect(sentNames(s.batches.at(-1)!)).toEqual([unread.name, missed.name]);
  } finally {
    await s.ai.close();
  }
});

function creditDrafts(folder: string) {
  const name = 'Credit Agreement.pdf';
  return {
    clean: doc(1, name, { rel: `${folder}/2026-04-15/${name}` }),
    earlier: doc(90, name, { rel: `${folder}/2026-03-01/${name}` }),
  };
}

/** These cases need a shared clean draft, so the fixture supplies a person's choice. */
function choseCreditDraft(clean: DocRecord): NonNullable<AiOptions['linksNow']> {
  const { docId } = clean;
  const at = '2026-04-15T00:00:00.000Z';
  return (dealId) => [{
    inConflict: false,
    link: {
      id: familyLinkId(dealId, docId), dealId, docId, rev: 1, mode: 'auto', family: null,
      current: true, createdAt: at, updatedAt: at,
    },
  }];
}

function creditComparison(clean: DocRecord, stage: string, index: number) {
  const name = `Credit Agreement redline to ${stage}.pdf`;
  return doc(index + 2, name, { rel: `Permits/${name}`, relations: markedAgainst(clean) });
}

it('does not name a shared clean draft as unavailable after another batch reads it', async () => {
  const { clean, earlier } = creditDrafts('Finance');
  const redlines = ['Execution', 'Lender'].map((stage, index) => creditComparison(clean, stage, index));
  const records = [clean, earlier, ...redlines];
  const unavailable = redlines[0];
  const s = readPermits(records, async (_, ids) => records
    .filter((r) => r !== unavailable && ids.includes(r.docId)
      && (r !== clean || !ids.includes(unavailable.docId)))
    .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })), {
    width: 2, linksNow: choseCreditDraft(clean),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(result.research?.read).toEqual({ docs: 2, of: 4 });
    expect(s.batches).toHaveLength(1);
    expect(s.turns[1].prompt).toContain('1 of 2 were read');
    expect(s.turns[1].prompt).toContain('1 unavailable file.');
    expect(s.turns[1].prompt).toContain(`- vdr/${unavailable.rel}`);
    expect(s.turns[1].prompt).not.toContain(`- vdr/${clean.rel}`);
  } finally {
    await s.ai.close();
  }
});

it.each([false, true])('lists a shared draft only when a retained passage cites it: %s', async (cited) => {
  const { clean, earlier } = creditDrafts('Finance');
  const comparisons = ['Lender', 'Borrower', 'Execution', 'Counsel Markup', 'Closing Set', 'Signing Set',
    'Committee Review', 'Funding', 'Restructuring'].map((stage, index) => creditComparison(clean, stage, index));
  const quote = 'The original lender consent is required for an extension.';
  const s = readPermits([clean, earlier, ...comparisons], undefined, {
    width: 2, linksNow: choseCreditDraft(clean),
    compactAt: 500,
    reply: () => cited
      ? { text: `${quote} [^1]`, sources: [{ doc: clean.docId, page: 2, quote }] }
      : { text: '', sources: [] },
  });
  try {
    val(await s.ai.answer(ask('Anything to add?')));
    expect(s.batches.every((call) => call.files.length === 2)).toBe(true);
    const listed = s.turns[1].prompt.includes(`\n${clean.docId}: vdr/${clean.rel}`);
    expect(listed).toBe(cited);
    if (cited) {
      expect(s.turns[1].prompt).toContain(`${clean.docId} p. 2`);
      expect(s.turns[1].prompt).toMatch(/more batches found passages/);
    }
  } finally {
    await s.ai.close();
  }
});

it('lists a document when a later folder read first finds a passage in it', async () => {
  const permit = doc(1, 'Grid Connection Consent.pdf', { rel: 'Permits/Grid Connection Consent.pdf' });
  const quote = 'The transmission capacity is limited to 200 MW.';
  const s = readPermits([permit], undefined, {
    reply: (call) => call.prompt.includes('transmission capacity')
      ? { text: `${quote} [^1]`, sources: [{ doc: permit.docId, page: 2, quote }] }
      : { text: '', sources: [] },
    next: (turn) => turn === 2
      ? { tool: 'folder', folder: 'Permits', lookFor: 'transmission capacity' }
      : { text: 'Reviewed the available files.', sources: [] },
  });
  try {
    val(await s.ai.answer(ask('Anything to add?')));
    expect(s.turns[1].prompt).not.toContain(permit.docId);
    expect(s.turns[2].prompt).toContain(`${permit.docId} p. 2`);
    expect(s.turns[2].prompt).toContain(`\n${permit.docId}: vdr/${permit.rel}`);
  } finally {
    await s.ai.close();
  }
});

it('names a document that becomes unavailable after the model rejects the first folder request', async () => {
  const draft = doc(1, 'Transmission Consent.docx', { rel: 'Permits/Transmission Consent.docx', tracked: 5 });
  let visible = true;
  let attempts = 0;
  const turns: Call[] = [];
  const { ai } = setup((call) => {
    if (call.system?.includes('You work in turns')) {
      turns.push(call);
      if (turns.length === 1) return { tool: 'folder', folder: 'Permits', lookFor: 'extension' };
      return { text: 'Reviewed the available files.', sources: [] };
    }
    if (call.prompt.includes('which is being read a batch at a time')) {
      expect(call.files).toHaveLength(1);
      expect(call.prompt).toContain('  - was: ');
      attempts++;
      visible = false;
      throw tooLong('prompt is too long');
    }
    return { text: '', sources: [] };
  }, { d1: [draft] }, {
    changes: clauseChanges(5),
    wanted: async (_, ids) => visible && ids.includes(draft.docId)
      ? [{ docId: draft.docId, name: draft.name, read: () => new TextEncoder().encode(draft.name) }]
      : [],
  });
  try {
    const answer = val(await ai.answer(ask('Anything to add?')));
    expect(attempts).toBe(1);
    expect(answer.research?.read).toEqual({ docs: 0, of: 1 });
    expect(turns[1].prompt).toContain('1 unavailable file.');
    expect(turns[1].prompt).toContain(`vdr/${draft.rel}`);
  } finally {
    await ai.close();
  }
});

it('names a single unavailable file when its name and a citation fit together', async () => {
  const consent = doc(1, 'Grid Consent.pdf', { rel: 'Permits/Grid Consent.pdf' });
  const directory = 'Planning consents and determinations for applications awaiting review';
  const rel = `Permits/${directory}/${directory}/${directory}/${directory}/Drainage Determination.pdf`;
  const missing = doc(2, 'Drainage Determination.pdf', { rel });
  const turns: Call[] = [];
  const compactAt = 565;
  const { ai, svc } = setup((call) => {
    if (call.system?.includes('You work in turns')) {
      turns.push(call);
      if (turns.length === 1) return { tool: 'folder', folder: 'Permits', lookFor: 'extension' };
      return { text: 'Reviewed the available files.', sources: [] };
    }
    if (call.prompt.includes('which is being read a batch at a time')) {
      const quote = 'Lender consent is required to extend it.';
      return { text: `${quote} [^1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] };
    }
    return { text: '', sources: [] };
  }, { d1: [consent, missing] }, {
    compactAt: 10_000 + compactAt, width: 1,
    wanted: async (_, ids) => ids.includes(consent.docId)
      ? [{ docId: consent.docId, name: consent.name, read: () => new TextEncoder().encode(consent.name) }]
      : [],
  });
  const converse = svc.converse.bind(svc);
  svc.converse = async (input, report) => ({ ...await converse(input, report), tokens: 10_000 });
  try {
    val(await ai.answer(ask('Anything to add?')));
    const turn = turns[1].prompt;
    const room = 3 * compactAt / 2;
    const actual = turn.slice(0, turn.lastIndexOf('\n\nThis is turn')).length;
    expect(turn).toContain(`${consent.docId} p. 2`);
    expect(actual).toBeLessThanOrEqual(room);
    expect(turn).toContain(missing.rel);
  } finally {
    await ai.close();
  }
});

it('keeps retry paths that fit alongside compact citations before showing excerpts', async () => {
  const consent = doc(1, 'Grid Consent.pdf', { rel: 'Permits/Grid Consent.pdf' });
  const drainage = doc(2, 'Drainage Determination.pdf', { rel: 'Permits/Drainage Determination.pdf' });
  const stormwater = doc(3, 'Stormwater Approval.pdf', { rel: 'Permits/Stormwater Approval.pdf' });
  const directory = 'Planning consents and determinations for applications awaiting review';
  const wetlands = doc(4, 'Wetland Approval.pdf', {
    rel: `Permits/${Array(8).fill(directory).join('/')}/Wetland Approval.pdf`,
  });
  const quote = 'Lender consent is required to extend it.';
  const s = readPermits([consent, drainage, stormwater, wetlands], async (_, ids) => ids.includes(consent.docId)
    ? [{ docId: consent.docId, name: consent.name, read: () => new TextEncoder().encode(consent.name) }]
    : [], {
    compactAt: 350,
    width: 1,
    reply: () => ({ text: `${quote} [^1]`, sources: [{ doc: consent.docId, page: 2, quote }] }),
  });
  try {
    val(await s.ai.answer(ask('Anything to add?')));
    const prompt = s.turns[1].prompt;
    expect(prompt).toContain('3 unavailable files.');
    expect(prompt).toContain(`${consent.docId} p. 2`);
    expect(prompt).toContain(`- vdr/${drainage.rel}`);
    expect(prompt).toContain(`- vdr/${stormwater.rel}`);
    expect(prompt).not.toContain(wetlands.rel);
    expect(prompt.slice(0, prompt.lastIndexOf('\n\nThis is turn')).length).toBeLessThanOrEqual(s.room);
  } finally {
    await s.ai.close();
  }
});

it('retains independent evidence when a later citation has an oversized document listing', async () => {
  const directory = 'Planning consents and determinations for applications awaiting review';
  const { clean, earlier } = creditDrafts(`Finance/${Array(5).fill(directory).join('/')}`);
  const [lender, borrower] = ['Amendment', 'Signing'].map((stage, index) => creditComparison(clean, stage, index));
  const turns: Call[] = [];
  const batches: Call[] = [];
  const { ai, svc } = setup((call) => {
    if (call.system?.includes('You work in turns')) {
      turns.push(call);
      if (turns.length === 1) return { tool: 'folder', folder: 'Permits', lookFor: 'extension' };
      return { text: 'Reviewed the available files.', sources: [] };
    }
    if (call.prompt.includes('which is being read a batch at a time')) {
      batches.push(call);
      const quote = 'Lender consent is required to extend it.';
      const source = sentNames(call).includes(lender.name) ? lender : clean;
      return { text: `${quote} [^1]`, sources: [{ doc: source.docId, page: 2, quote }] };
    }
    return { text: '', sources: [] };
  }, { d1: [clean, earlier, lender, borrower] }, { compactAt: 10_330, width: 2, linksNow: choseCreditDraft(clean) });
  const converse = svc.converse.bind(svc);
  svc.converse = async (input, report) => ({ ...await converse(input, report), tokens: 10_000 });
  try {
    const result = val(await ai.answer(ask('Anything to add?')));
    expect(result.research?.read).toEqual({ docs: 3, of: 4 });
    expect(batches).toHaveLength(2);
    expect(batches.every((call) => sentNames(call).includes(clean.name))).toBe(true);
    expect(turns[1].prompt).toContain(`${lender.docId} p. 2`);
    expect(turns[1].prompt).toContain(lender.rel);
    expect(turns[1].prompt).not.toContain(clean.rel);
    expect(turns[1].prompt).toContain('1 more batch found passages');
    const actual = turns[1].prompt.slice(0, turns[1].prompt.lastIndexOf('\n\nThis is turn')).length;
    expect(actual).toBeLessThanOrEqual(495);
  } finally {
    await ai.close();
  }
});

it('retains a retryable path in competition with optional evidence when an oversized path cannot fit', async () => {
  const consent = doc(1, 'Grid Consent.pdf', { rel: 'Permits/Grid Consent.pdf' });
  const other = doc(2, 'Land Access Consent.pdf', { rel: 'Permits/Land Access Consent.pdf' });
  const missing = doc(3, 'Drainage Determination.pdf', {
    rel: 'Permits/Consents pending archaeological review/Drainage Determination.pdf',
  });
  const long = 'Planning consents and determinations for applications awaiting review';
  const deep = doc(4, 'Wetland Approval.pdf', { rel: `Permits/${Array(8).fill(long).join('/')}/Wetland Approval.pdf` });
  const records = [consent, other, missing, deep];
  const wanted: AiDocs['wanted'] = async (_, ids) => [consent, other].filter((r) => ids.includes(r.docId))
    .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) }));
  const quote = 'Lender consent is required to extend it.';
  const reply = (call: Call) => ({ text: `${quote} [^1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] });
  const s = readPermits(records, wanted, { width: 1, compactAt: 415, reply });
  try {
    val(await s.ai.answer(ask('Anything to add?')));
    const prompt = s.turns[1].prompt;
    expect(prompt).toContain(missing.rel);
    expect(prompt).not.toContain(deep.rel);
    expect(prompt).toContain('2 unavailable files.');
    expect(prompt).toMatch(/doc_\d{24} p\. 2/);
    expect(prompt.slice(0, prompt.lastIndexOf('\n\nThis is turn')).length).toBeLessThanOrEqual(s.room);
  } finally {
    await s.ai.close();
  }
});

it.each([false, true])('keeps unavailable paths distinct from citations: %s', async (citeUnread) => {
  const missing = doc(1, 'Drainage Determination.pdf', { rel: 'Permits/Drainage Determination.pdf' });
  const path = `vdr/${missing.rel}`;
  const s = readPermits([missing], async () => [], {
    next: (turn) => {
      const previous = s.turns[turn - 1].prompt;
      const id = previous.includes(missing.docId) ? ` (${missing.docId})` : '';
      return {
        text: [[{ sentence: `I could not open ${path}${id}.`, ...(citeUnread ? { cites: [1] } : { absent: true }) }]],
        sources: citeUnread ? [{ doc: path, page: 2 }] : [],
      };
    },
  });
  try {
    const result = await s.ai.answer(ask('Anything to add?'));
    expect(s.turns[1].prompt).toContain(path);
    expect(result.ok).toBe(!citeUnread);
    if (result.ok) {
      expect(result.value.text).toBe(`I could not open ${path}. [^absent]`);
      expect(result.value.sources).toEqual([]);
    }
    expect(s.turns[1].prompt).not.toContain(missing.docId);
  } finally {
    await s.ai.close();
  }
});

it.each([538, 552, 558, 580, 598])('keeps citations and the retry path across result sizes: %i', async (compactAt) => {
  const grid = doc(1, 'Grid Consent.pdf', { rel: 'Permits/Grid Consent.pdf' });
  const access = doc(2, 'Land Access Consent.pdf', { rel: 'Permits/Land Access Consent.pdf' });
  const wetlands = doc(3, 'Wetland Approval.pdf', { rel: 'Permits/Wetland Approval.pdf' });
  const directory = 'Planning consents and determinations for applications awaiting review';
  const missing = doc(4, 'Drainage Determination.pdf', {
    rel: `Permits/${directory}/${directory}/Drainage Determination.pdf`,
  });
  const available = [grid, access, wetlands];
  const wanted: AiDocs['wanted'] = async (_, ids) => available.filter((record) => ids.includes(record.docId))
    .map((record) => ({ docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name) }));
  const quote = 'Annual review requires a signed reassessment of the license conditions.';
  const s = readPermits([...available, missing], wanted, {
    compactAt,
    width: 1,
    reply: (call) => {
      const id = nth(call, 1);
      const pages = id === wetlands.docId ? Array.from({ length: 40 }, (_, index) => index + 1)
        : id === grid.docId ? [2] : [5];
      const text = id === grid.docId ? quote : quote.repeat(10);
      return { text: `${text} [^1]`, sources: pages.map((page) => ({ doc: id, page, quote })) };
    },
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(result.research?.read).toEqual({ docs: 3, of: 4 });
    const prompt = s.turns[1].prompt;
    expect(prompt).toContain(`${grid.docId} p. 2`);
    expect(prompt).toContain(`${access.docId} p. 5`);
    expect(prompt).toContain(`${grid.docId}: vdr/${grid.rel}`);
    expect(prompt).toContain(`${access.docId}: vdr/${access.rel}`);
    expect(prompt).toContain(`- vdr/${missing.rel}`);
    expect(prompt).toContain('1 more batch found passages');
    expect(prompt.slice(0, prompt.lastIndexOf('\n\nThis is turn')).length).toBeLessThanOrEqual(s.room);
  } finally {
    await s.ai.close();
  }
});

it('keeps all verified locations when an excerpt refers to only one of them', async () => {
  const consent = doc(1, 'Grid Consent.pdf', { rel: 'Permits/Grid Consent.pdf' });
  const decision = doc(2, 'Planning Decision.pdf', { rel: 'Permits/Planning Decision.pdf' });
  const quote = 'The approval remains in force for twelve months after issue.';
  const s = readPermits([consent, decision], undefined, {
    reply: () => ({
      text: `${quote} [^2]`,
      sources: [
        { doc: consent.docId, page: 99, quote },
        { doc: consent.docId, page: 20, quote },
        { doc: consent.docId, page: 2, quote },
        { doc: decision.docId, page: 5, quote },
      ],
    }),
    next: () => ({ text: 'It is also in the planning decision. [^1]', sources: [{ doc: decision.docId, page: 5 }] }),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(s.turns[1].prompt).toContain(`${quote} [${consent.docId} p. 20]`);
    expect(s.turns[1].prompt).not.toContain(`${consent.docId} p. 99`);
    expect(s.turns[1].prompt).toContain(`${consent.docId} p. 2`);
    expect(s.turns[1].prompt).toContain(`${decision.docId} p. 5`);
    expect(s.turns[1].prompt).toContain(`${decision.docId}: vdr/${decision.rel}`);
    expect(result.sources).toMatchObject([{ docId: decision.docId, loc: 'p. 5' }]);
  } finally {
    await s.ai.close();
  }
});

it('a folder batch whose reply names a record id it was not given is asked again, naming it (#1665)', async () => {
  const records = [doc(1, 'Permit A.pdf', { rel: 'Permits/Permit A.pdf' })];
  const wanted: AiDocs['wanted'] = async () => records
    .map((record) => ({ docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name) }));
  const finding = 'f_01HZX3K9Q4V7M2B5N8C1D6E0FG';
  const reply = (call: Call) => s.batches.length === 1
    ? { text: `This is finding ${finding}.`, sources: [] }
    : { text: 'The permit is in force. [^1]', sources: [quotedPage(nth(call, 1), 1, 'in force')] };
  const s = readPermits(records, wanted, { reply });
  val(await s.ai.answer(ask('Anything to add?')));
  expect(s.batches).toHaveLength(2);
  expectAskedAgainNaming(s.batches[0].prompt, s.batches[1].prompt, finding);
});
