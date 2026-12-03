// @vitest-environment node
/**
 * The check agent's tools (agentCheckLoop.ts): a folder opened shows only its direct contents, a find returns paths and
 * summaries and never text, a read attaches documents, and a run that cannot answer says how it ended.
 */
import { describe, expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import { checkAgent, type CheckQuestion } from '../../src/backend/agentCheckLoop';
import { inlineCheckTools, checkToolSpecs } from '../../src/backend/agentCheckTools';
import { inlineTools, toolSpecs } from '../../src/backend/agentPrompts';
import { treeKit } from '../../src/backend/agentTreeKit';
import { ATTACHED, roomPath, shownPath } from '../../src/backend/roomPath';
import type { AgentKit, Ask } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';
import { NOT_GIVEN } from './reviewKit';

/** the settings the agent reads when its caller gives no limits; each test sets the ones it needs */
const setting = vi.hoisted(() => ({ chatTurns: 25, searchPage: 25, compactAt: 125_000, docsPerCall: 8 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get chatTurns() { return setting.chatTurns; },
    get searchPage() { return setting.searchPage; },
    get compactAt() { return setting.compactAt; },
    get docsPerCall() { return setting.docsPerCall; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});

const ITEM = `i_${'a'.repeat(24)}`;
const ITEM_2 = `i_${'b'.repeat(24)}`;
const rec = (n: number, rel: string, summary?: string): DocRecord => ({
  docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name: rel.split('/').pop()!, folder: 'D:/Room', rel,
  size: 1, pages: 3, ...(summary ? { summary } : {}),
});
const MANY = Array.from({ length: 6 }, (_, i) => rec(20 + i, `Many/File ${i}.pdf`));
const RECORDS = [
  rec(1, 'Finance/Credit Agreement.pdf', 'Senior facility, lock-up ratio 1.25x'),
  rec(2, 'Finance/Facilities/Fee Letter.pdf', 'Arrangement fees'),
  rec(3, 'Finance/Facilities/Hedging/ISDA.pdf'),
  rec(4, 'Permits/Permit.pdf', 'Grid connection permit'),
];

type Reply = Record<string, unknown> | null;
type Seen = { prompts: string[]; asks: Ask[] };

/** a kit over RECORDS whose model says what `say` makes of each turn; `shut` are folders closed to the person */
function kitWith(say: (n: number, seen: Seen) => Reply, extra: Partial<AgentKit> = {}) {
  const seen: Seen = { prompts: [], asks: [] };
  const where = (r: DocRecord) => r.rel;
  const tree = () => treeKit({
    dealId: 'd1',
    records: RECORDS,
    shut: new Map([[RECORDS[3].docId, 'Permits']]),
    clean: new Map(),
    where,
    rank: (not, q) => RECORDS.filter((r) => !not.has(r.docId) && r.rel.toLowerCase().includes(q.toLowerCase())),
  });
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      seen.prompts.push(ask.prompt);
      seen.asks.push(ask);
      return say(seen.prompts.length, seen);
    },
    records: () => RECORDS,
    where,
    tree,
    send: async (sent: { rec: DocRecord }[]) => ({
      files: sent.map((s) => s.rec.docId), listing: sent.map((s) => s.rec.rel).join('\n'), got: sent,
    }),
    fit: async (_text: string, cited: { doc?: unknown; page?: unknown; quote?: unknown }[] | undefined,
      sent: { dealId: string; rec: DocRecord }[]) => ({
      text: '',
      sources: (cited ?? []).flatMap((c) => sent.filter((s) => s.rec.docId === c.doc).map((s) => ({
        dealId: s.dealId, docId: s.rec.docId, doc: s.rec.rel, loc: `p. ${c.page}`, quote: String(c.quote ?? ''),
      }))),
    }),
    rules: 'Rules.',
    now: () => 0,
    ...extra,
  } as unknown as AgentKit;
  return { kit, seen };
}

const question = (extra: Partial<CheckQuestion> = {}): CheckQuestion => ({
  deals: ['d1'], withDeal: false, model: 'standard', message: `Items:\n${ITEM}: Credit agreement`, about: '',
  history: '', must: {}, items: [ITEM, ITEM_2], ...extra,
});
const agent = (kit: AgentKit, turns = 6) => checkAgent(kit, { turns, width: 2, searchPage: 25 });
const folder = (path?: string, page?: number) => ({ tool: 'open_folder', folder: path, page });
const find = (query: string, page?: number) => ({ tool: 'find', query, page });
const answerOf = (...items: Record<string, unknown>[]) => ({ items });
/** what the tool handed back in turn `n`'s prompt: turn 2 holds turn 1's result */
const resultOf = (seen: Seen, n: number) => seen.prompts[n - 1];

describe('the check agent offers its own tools', () => {
  it('names open_folder, find, read and answer, in the reply block and as function tools', () => {
    const names = checkToolSpecs(8).map((t) => t.name);
    expect(names).toEqual(['open_folder', 'find', 'read', 'answer']);
    for (const name of names.filter((n) => n !== 'answer')) expect(inlineCheckTools(8)).toContain(`"${name}"`);
  });

  it('leaves the chat agent’s tools as they were', () => {
    expect(toolSpecs(8).map((t) => t.name)).toEqual(['search', 'read', 'folder', 'brief', 'answer']);
    expect(inlineTools(8)).toContain('"tool": "folder"');
  });
});

describe('a check run', () => {
  it.each(['partial', 'failed', 'capped'] as const)('keeps item citations after a %s correction', async (end) => {
    const doc = RECORDS[0];
    const read = { tool: 'read', docs: [doc.rel] };
    const item = (id: string, quote: string) => ({ id, result: 'ok', where: [{ doc: doc.docId, page: 1, quote }] });
    const original = 'Unconfirmed margin';
    const corrected = 'Confirmed margin';
    const unchanged = 'Confirmed interest terms';
    const first = answerOf(item(ITEM, original), item(ITEM_2, unchanged));
    const correction = end === 'partial' ? answerOf(item(ITEM, corrected)) : end === 'failed' ? null : read;
    const { kit } = kitWith((turn) => [read, first, correction][turn - 1]);
    const fitSources = kit.fit;
    kit.fit = async (...args) => {
      const fitted = await fitSources(...args);
      for (const source of fitted.sources) {
        if (source.quote === original) source.quoteUnconfirmed = true;
      }
      return fitted;
    };
    const result = await agent(kit, 3).check(question());
    expect(result).toMatchObject({
      outcome: 'answered',
      items: [
        { id: ITEM, result: 'ok', where: [{ quote: end === 'partial' ? corrected : original }] },
        { id: ITEM_2, result: 'ok', where: [{ quote: unchanged }] },
      ],
    });
  });

  it.each([folder('Attachments'), find('SPA v1')])('names the shared newest attachment in $tool', async (tool) => {
    const records = [
      { ...rec(10, 'd2/office/old.pdf'), folder: ATTACHED, name: 'SPA v1.pdf' },
      { ...rec(11, 'd2/office/new.pdf'), folder: ATTACHED, name: 'SPA v2.pdf' },
      { ...rec(12, 'd2/laptop/other.pdf'), folder: ATTACHED, name: 'SPA v2.pdf' },
    ];
    const where = (record: DocRecord) => shownPath(record, 'Attachments');
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return tool;
      if (turn === 2) {
        const handle = /newest is Attachments\/SPA v2\.pdf \(id: ([^)]+)\)/.exec(resultOf(seen, 2))?.[1];
        return { tool: 'read', docs: [handle ?? 'Attachments/SPA v2.pdf'] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where,
      tree: () => treeKit({
        dealId: 'd2', records, shut: new Map(), clean: new Map(), where,
        rank: (_not, query) => records.filter((record) => record.name.includes(query)),
      }),
    });
    const done = await agent(kit).check(question({ withDeal: true, deals: ['d1', 'd2'] }));
    const shown = resultOf(seen, 2);
    expect(shown).toContain(`newest is Attachments/SPA v2.pdf (id: d2/${records[1].docId})`);
    expect(shown).not.toContain('d1/doc_');
    expect(shown).not.toMatch(/@attachments|d2\/office|d2\/laptop/);
    expect(done.docs).toEqual([records[1].docId]);
  });

  it.each([
    { tool: 'open_folder', withDeal: false },
    { tool: 'open_folder', withDeal: true },
    { tool: 'find', withDeal: false },
    { tool: 'find', withDeal: true },
  ])('$tool lists readable handles for duplicate attachment paths (with deal: $withDeal)',
    async ({ tool, withDeal }) => {
      const attachments = ['office', 'laptop'].map((install, index) => ({
        ...rec(10 + index, `d1/${install}/file.pdf`), folder: ATTACHED, name: 'SPA.pdf',
      }));
      const where = (record: DocRecord) => shownPath(record, 'Attachments');
      const listingTool = tool === 'find' ? find('SPA') : folder('Attachments');
      const { kit, seen } = kitWith((turn, seen) => {
        if (turn === 1) return listingTool;
        if (turn === 2) {
          const handles = [...resultOf(seen, 2).matchAll(/Attachments\/SPA\.pdf \(id: ([^)]+)\)/g)];
          const handle = handles[1]?.[1];
          return { tool: 'read', docs: handle ? [handle] : [] };
        }
        return answerOf({ id: ITEM, result: 'gap' });
      }, {
        where,
        tree: () => treeKit({
          dealId: 'd1', records: attachments, shut: new Map(), clean: new Map(), where, rank: () => attachments,
        }),
      });
      const done = await agent(kit).check(question({ withDeal, deals: withDeal ? ['d1', 'd2'] : ['d1'] }));
      for (const attachment of attachments) {
        const handle = withDeal ? `d1/${attachment.docId}` : attachment.docId;
        expect(resultOf(seen, 2)).toContain(`Attachments/SPA.pdf (id: ${handle})`);
      }
      expect(done.docs).toEqual([attachments[1].docId]);
    });

  it.each([folder('Room/Legal'), find('SPA')])('reads a shared room path via the handle from $tool', async (tool) => {
    const records = [
      { ...rec(10, 'Legal/SPA.pdf'), folder: 'D:/Deal/Room' },
      { ...rec(11, 'Legal/spa.pdf'), folder: 'E:/Archive/Room' },
    ];
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return tool;
      if (turn === 2) {
        const handle = /Room\/Legal\/spa\.pdf \(id: ([^)]+)\)/.exec(resultOf(seen, 2))?.[1];
        return { tool: 'read', docs: handle ? [handle] : [] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where: roomPath,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where: roomPath, rank: () => records,
      }),
    });
    const done = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain(`Room/Legal/SPA.pdf (id: ${records[0].docId})`);
    expect(resultOf(seen, 2)).toContain(`Room/Legal/spa.pdf (id: ${records[1].docId})`);
    expect(done.docs).toEqual([records[1].docId]);
  });

  it('looks up shared handles once for 2,000 documents, leaving unique paths without handles', async () => {
    const records = Array.from({ length: 2_000 }, (_, index) => {
      const name = index < 200 ? `Shared ${index % 100}.pdf` : `Unique ${index}.pdf`;
      return { ...rec(index, `d1/install-${index}/file.pdf`), name, folder: ATTACHED };
    });
    const display = (record: DocRecord) => shownPath(record, 'Attachments');
    const where = vi.fn(display);
    const tools = [folder('Attachments'), find('Unique 201'), answerOf({ id: ITEM, result: 'gap' })];
    const { kit, seen } = kitWith((turn) => tools[turn - 1], {
      where,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where: display,
        rank: (_not, query) => records.filter((record) => record.name.includes(query)),
      }),
    });
    await checkAgent(kit, { turns: 6, width: 2, searchPage: 2_000 }).check(question());
    const listing = resultOf(seen, 2);
    expect(listing.match(/ \(id: /g)).toHaveLength(200);
    expect(listing).toContain('Attachments/Shared 99.pdf (id: ');
    expect(listing).toContain('Attachments/Unique 1999.pdf');
    expect(listing).not.toContain('Attachments/Unique 1999.pdf (id: ');
    expect(resultOf(seen, 3)).toContain('Attachments/Unique 201.pdf');
    expect(resultOf(seen, 3)).not.toContain('Attachments/Unique 201.pdf (id: ');
    expect(where).toHaveBeenCalledTimes(records.length);
  });

  it('searches nothing before the first turn', async () => {
    const { kit, seen } = kitWith(() => answerOf({ id: ITEM, result: 'gap', need: 'x' }));
    await agent(kit).check(question());
    expect(seen.prompts).toHaveLength(1);
    expect(seen.prompts[0]).not.toContain('You searched');
    expect(seen.prompts[0]).toContain(`${ITEM}: Credit agreement`);
  });

  it('opens a folder to its direct contents: subfolders with counts, files with summaries, no text', async () => {
    const { kit, seen } = kitWith((n) => (n === 1 ? folder('Finance') : answerOf({ id: ITEM, result: 'gap' })));
    await agent(kit).check(question());
    const shown = resultOf(seen, 2);
    expect(shown).toContain('Finance/Facilities — 2 documents');
    expect(shown).toContain('Finance/Credit Agreement.pdf — Senior facility, lock-up ratio 1.25x');
    expect(shown).not.toContain('Fee Letter.pdf');
  });

  it.each(['Attachments', 'Attachments (in the app)'])('names %s in the activity step', async (label) => {
    const path = `${label}/Side letter.pdf`;
    const attachment = rec(5, path);
    const { kit, seen } = kitWith((n) => n === 1 ? folder(label) : answerOf({ id: ITEM, result: 'gap' }), {
      tree: () => treeKit({
        dealId: 'd1', records: [attachment], shut: new Map(), clean: new Map(),
        where: () => path, rank: () => [],
      }),
    });
    const check = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain(path);
    expect(check.research.steps).toContainEqual(expect.objectContaining({
      text: `Opened “${label}”`, result: '1 document directly in it', done: true,
    }));
  });

  it('gives the top level for a folder that is not there, and never opens a closed one', async () => {
    const { kit, seen } = kitWith((n) => (n === 1 ? folder('Nowhere') : answerOf({ id: ITEM, result: 'gap' })));
    await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain('No folder “Nowhere”');
    expect(resultOf(seen, 2)).toContain('Finance — 3 documents');
    expect(resultOf(seen, 2)).not.toContain('Permits');
  });

  it('tells a folder opened already from one spelled in other capitals, which is no folder of the deal', async () => {
    const say = [folder('Finance'), folder('finance'), folder('Finance')];
    const { kit, seen } = kitWith((n) => say[n - 1] ?? answerOf({ id: ITEM, result: 'gap' }));
    await agent(kit).check(question());
    expect(resultOf(seen, 3)).toContain('No folder “finance”');
    expect(resultOf(seen, 3)).not.toContain('already');
    expect(resultOf(seen, 4)).toContain('You opened “Finance” already');
  });

  it('finds documents by their paths with summaries, and says a repeated find was made already', async () => {
    const { kit, seen } = kitWith((n) => (n <= 2 ? find('facilities') : answerOf({ id: ITEM, result: 'gap' })));
    await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain('Finance/Facilities/Fee Letter.pdf — Arrangement fees');
    expect(resultOf(seen, 3)).toContain('already');
  });

  it('names a closed folder whose documents answered the words, never what is in it', async () => {
    const { kit, seen } = kitWith((n) => (n === 1 ? find('permit') : answerOf({ id: ITEM, result: 'gap' })));
    const done = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain('Permits');
    expect(resultOf(seen, 2)).not.toContain('Grid connection');
    expect(done.closed).toEqual(['Permits']);
    expect(done.trail).toEqual([{ q: 'permit', n: 0 }]);
  });

  it('answers with the places that stand, and ends “answered”', async () => {
    const doc = RECORDS[0].docId;
    const { kit } = kitWith((n) => (n === 1
      ? { tool: 'read', docs: ['Finance/Credit Agreement.pdf'] }
      : answerOf({ id: ITEM, result: 'ok', where: [{ doc, page: 2, quote: 'lock-up 1.25x' }] })));
    const done = await agent(kit).check(question());
    expect(done.outcome).toBe('answered');
    expect(done.items).toHaveLength(1);
    expect(done.items[0]).toMatchObject({ id: ITEM, result: 'ok' });
    expect(done.items[0].where[0]).toMatchObject({ docId: doc, loc: 'p. 2' });
  });

  it('ends “capped”, with the steps it took, when its last turn still asks for a tool', async () => {
    const { kit } = kitWith((n) => find(`word${n}`));
    const done = await agent(kit, 3).check(question());
    expect(done.outcome).toBe('capped');
    expect(done.trail.map((t) => t.q)).toEqual(['word1', 'word2']);
    expect(done.research.steps).toHaveLength(2);
  });

  it('ends “failed” for an empty reply and for an answer with no items', async () => {
    expect((await agent(kitWith(() => null).kit).check(question())).outcome).toBe('failed');
    expect((await agent(kitWith(() => answerOf()).kit).check(question())).outcome).toBe('failed');
  });

  it('ends “failed” when the service fails, and throws when it cannot be reached', async () => {
    const broken = (code: string) => kitWith(() => null, {
      askJson: async () => { throw Object.assign(new Error('x'), { code }); },
    }).kit;
    expect((await agent(broken('cutoff')).check(question())).outcome).toBe('failed');
    await expect(agent(broken('unreachable')).check(question())).rejects.toThrow();
  });

  it('refuses a reply that names an item or a document it was not given, so it is asked again', async () => {
    const { kit, seen } = kitWith(() => answerOf({ id: ITEM, result: 'gap' }));
    await agent(kit).check(question());
    const unusable = seen.asks[0].unusable!;
    const stranger = `i_${'c'.repeat(24)}`;
    expect(await unusable(JSON.stringify(answerOf({ id: stranger, result: 'gap' })))).toMatch(NOT_GIVEN);
    expect(await unusable(JSON.stringify(answerOf({ id: ITEM, result: 'ok', where: [{ doc: RECORDS[0].docId }] }))))
      .toMatch(NOT_GIVEN);
    expect(await unusable(JSON.stringify(answerOf({ id: ITEM, result: 'gap' })))).toBe(false);
  });

  it('attaches no more than the width, and only an attached document can be cited', async () => {
    const names = RECORDS.slice(0, 3).map((r) => r.rel);
    const gap = answerOf({ id: ITEM, result: 'gap' });
    const { kit, seen } = kitWith((n) => (n === 1 ? { tool: 'read', docs: names } : gap));
    await agent(kit).check(question());
    const unusable = seen.asks[1].unusable!;
    const cite = (doc: string) => JSON.stringify(answerOf({ id: ITEM, result: 'ok', where: [{ doc, page: 1 }] }));
    expect(await unusable(cite(RECORDS[1].docId))).toBe(false);
    expect(await unusable(cite(RECORDS[2].docId))).toMatch(NOT_GIVEN);
  });

  it('tells the model when it asked to read more documents than are attached at once', async () => {
    const names = RECORDS.slice(0, 3).map((r) => r.rel);
    const gap = answerOf({ id: ITEM, result: 'gap' });
    const { kit, seen } = kitWith((n) => (n === 1 ? { tool: 'read', docs: names } : gap));
    await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain('Not attached:');
  });

  it('keeps a document that could not be put in the store, tells the model, and cites nothing from it', async () => {
    const away = RECORDS[0].docId;
    const gap = answerOf({ id: ITEM, result: 'gap' });
    const { kit, seen } = kitWith((n) => (n === 1 ? { tool: 'read', docs: ['Finance/Credit Agreement.pdf'] } : gap), {
      send: async (sent: { rec: DocRecord }[]) => ({
        files: [], listing: '', got: sent.filter((s) => s.rec.docId !== away),
      }),
    } as never);
    const done = await agent(kit).check(question());
    expect(done.unread).toEqual([away]);
    expect(resultOf(seen, 2)).toContain('could not be read just now');
    expect(done.docs).toEqual([]);
  });

  it('reads only what the person may open', async () => {
    const { kit, seen } = kitWith((n) => (n === 1
      ? { tool: 'read', docs: ['Permits/Permit.pdf'] } : answerOf({ id: ITEM, result: 'gap' })));
    await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain('Not found: Permits/Permit.pdf');
  });

  it('retries an unread document by handle when its path is shared', async () => {
    const records = ['office', 'laptop'].map((install, index) => ({
      ...rec(10 + index, `d1/${install}/file.pdf`), folder: ATTACHED, name: 'SPA.pdf',
    }));
    const away = records[1].docId;
    const where = (record: DocRecord) => shownPath(record, 'Attachments');
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return { tool: 'read', docs: [away] };
      if (turn === 2) {
        const handle = /Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(resultOf(seen, 2))?.[1];
        const check = seen.asks[1].unusable!;
        expect(check(JSON.stringify([{ name: 'read', args: { docs: [handle] } }]))).toBe(false);
        expect(check(JSON.stringify({ tool: 'read', docs: [records[0].docId] }))).toMatch(NOT_GIVEN);
        const cited = answerOf({ id: ITEM, result: 'ok', where: [{ doc: handle, page: 1 }] });
        expect(check(JSON.stringify(cited))).toMatch(NOT_GIVEN);
        return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where, rank: () => records,
      }),
      send: async (sent) => ({
        files: [], listing: '', got: seen.prompts.length === 1 ? [] : sent,
      }),
    });
    const done = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain(`Attachments/SPA.pdf (id: ${away})`);
    expect(done.docs).toEqual([away]);
  });
});

