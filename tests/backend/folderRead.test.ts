// @vitest-environment node
/**
 * Asking the chat to read a whole folder: which folder a name means, the ranked list of its documents, and
 * reading them a batch at a time, at realistic scale (a data room of 700 documents, 400 of them in the folder).
 */
import { describe, it, expect, vi } from 'vitest';
import { control } from '../../src/control';

const setting = vi.hoisted(() => ({ folderAtOnce: 3, folderChatsKept: 30 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get folderAtOnce() { return setting.folderAtOnce; },
    get folderChatsKept() { return setting.folderChatsKept; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});
import { nodeAi, type AiOptions } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo } from '../adapters/memRepo';
import { tooLong } from '../../src/backend/limits';
import type { DocRecord } from '../../src/backend/documents';
import type { Folder } from '../../src/backend/logRepository';
import { ATTACHED, attachedRoomFor } from '../../src/backend/roomPath';
import { folderKey, foldersOf, matchFolders } from '../../src/backend/folderList';

class Mem implements Folder { files = new Map<string, string>(); list() { return [...this.files.keys()]; } size(n: string) { return this.files.get(n)?.length ?? -1; } read(n: string) { return this.files.get(n) ?? null; } append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); } write(n: string, t: string) { this.files.set(n, t); } }
type Call = { model: string; system?: string; prompt: string; files: { id: string; name: string; text: string }[] };
let t = 0; const clock = () => new Date(Date.UTC(2026, 10, 16, 9, 0, 0, t++)).toISOString();
let n = 0;
const doc = (rel: string, extra: Partial<DocRecord> = {}): DocRecord => ({ docId: `doc_${String(++n).padStart(24, '0')}`, hash: 'h', name: rel.split('/').pop()!, folder: 'D:/Rooms/VDR', rel, size: 1, pages: 10, ...extra });

/** 400 permits (one of them the interconnection permit, which matters most), 300 other documents, and a folder named like the permits one inside another */
function room() {
  const permits = Array.from({ length: 399 }, (_v, i) => doc(`07. Permits/Local/Permit ${String(i + 1).padStart(3, '0')}.pdf`, { summary: `Local permit number ${i + 1}.` }));
  const grid = doc('07. Permits/Interconnection permit.pdf', { summary: 'Interconnection permit, expiry 2031.' });
  const other = Array.from({ length: 300 }, (_v, i) => doc(`03. Finance/Report ${i + 1}.pdf`, { summary: 'A finance report.' }));
  return { all: [...other, ...permits, grid] };
}

const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const isPriority = (c: Call) => c.prompt.includes('In what order should they be read?');
const isBatch = (c: Call) => c.prompt.includes('which is being read a batch at a time');
/** the ids a batch's listing gives its documents, in order (#1162) */
const listed = (c: Call) =>
  [...c.prompt.matchAll(/^((?:\w+\/)?doc_[0-9a-f]{24}): (.*?)(?: \(\d+ pages\))?$/gm)].map((m) => ({
    tag: m[1],
    path: m[2],
  }));

function setup(recs: DocRecord[], turn: (c: Call, n: number) => unknown, more: Partial<AiOptions> & { reads?: (c: Call, n: number) => unknown; talks?: boolean } = {}) {
  const turns: Call[] = []; const priorities: Call[] = []; const batches: Call[] = []; const others: Call[] = [];
  const { reads = () => ({ text: '', sources: [] }), talks = false, ...options } = more;
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    const r = isTurn(call) ? (turns.push(call), turn(call, turns.length)) : isPriority(call) ? (priorities.push(call), { order: [] }) : isBatch(call) ? (batches.push(call), reads(call, batches.length)) : (others.push(call), call.prompt.includes('It cannot be read as written') ? 'still not JSON' : { text: '', sources: [] });
    const got = await r; return typeof got === 'string' ? got : JSON.stringify(got);
  });
  if (!talks) (svc as { converse?: unknown }).converse = undefined;      // a service that keeps no conversations, unless `talks`
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const ai = nodeAi({
    service: svc,
    keeper,
    repo: memRepo(clock),
    clock,
    docs: {
      attachedRoom: (d) => attachedRoomFor(d === 'd1' ? recs : []),
      records: (d) => (d === 'd1' ? recs : []),
      wanted: async (_d, ids) =>
        recs
          .filter((r) => ids.includes(r.docId))
          .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
    },
    width: 8,
    ...options,
  });
  return { ai, svc, turns, priorities, batches, others };
}
const ask = (message: string) => ({ dealId: 'd1', message, history: [], model: 'standard' });

describe('which folder a name means', () => {
  const dirs = foldersOf(['VDR/07. Permits/Local/A.pdf', 'VDR/07. Permits/B.pdf', 'VDR/03. Finance/Permits/C.pdf', 'VDR/Permits - Environmental/D.pdf', 'VDR/Old/E.pdf']);
  it('compares names as people say them: no leading number, no case, no word "folder"', () => {
    expect(folderKey('04.1. Permits')).toBe('permits'); expect(folderKey('the Permits folder')).toBe('permits'); expect(folderKey('Site_Photos')).toBe('site photos');
    expect(matchFolders(dirs, 'permits')).toEqual(['VDR/03. Finance/Permits', 'VDR/07. Permits']);
    expect(matchFolders(dirs, 'Permits folder')).toEqual(['VDR/03. Finance/Permits', 'VDR/07. Permits']);
  });
  it('a path says which one; a folder inside a match is read with it', () => {
    expect(matchFolders(dirs, 'Finance/Permits')).toEqual(['VDR/03. Finance/Permits']);
    expect(matchFolders(dirs, '07 Permits > Local')).toEqual(['VDR/07. Permits/Local']);
    expect(matchFolders([...dirs, 'VDR/07. Permits/Permits'], '07. Permits')).toEqual(['VDR/07. Permits']);
  });
  it('failing a whole name, a folder whose own name has every word said; nothing for a name that is not there', () => {
    expect(matchFolders(dirs, 'environmental permits')).toEqual(['VDR/Permits - Environmental']);
    expect(matchFolders(dirs, 'insurance')).toEqual([]); expect(matchFolders(dirs, ' / ')).toEqual([]);
  });
});

describe('folder names in any alphabet (#1154)', () => {
  it('keeps the letters of any alphabet in a name', () => {
    expect(folderKey('Verträge')).toBe('verträge');
    expect(folderKey('合同')).not.toBe('');
    expect(folderKey('Договоры')).not.toBe('');
    expect(folderKey('合同')).not.toBe(folderKey('Договоры'));
  });
  it('finds a folder named with letters outside a-z', () => {
    const dirs = foldersOf(['VDR/04. Verträge/A.pdf', 'VDR/05. Договоры/B.pdf', 'VDR/Finance/C.pdf']);
    expect(matchFolders(dirs, 'the Verträge folder')).toEqual(['VDR/04. Verträge']);
    expect(matchFolders(dirs, 'договоры')).toEqual(['VDR/05. Договоры']);
  });
});

describe('"O&M" and "OM" in folder names', () => {
  it('match alike, as the search index words compare them (#1161)', () => {
    const dirs = foldersOf(['VDR/O&M/A.pdf', 'VDR/OM/B.pdf']);
    expect(matchFolders(dirs, 'the O&M folder')).toEqual(['VDR/O&M', 'VDR/OM']);
  });
});

describe('a number set aside from a folder name', () => {
  it('is set aside as folderKey does: "2024-25 Budget" is "Budget", so "25 budget" names both', () => {
    const dirs = foldersOf(['VDR/2024-25 Budget/A.pdf', 'VDR/Budget/B.pdf']);
    expect(matchFolders(dirs, '25 budget')).toEqual(['VDR/2024-25 Budget', 'VDR/Budget']);
  });
});

describe('a file attached in the app, in a folder read (#1678)', () => {
  const attached = () => doc('d1/office/doc_attached.pdf', { folder: ATTACHED, name: 'Side letter.pdf' });
  const asked = async (named = 'the attachments folder') => {
    const recs = [attached(), doc('Exhibits/Cover.pdf'), doc('Finance/Report.pdf')];
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: named } : { text: 'ok', sources: [] }));
    const r = await s.ai.answer(ask('Review the attachments folder'));
    return { s, steps: r.ok ? r.value.research!.steps : [] };
  };

  it('shows the folder as Attachments, never by its marker, deal or install', async () => {
    const { s, steps } = await asked();
    const shown = [...steps.map((x) => x.text), s.turns[1].prompt.split('\n\nThis is turn')[0]].join('\n');
    expect(steps.some((x) => x.text.includes('Attachments'))).toBe(true);
    expect(shown).toContain('documents in Attachments read');
    expect(shown).not.toMatch(/@attachments|d1\/office|doc_attached/);
  });

  it('reads the attached file when the model names the folder it was shown, without echoing it', async () => {
    const { s, steps } = await asked('@attachments/d1/office');
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(read).toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps.map((x) => x.text).join('\n')).not.toMatch(/@attachments|d1|office|doc_attached/);
  });

  it('shows no marker or ids in the step when the folder it was shown has nothing attached', async () => {
    const folder = '@attachments/d1/office';
    const reply = (_c: unknown, k: number) => (k === 1 ? { tool: 'folder', folder } : { text: 'ok', sources: [] });
    const s = setup([doc('Finance/Report.pdf')], reply);
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps : [];
    expect(steps.map((x) => x.text).join('\n')).not.toMatch(/@attachments|d1|office/);
  });

  it('names the folder Attachments in the step when asked for the marker alone', async () => {
    const folder = '@attachments';
    const reply = (_c: unknown, k: number) => (k === 1 ? { tool: 'folder', folder } : { text: 'ok', sources: [] });
    const s = setup([attached(), doc('Finance/Report.pdf')], reply);
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps : [];
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(read).toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps.some((x) => x.text === 'Listed the documents in “Attachments” by priority')).toBe(true);
    expect(steps.map((x) => x.text).join('\n')).not.toMatch(/@attachments/);
  });

  it('reads a data room folder really named @attachments as asked, not as Attachments', async () => {
    const recs = [doc('@attachments/Legal/A.pdf'), doc('@attachments/Finance/B.pdf'), doc('Attachments/C.pdf')];
    const folder = '@attachments/Legal';
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder } : { text: 'ok', sources: [] }));
    await s.ai.answer(ask('Review the legal folder'));
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(read).toEqual(['VDR/@attachments/Legal/A.pdf']);
  });

  // passed before #1678 too: it guards that the lookup by the name Attachments keeps finding the attached file
  it('reads the attached file when its folder is asked for by that name', async () => {
    const { s } = await asked();
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
  });
});

describe('the attached folder beside a data-room folder named Attachments, in a folder read (#1678)', () => {
  const IN_APP = 'Attachments (in the app)';
  const side = () => doc('d1/office/doc_side.pdf', { folder: ATTACHED, name: 'Side letter.pdf' });
  const other = () => doc('d2/office/doc_other.pdf', { folder: ATTACHED, name: 'Other.pdf' });
  /** deal d1 has a data-room folder Attachments, deal d2 has none; each has a file attached in the app */
  const deals = () => ({ d1: [side(), doc('Attachments/Cover.pdf')], d2: [other(), doc('Finance/Report.pdf')] });
  const readTwo = async (named: string, dealIds = ['d1', 'd2'], faulty = false) => {
    const byDeal: Record<string, DocRecord[]> = deals();
    const all = Object.values(byDeal).flat();
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: named } : { text: 'ok', sources: [] });
    // `faulty`: the data room cannot be read just as the folder is looked for (not elsewhere in the answer)
    let seen: ReturnType<NonNullable<typeof s.ai.research>> | undefined;
    const records = (d: string) => {
      if (faulty && new Error().stack?.includes('folderList')) {
        seen = s.ai.research!('run-1');
        throw new Error('the data room could not be read');
      }
      return byDeal[d] ?? [];
    };
    const bytes = () => new Uint8Array();
    const wanted = async (_d: string, ids: string[]) =>
      all.filter((r) => ids.includes(r.docId)).map((r) => ({ docId: r.docId, name: r.name, read: bytes }));
    const s = setup([], reply, { docs: { attachedRoom: (d) => attachedRoomFor(byDeal[d] ?? []), records, wanted } });
    const message = 'Review the attachments folder';
    const asking = { dealIds, message, history: [], model: 'standard', runId: 'run-1' };
    const r = await s.ai.answer(asking);
    const got = faulty ? await seen! : r.ok ? { ok: true as const, value: r.value.research ?? null } : r;
    const steps = got.ok && got.value ? got.value.steps.map((x) => x.text) : [];
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    return { s, steps, read };
  };

  it('reads the clashing deal\'s data room and the other deal\'s attached file, asked for Attachments', async () => {
    const { steps, read } = await readTwo('Attachments');
    expect(read).toContain('VDR/Attachments/Cover.pdf');
    expect(read).toContain('@attachments/d2/office/Other.pdf');
    expect(read).not.toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps).toContain('Listed the documents in “Attachments” by priority');
  });

  it('reads only the attached file of the deal with the clash when asked for its in-app name', async () => {
    const { steps, read } = await readTwo(IN_APP);
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
  });

  it('reads the attached file for the marker form and names the folder matched, never the marker', async () => {
    const { steps, read } = await readTwo('@attachments/d1/office', ['d1']);
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
    expect(steps.join('\n')).not.toMatch(/@attachments|d1|office/);
  });

  it('names each folder the marker form matched in two deals, each by its own name', async () => {
    const { steps, read } = await readTwo('@attachments/d1/office');
    expect(read).toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps).toContain(`Listed the documents in “${IN_APP}; Attachments” by priority`);
    expect(steps.join('\n')).not.toMatch(/@attachments/);
  });

  it('names the in-app folder, not the asked name, when the clash sits only in a copy of a document', async () => {
    const copy = { folder: 'D:/Rooms/Attachments', rel: 'Cover.pdf', name: 'Cover.pdf' };
    const cover = doc('Legal/Cover.pdf', { copies: [copy] });
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: 'Attachments' } : { text: 'ok', sources: [] });
    const s = setup([side(), cover], reply);
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps.map((x) => x.text) : [];
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
    expect(steps.join('\n')).not.toContain('“Attachments”');
  });

  it('uses the room name the documents service gives, as it counts every record of the deal', async () => {
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: 'Attachments' } : { text: 'ok', sources: [] });
    const recs = [side(), doc('Legal/Cover.pdf')];
    const wanted = async () => recs.map((r) => ({ docId: r.docId, name: r.name, read: () => new Uint8Array() }));
    const docs = { records: () => recs, wanted, attachedRoom: () => IN_APP };
    const s = setup([], reply, { docs });
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps.map((x) => x.text) : [];
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
  });

  it('shows no guessed name or marker in the step when the read throws', async () => {
    const { steps } = await readTwo('@attachments/d1/office', ['d1'], true);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.join('\n')).not.toMatch(/@attachments|d1|office/);
    expect(steps.join('\n')).not.toContain('“Attachments”');
  });
});