describe('with no limits from its caller, the check agent reads the control file', () => {
  it.each([2, 3, 5])('works %i turns, as limits.chatTurns says, and then ends capped', async (turns) => {
    setting.chatTurns = turns;
    const { kit } = kitWith((n) => find(`word${n}`));
    const done = await checkAgent(kit).check(question());
    expect(done.outcome).toBe('capped');
    expect(done.trail).toHaveLength(turns - 1);
    setting.chatTurns = 25;
  });

  /** a folder of six files, more than a page of the settings below */
  const many = () => treeKit({
    dealId: 'd1', records: MANY, shut: new Map(), clean: new Map(), where: (r) => r.rel, rank: () => [],
  });
  it.each([1, 2, 4])('lists %i files of a folder to a page, as limits.searchPage says', async (page) => {
    setting.searchPage = page;
    const { kit, seen } = kitWith((n) => (n === 1 ? folder('Many') : answerOf({ id: ITEM, result: 'gap' })),
      { tree: many } as Partial<AgentKit>);
    await checkAgent(kit).check(question());
    expect(resultOf(seen, 2).split('\n').filter((l) => /^ {2}Many\//.test(l))).toHaveLength(page);
    setting.searchPage = 25;
  });

  it('keeps a folder listing within half of what limits.compactAt lets a conversation hold', async () => {
    const listed = async () => {
      const { kit, seen } = kitWith((n) => (n === 1 ? folder('Many') : answerOf({ id: ITEM, result: 'gap' })),
        { tree: many } as Partial<AgentKit>);
      await checkAgent(kit).check(question());
      return resultOf(seen, 2).split('\n').filter((l) => /^ {2}Many\//.test(l)).length;
    };
    expect(await listed()).toBe(6);
    setting.compactAt = 40;
    const cut = await listed();
    setting.compactAt = 125_000;
    expect(cut).toBeGreaterThan(0);
    expect(cut).toBeLessThan(6);
  });

  it.each([1, 3])('shows %i documents of a find to a page, as limits.docsPerCall says', async (width) => {
    setting.docsPerCall = width;
    const { kit, seen } = kitWith((n) => (n === 1 ? find('e') : answerOf({ id: ITEM, result: 'gap' })));
    await checkAgent(kit).check(question());
    expect(resultOf(seen, 2).split('\n').filter((l) => /\.pdf/.test(l))).toHaveLength(width);
    setting.docsPerCall = 8;
  });

  it.each([2, 4])('has the chat agent work %i turns, as limits.chatTurns says', async (turns) => {
    setting.chatTurns = turns;
    const { kit, seen } = kitWith((n) => ({ tool: 'search', what: 'qa', query: `lock-up ${n}` }), {
      words: () => new Set(['lock']), questions: async () => [], dealName: async () => 'Deal',
    });
    await chatAgent(kit).answer(question());
    setting.chatTurns = 25;
    expect(seen.prompts).toHaveLength(turns);
  });
});

describe('a check run stops using tools once the same call has been refused twice', () => {
  /** a model that makes `tool` on every turn, the same each time, until it is told to answer with no tool */
  const insists = (tool: Record<string, unknown>) => (n: number, seen: Seen) =>
    (seen.prompts[n - 1].includes('with no tool')
      ? answerOf({ id: ITEM, result: 'gap' })
      : { ...tool, notes: `try ${n}` });

  it('a find with no words, asked again, makes the third turn the last', async () => {
    const { kit, seen } = kitWith(insists({ tool: 'find' }));
    const done = await agent(kit, 25).check(question());
    expect(seen.prompts).toHaveLength(3);
    expect(seen.prompts[2]).toContain('The same call failed twice');
    expect(done.outcome).toBe('answered');
  });

  it('a folder that is not there, opened twice, ends the tools', async () => {
    const { kit, seen } = kitWith(insists(folder('Nowhere')));
    expect((await agent(kit, 25).check(question())).outcome).toBe('answered');
    expect(seen.prompts).toHaveLength(3);
  });

  it('a page past the last of a folder, or of a find, asked twice, ends the tools', async () => {
    for (const past of [folder('Finance', 9), find('Finance', 9)]) {
      const { kit, seen } = kitWith(insists(past));
      expect((await agent(kit, 25).check(question())).outcome).toBe('answered');
      expect(seen.prompts).toHaveLength(3);
    }
  });

  it('a read of names that are not there, asked twice, ends the tools', async () => {
    const { kit, seen } = kitWith(insists({ tool: 'read', docs: ['Missing.pdf'] }));
    expect((await agent(kit, 25).check(question())).outcome).toBe('answered');
    expect(seen.prompts).toHaveLength(3);
  });

  it('arguments that could not be read are told to the model, and twice ends the tools', async () => {
    const { kit, seen } = kitWith(insists({ tool: 'unreadable-arguments', called: 'find' }));
    expect((await agent(kit, 25).check(question())).outcome).toBe('answered');
    expect(seen.prompts).toHaveLength(3);
    expect(seen.prompts[1]).toContain('The arguments of your call to "find" could not be read');
  });

  it('a tool asked on the last turn after that still ends capped', async () => {
    const { kit, seen } = kitWith(() => ({ tool: 'find' }));
    const done = await agent(kit, 25).check(question());
    expect(done.outcome).toBe('capped');
    expect(seen.prompts).toHaveLength(3);
  });

  it('different finds that found nothing do not end the tools', async () => {
    const { kit } = kitWith((n) => (n < 6 ? find(`nothing${n}`) : answerOf({ id: ITEM, result: 'gap' })));
    const done = await agent(kit, 25).check(question());
    expect(done.outcome).toBe('answered');
    expect(done.trail).toHaveLength(5);
  });
});