/** a model's room at the default `limits.compactAt`, in characters (agent.ts `Answering`) */
const DEFAULT_ROOM = (125_000 * control.limits.charsPerToken) / 2;
/** the room at a stand-in `compactAt` of this many tokens */
const roomAt = (compactAt: number) => (compactAt * control.limits.charsPerToken) / 2;

/** a batch's reply that finds something in each of its documents, at length */
const everyDocumentSays = (c: Call) => {
  const l = listed(c);
  const conditions = 'conditions on noise, dust, water use, traffic and reporting that the sponsor meets every quarter';
  const text = l.map((x, i) => `${x.path} expires in 2030 and carries ${conditions}. [${i + 1}]`);
  return { text: text.join(' '), sources: l.map((x) => ({ doc: x.tag, page: 1, quote: 'expires in 2030' })) };
};

describe('reading a whole folder from the chat', () => {
  /** the grid permit's tag, as the batch that read it gave it, and a stand-in that finds the expiry in it alone */
  const gridReads = (seen: { tag?: string }) => (c: Call) => { const g = listed(c).find((x) => x.path.endsWith('Interconnection permit.pdf')); if (g) seen.tag = g.tag; return g ? { text: 'It expires on March 1, 2031. [1]', sources: [{ doc: g.tag, page: 1, quote: 'expires on March 1, 2031' }] } : { text: '', sources: [] }; };

  it.each([1, 3, 6])('reads %i batches of a folder at the same time, as limits.folderAtOnce says', async (atOnce) => {
    setting.folderAtOnce = atOnce;
    const { all } = room();
    let inFlight = 0;
    let most = 0;
    const slowRead = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
      return { text: '', sources: [] };
    };
    const s = setup(
      all,
      (_c, k) =>
        k === 1
          ? { tool: 'folder', folder: 'the permits folder', lookFor: 'expiry dates' }
          : { text: 'Done.', sources: [] },
      { folderDocs: 500, reads: slowRead },
    );
    const r = await s.ai.answer({ ...ask('Review the permits folder: when do they expire?'), conversation: 'c1' });
    expect(r.ok).toBe(true);
    expect(s.batches.length).toBe(50);
    expect(most).toBe(atOnce);
    setting.folderAtOnce = 3;
  });

  it('remembers what the last conversations read of a folder, as many as limits.folderChatsKept says', async () => {
    setting.folderChatsKept = 5;
    const { all } = room();
    const s = setup(
      all,
      (c) =>
        /You (had|have had) all/.test(c.prompt)
          ? { text: 'Done.', sources: [] }
          : { tool: 'folder', folder: 'the permits folder', lookFor: 'expiry dates' },
      { folderDocs: 500 },
    );
    const readIn = async (conversation: string) => {
      const before = s.batches.length;
      const r = await s.ai.answer({ ...ask('Review the permits folder: when do they expire?'), conversation });
      expect(r.ok).toBe(true);
      return s.batches.length - before;
    };
    for (const c of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) expect(await readIn(c)).toBe(50);
    expect(await readIn('c6')).toBe(0);
    expect(await readIn('c1')).toBe(50);
    setting.folderChatsKept = 30;
  });

  it('lists the folder by priority and reads all of it, a batch at a time; a folder over the size set is read only once the person agrees', async () => {
    const { all } = room(); const seen: { tag?: string } = {};
    // first question: the folder is over the size set, so the person is asked; second: they agreed, and it is read whole
    const s = setup(all, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'the permits folder', lookFor: 'expiry dates' } : k === 2 ? { text: 'The permits folder has 400 documents. Shall I read all of them?', sources: [] } : k === 3 ? { tool: 'folder', folder: '07. Permits', lookFor: 'expiry dates', all: true } : k === 4 ? { tool: 'folder', folder: 'permits', lookFor: 'Expiry  dates' } : { text: 'The grid permit expires in 2031. [1]', sources: [{ doc: seen.tag, page: 1 }] }), {
      folderDocs: 160,
      reads: gridReads(seen),
    });
    const asked = await s.ai.answer({ ...ask('Review the permits folder: when do they expire?'), conversation: 'c1' }); expect(asked.ok).toBe(true);
    expect(s.turns[1].prompt).toContain('VDR/07. Permits has 400 documents, more than the 160 that are read without asking. Nothing more has been read. Answer now, with no tool, by asking the person whether to read all 400 of them');
    expect(s.batches.length).toBe(0);
    // the folder's order is the code's ranking: no model is asked for it
    expect(s.priorities.length).toBe(0);
    const r = await s.ai.answer({ ...ask('Yes, read all of it'), conversation: 'c1', history: [{ role: 'me' as const, text: 'Review the permits folder: when do they expire?' }, { role: 'ai' as const, text: 'The permits folder has 400 documents. Shall I read all of them?' }] }); expect(r.ok).toBe(true); const v = r.ok ? r.value : null;
    // all 400, 8 a batch: 50 batches; nothing outside the folder; never more than 8 at once; the ranking's first document first
    expect(s.batches.length).toBe(50); expect(s.batches.every((b) => b.model === 'fast' && b.files.length <= 8 && b.files.length > 0)).toBe(true);
    const order = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(new Set(order).size).toBe(400); expect(order.every((p) => p.startsWith('VDR/07. Permits/'))).toBe(true);
    expect(order[0]).toBe('VDR/07. Permits/Interconnection permit.pdf');
    expect(s.turns[3].prompt).toContain('You had all 400 documents in VDR/07. Permits read for “expiry dates”, the most important first; 400 were read.');
    expect(s.turns[3].prompt).toContain(
      `What they say:\nDocuments 1–8: ${seen.tag}. It expires on March 1, 2031. `
        + `[${seen.tag} p. 1]\n49 batches said nothing about it`,
    );
    // only the document that said something is listed to cite; the 399 that said nothing are not
    expect(s.turns[3].prompt).toContain(`${seen.tag}: VDR/07. Permits/Interconnection permit.pdf`); expect(s.turns[3].prompt).not.toContain('Local/Permit 001.pdf');
    // the same folder for the same thing, however written, is not read again
    expect(s.turns[4].prompt).toContain('You have had all 400 documents in VDR/07. Permits read for “Expiry dates” in this conversation already');
    // the trace: one listing step, then a step per batch, each with what it found; the answer cites the permit; all 400 counted as searched
    const steps = v!.research!.steps; const folderSteps = steps.filter((x) => x.text.includes('in “VDR/07. Permits”'));
    expect(steps.filter((x) => x.text.startsWith('Listed the documents in')).map((x) => [x.text, x.result])).toEqual([['Listed the documents in “07. Permits” by priority', '400 documents']]);
    expect(folderSteps.length).toBe(50); expect(folderSteps[0]).toMatchObject({ kind: 'read', text: 'Reviewed documents 1–8 of 400 in “VDR/07. Permits”', result: '1 passage', done: true });
    expect(folderSteps[0].found?.[0]).toEqual({ where: 'Interconnection permit.pdf, p. 1', quote: '“expires on March 1, 2031”' }); expect(folderSteps[1].result).toBe('nothing on this');
    expect(v!.sources.map((x) => [x.doc, x.loc])).toEqual([['Interconnection permit.pdf', 'p. 1']]);
    expect(v!.read!.docs).toBeGreaterThanOrEqual(400); expect(v!.read!.of).toBe(700);
  });

  it('read for something else, the same folder is read again from the top', async () => {
    const recs = Array.from({ length: 30 }, (_v, i) => doc(`07. Permits/P${i + 1}.pdf`));
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : k === 2 ? { tool: 'folder', folder: 'permits', lookFor: 'environmental conditions' } : { text: 'ok', sources: [] }));
    expect((await s.ai.answer(ask('Permits?'))).ok).toBe(true);
    expect(s.turns[2].prompt).toContain('You had all 30 documents in VDR/07. Permits read for “environmental conditions”'); expect(s.batches.length).toBe(8); expect(s.priorities.length).toBe(0);
  });

  it('a folder of 2,000 documents that all say something keeps the main session\'s prompt bounded', async () => {
    const recs = Array.from({ length: 2000 }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : { text: 'ok', sources: [] }), {
      folderDocs: 5000,
      // every batch finds something in each of its documents, at length
      reads: everyDocumentSays,
    });
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    expect(s.batches.length).toBe(250);
    const next = s.turns[1].prompt;
    // the whole result, heading and all, with the documents it lists, is within the room it had
    const room = (DEFAULT_ROOM * 2 - s.turns[0].prompt.length) / 2;
    expect(resultCost(s.turns[0].prompt, s.turns[1].prompt)).toBeLessThanOrEqual(room);
    expect(next).toContain('You had all 2000 documents in VDR/Permits read');
    expect(next).toMatch(/Documents \d+–\d+: passages at doc_\w+ p\. 1/);
    expect(next).toMatch(/\d+ more batches found passages, past what fits here/);
  }, 30_000);

  it('a folder that is not there, named twice, ends the tools', async () => {
    const small = Array.from({ length: 20 }, (_v, i) => doc(`Insurance/Policy ${i + 1}.pdf`));
    const s = setup(small, (c) => (c.prompt.includes('with no tool')
      ? { text: 'Done.', sources: [] } : { tool: 'folder', folder: 'permits' }));
    expect((await s.ai.answer(ask('What do the policies cover?'))).ok).toBe(true);
    expect(s.turns).toHaveLength(3);
  });

  it('a folder read through says so; a name that matches none gets the folders that are there', async () => {
    const small = Array.from({ length: 20 }, (_v, i) => doc(`Insurance/Policy ${i + 1}.pdf`));
    const s = setup(small, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits' } : k === 2 ? { tool: 'folder', folder: 'insurance' } : k === 3 ? { tool: 'folder', folder: 'Insurance' } : k === 4 ? { tool: 'folder' } : { text: 'Done.', sources: [] }));
    const r = await s.ai.answer(ask('What do the policies cover?')); expect(r.ok).toBe(true);
    expect(s.turns[1].prompt).toContain('No folder answers to “permits”. The data room\'s folders include: VDR; VDR/Insurance. Name a folder that is there, or search instead.');
    expect(s.turns[2].prompt).toContain('You had all 20 documents in VDR/Insurance read'); expect(s.turns[2].prompt).toContain('None of them says anything about it.'); expect(s.batches.length).toBe(3);
    expect(s.turns[3].prompt).toContain('You have had all 20 documents in VDR/Insurance read for');
    expect(s.turns[4].prompt).toContain('You asked for a folder without naming it');
  });

  it('the ranking is the order: what the words ask for first, then by path', async () => {
    const recs = [doc('Permits/Aaa note.pdf'), doc('Permits/Zzz expiry schedule.pdf'), doc('Permits/Bbb environmental report.pdf')];
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'Permits', lookFor: 'expiry' } : { text: 'ok', sources: [] }), { width: 1, library: [] });   // no library group names these, so none of them is core
    expect((await s.ai.answer(ask('When do they expire?'))).ok).toBe(true);
    expect(s.batches.map((b) => listed(b)[0].path)).toEqual(['VDR/Permits/Zzz expiry schedule.pdf', 'VDR/Permits/Aaa note.pdf', 'VDR/Permits/Bbb environmental report.pdf']);
  });

  it('a batch whose reply cannot be read, or whose documents cannot be opened, is said so, and its documents are not counted as searched; the service out of reach fails the answer', async () => {
    const recs = Array.from({ length: 24 }, (_v, i) => doc(`Permits/P${i + 1}.pdf`)); const missing = new Set(recs.filter((r) => /^P(24|[3-9])\.pdf$/.test(r.name)).map((r) => r.docId));   // the third batch, as the ranking orders them by path (P1, P10 … P16; P17 … P23; P24, P3 … P9)
    const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits' } : { text: 'ok', sources: [] }), { reads: (_c, k) => (k === 2 ? 'not json at all' : { text: '', sources: [] }) });
    expect((await s.ai.answer(ask('Anything odd?'))).ok).toBe(true);
    // also: the third batch cannot be opened on this PC; with the second unreadable, 8 were searched
    const w = setupWithout(recs, missing); const r = await w.ai.answer(ask('Anything odd?')); expect(r.ok).toBe(true);
    expect(w.turns[1].prompt).toContain('Not read: documents 9–16 (the reply on them could not be read).');
    expect(w.turns[1].prompt).toContain('8 unavailable files.');
    expect(s.turns[1].prompt).toContain('Not read: documents 9–16 (the reply on them could not be read).');
    expect(s.turns[1].prompt).toContain('16 of 24 were read');
    const v = r.ok ? r.value : null;
    expect(v!.read!.docs).toBe(8);
    expect(w.turns[1].prompt).toContain('VDR/Permits/P3.pdf');
    expect(listed(w.turns[1]).some(({ path }) => path.endsWith('Permits/P3.pdf'))).toBe(false);
    const down = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits' } : { text: 'ok', sources: [] }), { reads: () => { throw Object.assign(new Error('down'), { code: 'unreachable' }); } });
    const d = await down.ai.answer(ask('Anything odd?')); expect(!d.ok && d.error.kind).toBe('unreachable');
  });

  it('stopped by the person: no new batch is started, the main session answers at once, and asked to read on later it carries on where it stopped', async () => {
    const recs = Array.from({ length: 200 }, (_v, i) => doc(`Permits/P${String(i + 1).padStart(3, '0')}.pdf`)); let ai: ReturnType<typeof setup>['ai'] | null = null; let stopAt = 4;
    const s = setup(recs, (_c, k) => (k === 1 || k === 3 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : { text: 'Read part of it.', sources: [] }), {
      reads: async (_c, k) => { if (k === stopAt) expect((await ai!.stop!('run-1')).ok).toBe(true); return { text: '', sources: [] }; },
    });
    ai = s.ai;
    const r = await s.ai.answer({ ...ask('Review the permits folder'), runId: 'run-1', conversation: 'c1' }); expect(r).toMatchObject({ ok: true });
    // three batches at a time: the fourth stops it, and the ones already started finish; none after
    const first = s.batches.length; expect(first).toBeLessThanOrEqual(6); expect(s.turns.length).toBe(2);
    const m = /The person stopped the reading of VDR\/Permits for “expiry” after (\d+) of 200 documents/.exec(s.turns[1].prompt); expect(m).not.toBeNull(); const upto = +m![1]; expect(upto).toBe(first * 8);
    expect(s.turns[1].prompt).toContain('The person stopped the research: answer now from what you have, with no tool');
    const v = r.ok ? r.value : null; const steps = v!.research!.steps;
    expect(steps.at(-1)).toEqual({ kind: 'stop', text: 'Stopped', result: 'answered from what was found', done: true });
    expect(v!.text).toBe('Read part of it.');
    expect(await s.ai.stop!('run-1')).toEqual({ ok: true, value: false });   // no longer being worked on
    // the next message, "read the rest": it reads on from the next document, in the same order, and not from the top
    stopAt = -1; const before = s.batches.length;
    expect((await s.ai.answer({ ...ask('Read the rest'), conversation: 'c1' })).ok).toBe(true);
    const again = s.batches.slice(before).flatMap((b) => listed(b).map((x) => x.path));
    expect(again[0]).toBe(`VDR/Permits/P${String(upto + 1).padStart(3, '0')}.pdf`); expect(again.length).toBe(200 - upto);
    expect(s.turns[3].prompt).toContain(`You had the other ${200 - upto} documents in VDR/Permits read for “expiry”`); expect(s.turns[3].prompt).toContain(`${upto} of its documents were read for this earlier in this conversation; these are the other ${200 - upto}.`);
  });

  it('what was read is kept per conversation: a batch that failed, and documents added since, are read on the next ask; another conversation reads afresh', async () => {
    const recs = Array.from({ length: 20 }, (_v, i) => doc(`Permits/P${String(i + 1).padStart(2, '0')}.pdf`));
    const s = setup(recs, (_c, k) => (k % 2 === 0 ? { text: 'ok', sources: [] } : { tool: 'folder', folder: 'permits', lookFor: 'expiry' }), { reads: (_c, k) => (k === 2 ? 'not json at all' : { text: '', sources: [] }) });
    const paths = (from: number) => s.batches.slice(from).flatMap((b) => listed(b).map((x) => x.path)).sort();
    expect((await s.ai.answer({ ...ask('Review the permits folder'), conversation: 'c1' })).ok).toBe(true);
    expect(s.batches.length).toBe(3); expect(s.turns[1].prompt).toContain('Not read: documents 9–16 (the reply on them could not be read).');
    // asked again: only the batch whose reply could not be read is read again
    let from = s.batches.length; expect((await s.ai.answer({ ...ask('Read the permits folder again'), conversation: 'c1' })).ok).toBe(true);
    expect(paths(from)).toEqual(recs.slice(8, 16).map((r) => `VDR/${r.rel}`)); expect(s.turns[3].prompt).toContain('12 of its documents were read for this earlier in this conversation; these are the other 8.');
    // documents added to the folder since are listed and read; the rest are not read again
    const added = [doc('Permits/New A.pdf'), doc('Permits/New B.pdf')]; recs.push(...added);
    from = s.batches.length; expect((await s.ai.answer({ ...ask('And now?'), conversation: 'c1' })).ok).toBe(true);
    expect(paths(from)).toEqual(['VDR/Permits/New A.pdf', 'VDR/Permits/New B.pdf']);
    from = s.batches.length; expect((await s.ai.answer({ ...ask('Once more'), conversation: 'c1' })).ok).toBe(true);
    expect(s.batches.length).toBe(from); expect(s.turns.at(-1)!.prompt).toContain('You have had all 22 documents in VDR/Permits read for “expiry” in this conversation already');
    // another conversation starts from nothing
    from = s.batches.length; expect((await s.ai.answer({ ...ask('Review the permits folder'), conversation: 'c2' })).ok).toBe(true);
    expect(paths(from).length).toBe(22);
  });

  it('a large folder is read whole only in an answer after the one that asked, whatever the model says', async () => {
    const recs = Array.from({ length: 120 }, (_v, i) => doc(`Permits/P${String(i + 1).padStart(3, '0')}.pdf`));
    const s = setup(recs, (_c, k) => (k === 3 || k === 5 ? { text: 'Shall I read all 120?', sources: [] } : k === 7 ? { text: 'Done.', sources: [] } : { tool: 'folder', folder: 'permits', lookFor: 'expiry', all: true }), { folderDocs: 100 });
    // "all" before the person was asked, and again in the same answer: asked, and nothing read
    expect((await s.ai.answer({ ...ask('Review the permits folder'), conversation: 'c1' })).ok).toBe(true);
    expect(s.batches.length).toBe(0); expect(s.turns[1].prompt).toContain('more than the 100 that are read without asking'); expect(s.turns[2].prompt).toContain('more than the 100 that are read without asking');
    // in another conversation it was never asked
    expect((await s.ai.answer({ ...ask('Yes'), conversation: 'c2' })).ok).toBe(true); expect(s.batches.length).toBe(0);
    // the person's next message in the conversation that asked: read whole
    expect((await s.ai.answer({ ...ask('Yes, all of it'), conversation: 'c1' })).ok).toBe(true); expect(s.batches.length).toBe(15);
  });

  it('agreed, the folder is read for what the person was asked about, however the model words it or if it leaves it out', async () => {
    const recs = Array.from({ length: 120 }, (_v, i) => doc(`Permits/P${String(i + 1).padStart(3, '0')}.pdf`));
    for (const again of [{}, { lookFor: 'expiry date of each permit' }]) {
      const s = setup(recs, (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry dates' } : k === 3 ? { tool: 'folder', folder: '07 permits folder', all: true, ...again } : { text: 'ok', sources: [] }), { folderDocs: 100 });
      expect((await s.ai.answer({ ...ask('Review the permits folder'), conversation: 'c1' })).ok).toBe(true); expect(s.batches.length).toBe(0);
      const r = await s.ai.answer({ ...ask('Yes, read all of them'), conversation: 'c1' }); expect(r.ok).toBe(true);
      expect(s.batches.length).toBe(15); expect(s.batches[0].prompt).toContain('Find what they say about: expiry dates\n');
      expect(s.turns[3].prompt).toContain('You had all 120 documents in VDR/Permits read for “expiry dates”');
      // one listing step in the trace, for what was asked
      const v = r.ok ? r.value : null; expect(v!.research!.steps.filter((x) => x.text.startsWith('Listed')).length).toBe(1);
    }
  });

  it('stopped while the main session was thinking: the tool it asked for is not used, and it answers next', async () => {
    let ai: ReturnType<typeof setup>['ai'] | null = null;
    const s = setup([doc('Permits/A.pdf')], async (_c, k) => { if (k === 1) { await ai!.stop!('run-2'); return { tool: 'folder', folder: 'permits' }; } return { text: 'Nothing read yet.', sources: [] }; });
    ai = s.ai;
    expect(await s.ai.answer({ ...ask('Review the permits folder'), runId: 'run-2' })).toMatchObject({ ok: true, value: { text: 'Nothing read yet.' } });
    expect(s.turns.length).toBe(2); expect(s.batches.length).toBe(0); expect(s.priorities.length).toBe(0);
    expect(s.turns[1].prompt).toContain('The person stopped the research before this tool was used.');
  });

  it('tells the main session the folder tool and the per-call cap as set, in every way of calling tools', async () => {
    const s = setup([doc('Permits/A.pdf')], () => ({ text: 'ok', sources: [] }), { width: 12 });
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    expect(s.turns[0].system).toContain('{"tool": "folder", "folder": "Permits"'); expect(s.turns[0].system).toContain('Have up to 12 documents attached');
    for (const toolCalls of ['hybrid', 'native'] as const) {
      const t = setup(Array.from({ length: 12 }, (_v, i) => doc(`Permits/P${i + 1}.pdf`)), (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : { text: 'ok', sources: [] }), { width: 12, talks: true, toolCalls });
      const seen: { tools?: { name: string; description: string }[]; results?: unknown[]; prompt: string }[] = []; const was = t.svc.converse!.bind(t.svc); t.svc.converse = (i) => { seen.push(i); return was(i); };
      expect((await t.ai.answer(ask('Review the permits folder'))).ok, toolCalls).toBe(true);
      expect(seen[0].tools!.map((x) => x.name), toolCalls).toEqual(['search', 'read', 'folder', 'brief', 'add_questions', 'answer']);
      expect(seen[0].tools!.find((x) => x.name === 'read')!.description).toContain('up to 12 documents');
      expect(t.batches.length, toolCalls).toBe(1);
      const result = toolCalls === 'native' ? String((seen[1].results as { text: string }[])[0].text) : seen[1].prompt; expect(result, toolCalls).toContain('You had all 12 documents in VDR/Permits read for “expiry”');
    }
  });
});

/** a folder of `count` documents where every batch finds something, its text `Batch <n> MARK<n> ` then `filler` */
function everyBatchFinds(
  count: number,
  filler: string,
  { searchFirst = false, ...more }: Parameters<typeof setup>[2] & { searchFirst?: boolean } = {},
) {
  const recs = Array.from({ length: count }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
  const folder = { tool: 'folder', folder: 'permits', lookFor: 'expiry' };
  const search = { tool: 'search', what: 'all', query: 'permits' };
  const tools = searchFirst ? [search, folder] : [folder];
  return setup(recs, (_c, k) => tools[k - 1] ?? { text: 'ok', sources: [] }, {
    folderDocs: 5000,
    reads: (c, k) => {
      const first = listed(c)[0];
      return { text: `Batch ${k} MARK${k}END ${filler} [1]`, sources: [{ doc: first.tag, page: 1, quote: 'expires' }] };
    },
    ...more,
  });
}
/** the folder read's result in a turn's prompt: from its heading to the turn's own line */
function resultOf(prompt: string): string {
  const start = prompt.search(/\d+\. (You had|You asked to read|The person stopped)/);
  const from = prompt.indexOf(' ', start) + 1;
  return prompt.slice(from, prompt.lastIndexOf('\n\nThis is turn'));
}
/** what a read cost the next prompt: its result and the lines for each document it newly lists */
function resultCost(before: string, after: string): number {
  const lines = /^doc_[0-9a-f]{24}: .+$/gm;
  const was = new Set(before.match(lines) ?? []);
  const added = (after.match(lines) ?? []).filter((line) => !was.has(line));
  const heading = added.length ? '\n\nDocuments opened so far (cite them by id):\n'.length : 0;
  return resultOf(after).length + added.reduce((sum, line) => sum + line.length + 1, heading);
}
/** what the folder read handed the next turn: the batches' findings, as lines, and the count past the room */
function handed(prompt: string) {
  const block = prompt.slice(prompt.indexOf('What they say:\n'));
  const lines = block.split('\n').filter((l) => /^Documents? \d+(–\d+)?:/.test(l));
  const places = lines.filter((l) => l.includes('passages at')).length;
  const over = Number(/(\d+) more batches? found passages/.exec(block)?.[1] ?? 0);
  return { block, full: lines.length - places, places, over };
}

describe('a folder read is bounded by the model\'s room (#480)', () => {
  it('a 200-document folder hands every batch\'s findings to the next turn (#480)', async () => {
    const s = everyBatchFinds(200, 'It expires in 2030 under conditions on noise, dust and water use.');
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    expect(s.batches.length).toBe(25);
    const next = s.turns[1].prompt;
    for (let k = 1; k <= 25; k++) expect(next, `batch ${k}`).toContain(`MARK${k}END`);
    expect(next).not.toContain('passages at');
    expect(next).not.toContain('more batches');
  });

  it('a batch\'s findings longer than 1,200 characters reach the next turn whole (#480)', async () => {
    const s = everyBatchFinds(8, `${'x'.repeat(1500)} MARKLATE`);
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    const found = /Documents 1–8: .*$/m.exec(s.turns[1].prompt)![0];
    expect(found.indexOf('MARKLATE')).toBeGreaterThan(1500);
  });

  it('the findings and their listing fit the room; each batch is full, places, or counted (#480)', async () => {
    const compactAt = 2_500;
    const s = everyBatchFinds(200, 'y'.repeat(600), { compactAt, searchFirst: true });
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    const [, before, after] = s.turns.map((turn) => turn.prompt);
    const { block, full, places, over } = handed(after);
    expect(full).toBe(0);
    expect(places).toBeGreaterThan(0);
    expect(over).toBeGreaterThan(0);
    expect(full + places + over).toBe(25);
    expect(block).toMatch(/\d+ more batches? found passages/);
    const room = (roomAt(compactAt) * 2 - before.length) / 2;
    expect(resultCost(before, after)).toBeLessThanOrEqual(room);
  });

  it('six folder reads in one answer keep every turn\'s prompt within the room before compaction (#480)', async () => {
    const compactAt = 10_000;
    const recs = Array.from({ length: 400 }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
    const turn = (_c: Call, k: number) =>
      k <= 6 ? { tool: 'folder', folder: 'permits', lookFor: `topic ${k}` } : { text: 'ok', sources: [] };
    const s = setup(recs, turn, {
      compactAt,
      folderDocs: 5000,
      reads: (c) => ({ text: `${'v'.repeat(1500)} [1]`, sources: [{ doc: listed(c)[0].tag, page: 1, quote: 'v' }] }),
    });
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    expect(s.turns.length).toBe(7);
    const limit = compactAt * control.limits.charsPerToken;
    for (const t of s.turns) expect(t.prompt.length).toBeLessThanOrEqual(limit);
    // the later reads fall back to places, then to counts: nothing is dropped without being counted
    const last = handed(s.turns[6].prompt);
    expect(last.places + last.over).toBeGreaterThan(0);
    expect(s.turns[6].prompt).toMatch(/more batches? found passages/);
  });

  it.each([4800, 5600])('a folder of %i documents hands back what main did, never one batch (#480)', async (count) => {
    const recs = Array.from({ length: count }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
    const turn = (_c: Call, k: number) =>
      k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : { text: 'ok', sources: [] };
    const s = setup(recs, turn, { folderDocs: 10_000, reads: everyDocumentSays });
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    const { full, places, over } = handed(s.turns[1].prompt);
    expect(full + places + over).toBe(count / 8);
    expect(places * over).toBeGreaterThan(0);
    // the room is used: the next batch's places, and the documents it would list, would not have fitted
    const room = (DEFAULT_ROOM * 2 - s.turns[0].prompt.length) / 2;
    const used = resultCost(s.turns[0].prompt, s.turns[1].prompt);
    const short = s.turns[1].prompt.match(/^Documents \d+–\d+: passages at .*$/gm)!.at(-1)!;
    const next = (full + places) * 8;
    const nextShort = short.replace(/^Documents \d+–\d+/, `Documents ${next + 1}–${next + 8}`);
    const nextCost = 1 + nextShort.length
      + 8 * `doc_${'0'.repeat(24)}: VDR/Permits/Permit 5634.pdf (10 pages)\n`.length;
    expect(used).toBeLessThanOrEqual(room);
    // fitting it would have shortened the "more batches" line by at most one digit
    expect(used + nextCost - 1).toBeGreaterThan(room);
  }, 60_000);

  it('a read with no room left counts every batch that found something (#480)', async () => {
    const s = everyBatchFinds(40, 'q'.repeat(300), { compactAt: 300, searchFirst: true });
    expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
    const { full, places, over } = handed(s.turns[2].prompt);
    expect(s.turns[1].prompt.length).toBeGreaterThan(300 * control.limits.charsPerToken);
    expect([full, places, over]).toEqual([0, 0, 5]);
  });

  it('batches that found nothing are counted apart; each that found something is full, places, or counted (#480)',
    async () => {
      const s = everyBatchFinds(200, 'y'.repeat(600), {
        compactAt: 1_500,
        searchFirst: true,
        reads: (c, k) => (k % 2
          ? { text: `Batch ${k} ${'y'.repeat(600)} [1]`, sources: [{ doc: listed(c)[0].tag, page: 1, quote: 'y' }] }
          : { text: '', sources: [] }),
      });
      expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
      const [, before, after] = s.turns.map((turn) => turn.prompt);
      const { block, full, places, over } = handed(after);
      expect(full + places + over).toBe(13);
      expect(over).toBeGreaterThan(0);
      expect(block).toContain('12 batches said nothing about it');
      const room = (roomAt(1_500) * 2 - before.length) / 2;
      expect(resultCost(before, after)).toBeLessThanOrEqual(room);
    });

  it('a kept conversation\'s tokens count against the room (#480)', async () => {
    const recs = Array.from({ length: 200 }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
    const turn = (c: Call) => (c.prompt.includes('Review the permits folder') && !c.prompt.includes('What they say')
      ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' }
      : { text: 'ok', sources: [] });
    const reads = (c: Call, k: number) =>
      ({ text: `Batch ${k} ${'y'.repeat(600)} [1]`, sources: [{ doc: listed(c)[0].tag, page: 1, quote: 'y' }] });
    // a conversation already holding `earlier` tokens of talk before this one's
    const fullWith = async (earlier: number) => {
      const s = setup(recs, turn, { talks: true, folderDocs: 5000, reads });
      const converse = s.svc.converse.bind(s.svc);
      s.svc.converse = async (input) => {
        const conversed = await converse(input);
        return { ...conversed, tokens: conversed.tokens! + earlier };
      };
      const one = await s.ai.answer(ask('Hello'));
      if (!one.ok) throw new Error('the first answer failed');
      const thread = one.value.thread!;
      const history = [{ role: 'me' as const, text: 'Hello' }, { role: 'ai' as const, text: 'ok' }];
      expect((await s.ai.answer({ ...ask('Review the permits folder'), history, thread })).ok).toBe(true);
      return handed(s.turns.at(-1)!.prompt);
    };
    expect((await fullWith(0)).full).toBe(25);
    const kept = await fullWith(115_000);
    expect(kept.full).toBeLessThan(25);
    expect(kept.full + kept.places + kept.over).toBe(25);
  });

  it('at every room size, the whole result and what it lists fit the room, to the character (#480)', async () => {
    // one document a batch, a third of them quiet; rooms a token apart cross each line's limit within a character
    const recs = Array.from({ length: 9 }, (_v, i) => doc(`Permits/Permit ${String(i + 1).padStart(4, '0')}.pdf`));
    const turn = (_c: Call, k: number) =>
      k === 1 ? { tool: 'folder', folder: 'permits', lookFor: 'expiry' } : { text: 'ok', sources: [] };
    const reads = (c: Call, k: number) => (k % 3
      ? { text: `Batch ${k} expires in 2030. [1]`, sources: [{ doc: listed(c)[0].tag, page: 1, quote: 'expires' }] }
      : { text: '', sources: [] });
    const run = async (compactAt: number) => {
      const s = setup(recs, turn, { width: 1, folderDocs: 5000, compactAt, reads });
      expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
      const room = (compactAt * control.limits.charsPerToken - s.turns[0].prompt.length) / 2;
      return { room, cost: resultCost(s.turns[0].prompt, s.turns[1].prompt), ...handed(s.turns[1].prompt) };
    };
    const held = (await run(100_000)).room;
    const zero = Math.ceil((100_000 * control.limits.charsPerToken - 2 * held) / control.limits.charsPerToken);
    // each room size where what is handed changes, found by halving: the room there is within a token of the line's
    // limit, so a character not counted shows as a result past the room
    const seen = new Map<number, Awaited<ReturnType<typeof run>>>();
    const at = async (compactAt: number) => {
      if (!seen.has(compactAt)) seen.set(compactAt, await run(compactAt));
      return seen.get(compactAt)!;
    };
    const key = (r: Awaited<ReturnType<typeof run>>) => `${r.full}/${r.places}/${r.over}`;
    const changes: number[] = [];
    const halve = async (lo: number, hi: number): Promise<void> => {
      if (key(await at(lo)) === key(await at(hi))) return;
      if (hi - lo === 1) return void changes.push(hi);
      const mid = Math.floor((lo + hi) / 2);
      await halve(lo, mid);
      await halve(mid, hi);
    };
    // from a room that holds the heading and the counts alone to one that holds every batch in full
    await halve(zero + 250, zero + 1700);
    expect(changes.length).toBeGreaterThan(6);
    for (const [compactAt, r] of seen) expect(r.cost, `compactAt ${compactAt}`).toBeLessThanOrEqual(r.room);
  }, 120_000);

  it('a smaller room lists fewer batches in full (#480)', async () => {
    const fullAt = async (compactAt: number) => {
      const s = everyBatchFinds(200, 'z'.repeat(600), { compactAt });
      expect((await s.ai.answer(ask('Review the permits folder'))).ok).toBe(true);
      return handed(s.turns[1].prompt).full;
    };
    const small = await fullAt(4000);
    const large = await fullAt(9000);
    expect(small).toBeGreaterThan(0);
    expect(small).toBeLessThan(large);
  });
});

/** the same stand-in, with some documents that cannot be opened on this PC */
function setupWithout(recs: DocRecord[], missing: Set<string>) {
  const s = setup(
    recs.map((r) => r),
    (_c, k) => (k === 1 ? { tool: 'folder', folder: 'permits' } : { text: 'ok', sources: [] }),
    {
      reads: (_c, k) => (k === 2 ? 'not json at all' : { text: '', sources: [] }),
      docs: {
        attachedRoom: () => 'Attachments',
        records: (d) => (d === 'd1' ? recs : []),
        wanted: async (_d, ids) =>
          recs
            .filter((r) => ids.includes(r.docId) && !missing.has(r.docId))
            .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
      },
    },
  );
  return s;
}

describe('a folder read when the service refuses a batch as too long (#451)', () => {
  const folderTool = { tool: 'folder', folder: 'permits' };
  const folderThenAnswer = (_c: Call, k: number) => (k === 1 ? folderTool : { text: 'ok', sources: [] });
  const empty = { text: '', sources: [] };
  const permitName = (i: number) => `Permits/P${String(i + 1).padStart(3, '0')}.pdf`;
  const permits = (count: number) => Array.from({ length: count }, (_v, i) => doc(permitName(i)));
  const refuse = () => {
    throw tooLong('too long', 400);
  };
  const refuseOver = (most: number, refused: Call[]) => (c: Call) => {
    if (listed(c).length <= most) return empty;
    refused.push(c);
    return refuse();
  };
  const lists = (c: Call, file: string) => listed(c).some((x) => x.path.endsWith(file));

  it('is asked again in halves until it fits, and the smaller size is kept for the batches after it', async () => {
    const refused: Call[] = [];
    const s = setup(permits(96), folderThenAnswer, { folderDocs: 1000, reads: refuseOver(4, refused) });
    expect((await s.ai.answer(ask('Anything odd?'))).ok).toBe(true);
    const read = new Set(s.batches.filter((c) => listed(c).length <= 4).flatMap((c) => listed(c).map((x) => x.path)));
    expect(read.size).toBe(96);
    expect(s.turns[1].prompt).toContain('96 were read');
    expect(s.turns[1].prompt).not.toContain('Not read');
    // only the three batches started together met the refusal; every later one started at the smaller size
    expect(refused.length).toBe(3);
  });

  it('leaves out only a document too long even alone, and reads the rest of its batch', async () => {
    const refused: Call[] = [];
    const reads = (c: Call) => {
      if (!lists(c, 'Permits/P005.pdf')) return empty;
      refused.push(c);
      return refuse();
    };
    const s = setup(permits(24), folderThenAnswer, { reads });
    expect((await s.ai.answer(ask('Anything odd?'))).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('23 of 24 were read');
    expect(s.turns[1].prompt).toContain('1 batch could not be read');
    expect(s.turns[1].prompt).toContain('(it was too long to send)');
    expect(refused.map((c) => listed(c).length)).toEqual([8, 4, 2, 1]);
  });

  it('reads on in the next ask what a refused batch left, and nothing else', async () => {
    let refusing = true;
    const reads = (c: Call) => (refusing && lists(c, 'Permits/P005.pdf') ? refuse() : empty);
    const turn = (_c: Call, k: number) => (k === 1 || k === 3 ? folderTool : { text: 'ok', sources: [] });
    const s = setup(permits(24), turn, { reads });
    expect((await s.ai.answer({ ...ask('Anything odd?'), conversation: 'c1' })).ok).toBe(true);
    refusing = false;
    const before = s.batches.length;
    expect((await s.ai.answer({ ...ask('Anything odd?'), conversation: 'c1' })).ok).toBe(true);
    const again = s.batches.slice(before).flatMap((c) => listed(c).map((x) => x.path));
    expect(again).toEqual(['VDR/Permits/P005.pdf']);
  });

  it('a file that cannot be opened for the smaller request is still said to be unavailable (#451)', async () => {
    const recs = permits(2);
    const missing = new Set<string>();
    const wanted = async (_d: string, ids: string[]) => recs
      .filter((r) => ids.includes(r.docId) && !missing.has(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) }));
    // the pair is refused as too long, and the first file cannot be opened by the time it is asked for alone
    const reads = (c: Call) => {
      if (listed(c).length < 2) return empty;
      missing.add(recs[0].docId);
      return refuse();
    };
    const s = setup(recs, folderThenAnswer, {
      reads,
      docs: { attachedRoom: () => 'Attachments', records: (d) => (d === 'd1' ? recs : []), wanted },
    });
    expect((await s.ai.answer(ask('Anything odd?'))).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('1 unavailable file.');
    expect(s.turns[1].prompt).toContain('VDR/Permits/P001.pdf');
  });

  it('stopped between the parts of a later batch cut at the smaller size, the later part is not sent', async () => {
    let ai: ReturnType<typeof setup>['ai'] | null = null;
    const reads = async (c: Call) => {
      if (lists(c, 'Permits/P025.pdf')) expect((await ai!.stop!('run-1')).ok).toBe(true);
      return refuseOver(4, [])(c);
    };
    const s = setup(permits(40), folderThenAnswer, { reads });
    ai = s.ai;
    expect((await s.ai.answer({ ...ask('Review the permits folder'), runId: 'run-1' })).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('documents 29–32 (the reading was stopped)');
    expect(s.batches.some((c) => lists(c, 'Permits/P029.pdf'))).toBe(false);
  });

  it('stops sending halves once another batch finds the service cannot be reached', async () => {
    const unreachable = () => {
      throw Object.assign(new Error('down'), { code: 'unreachable' });
    };
    const reads = async (c: Call) => {
      if (lists(c, 'Permits/P017.pdf')) return unreachable();
      await new Promise((resolve) => setTimeout(resolve, 30));
      return refuseOver(4, [])(c);
    };
    const s = setup(permits(24), folderThenAnswer, { reads });
    const answer = await s.ai.answer(ask('Anything odd?'));
    expect(!answer.ok && answer.error.kind).toBe('unreachable');
    expect(s.batches.every((c) => listed(c).length > 4)).toBe(true);
  });

  const stoppedRead = async (count: number) => {
    let ai: ReturnType<typeof setup>['ai'] | null = null;
    const reads = async (c: Call, k: number) => {
      if (k === 1) expect((await ai!.stop!('run-1')).ok).toBe(true);
      return refuseOver(4, [])(c);
    };
    const s = setup(permits(count), folderThenAnswer, { reads });
    ai = s.ai;
    expect((await s.ai.answer({ ...ask('Review the permits folder'), runId: 'run-1' })).ok).toBe(true);
    return s;
  };
  const notRead = 'Not read: documents 1–4 (the reading was stopped); documents 5–8 (the reading was stopped)';

  it('stopped by the person: no half is started, and the documents not read are listed', async () => {
    const s = await stoppedRead(200);
    expect(s.batches.length).toBe(3);
    expect(s.turns[1].prompt).toContain('The person stopped the reading of VDR/Permits');
    expect(s.turns[1].prompt).toContain(notRead);
  });

  it('stopped after every batch has begun: still said to be stopped, and the batches counted are batches', async () => {
    const s = await stoppedRead(24);
    expect(s.batches.length).toBe(3);
    expect(s.turns[1].prompt).toContain('The person stopped the reading of VDR/Permits');
    expect(s.turns[1].prompt).toContain('3 batches could not be read');
    expect(s.turns[1].prompt).toContain(notRead);
  });

  it('counts the batches that said nothing as batches, not as the halves they were read in', async () => {
    const refusing = refuseOver(4, []);
    const reads = (c: Call) => {
      const first = listed(c).find((x) => x.path.endsWith('Permits/P001.pdf'));
      if (!first || listed(c).length > 4) return refusing(c);
      return { text: 'It is there. [1]', sources: [{ doc: first.tag, page: 1, quote: 'there' }] };
    };
    const s = setup(permits(24), folderThenAnswer, { reads });
    expect((await s.ai.answer(ask('Anything odd?'))).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('2 batches said nothing about it');
  });
});
