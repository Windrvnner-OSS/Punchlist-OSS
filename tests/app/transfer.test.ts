import { describe, it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { readCsv } from '../../src/domain/sheets';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, EditQuestionField, SetResponse, SetQuestionStatus } from '../../src/app/commands/questions';
import { CreateFinding } from '../../src/app/commands/findings';
import { RequestDraft, AcceptDraft } from '../../src/app/commands/drafts';
import { fail, ok } from '../../src/domain/result';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import {
  qaFilterFromPage, exportQuestions, exportFindings, readImportFile, previewImport, type QaExportFilter,
} from '../../src/app/transfer';
import { windowCatalog } from '../../src/app/windowCatalog';
import { readListFile } from '../../src/app/listRead';
import { search, loadAllForSearch } from '../../src/app/search';
import { prepareImport, suggestMapping, TEXT_MAX } from '../../src/domain/importExport';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
function make(kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo(clock.now, kv);
  const saved: { name: string; bytes: Uint8Array }[] = []; const calls = { brief: 0 }; let saveResult: any = { ok: true, value: 'saved' };
  // a draft is always found, with two sources, so a test can take an AI draft as a response
  const ai = { ...mockAi(opts, repo), draft: async () => ok({ status: 'found' as const, text: 'The lock-up is 1.10x.', sources: [{ doc: 'Credit agreement.pdf', loc: 'p. 41', docId: 'doc_fa' }, { doc: 'Model.xlsx', loc: 'CFADS!C3', docId: 'doc_model' }] }) };
  const store = new Store({
    repo,
    ai: { ...ai, dealBrief: (id) => { calls.brief++; return ai.dealBrief(id); } },
    docs: mockDocuments(opts),
    fs: {
      pickFolders: null,
      pathFor: null,
      save: async (name, bytes) => {
        if (saveResult.ok && saveResult.value === 'saved') saved.push({ name, bytes });
        return saveResult;
      },
    },
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, kv, repo, saved, calls, setSave: (r: any) => { saveResult = r; } };
}
const fileOf = (name: string, bytes: Uint8Array) => ({ name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });

const NOTHING_TO_CHANGE = {
  ok: true, value: {
    created: 0, updated: 0, restored: 0, changes: [], suggestions: [],
    rows: expect.arrayContaining([expect.objectContaining({ outcome: 'unchanged' })]),
  },
};

describe('export and import through the ports', () => {
  it('exports the chosen questions, names the file safely, and the file imports back unchanged', async () => {
    const { store, saved } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum / "Q4"', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR covenant?\nAnd the lock-up?' });
    await store.dispatch(CreateQuestion, { dealId, text: 'Second' });
    const [q1, q2] = dealQuestions(store.get(), dealId);
    await store.dispatch(EditQuestionField, { dealId, questionId: q1.id, field: 'askedBy', value: 'Lender A' });
    await store.dispatch(EditQuestionField, { dealId, questionId: q1.id, field: 'received', value: '2026-11-01' });
    await store.dispatch(EditQuestionField, { dealId, questionId: q2.id, field: 'askedBy', value: 'Lender B' });
    await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: '1.20x & 1.10x <lock-up>' });
    await store.dispatch(SetQuestionStatus, { dealId, questionId: q1.id, status: 'answered' });
    const before = JSON.stringify(store.get().questions);

    const r = await exportQuestions(store, dealId, { status: 'all', workstream: '', askedBy: ['Lender A'] });
    expect(r.ok && r.value.rows).toBe(1);
    expect(saved[0].name).toBe('Project Datum Q4 Q&A log - Lender A.csv');                  // the stand-in writes CSV; the app writes .xlsx through LibreOffice (tests/backend/sheets)
    expect(JSON.stringify(store.get().questions)).toBe(before);                 // exporting changes nothing

    const back = await readImportFile(store, fileOf('log.csv', saved[0].bytes));
    expect(back.ok).toBe(true); if (!back.ok) return;
    const p = prepareImport(back.value.rows, back.value.mapping);
    expect(p.rows).toEqual([{
      n: 1, text: 'What is the DSCR covenant?\nAnd the lock-up?', askedBy: 'Lender A', received: '2026-11-01',
      workstream: '', priority: 'High', response: '1.20x & 1.10x <lock-up>', respondedBy: '', responded: '',
      status: 'answered', line: 2,
      cells: { number: '1', priority: 'High', status: 'Answered', received: '2026-11-01' },
    }]);
    const again = await store.dispatch(ImportQuestions, { dealId, rows: p.rows });
    expect(again.ok).toBe(true);
    expect(JSON.stringify(store.get().questions)).toBe(before);                 // a round trip is a no-op
  });

  it('an AI draft taken as a response, with a line break added at its end, '
    + 'comes back from its own export unchanged, origin and sources kept', async () => {
    const { store, saved } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: '  What is the lock-up?' });
    const [q1] = dealQuestions(store.get(), dealId);
    await store.dispatch(RequestDraft, { dealId, questionId: q1.id });
    for (let i = 0; i < 100 && store.get().questions[q1.id].draft?.status !== 'found'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await store.dispatch(AcceptDraft, { dealId, questionId: q1.id })).ok).toBe(true);
    await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: 'The lock-up is 1.10x.\n' });
    const before = store.get().questions[q1.id];
    expect(before.provenance).toMatchObject({
      origin: 'ai', sources: [{ doc: 'Credit agreement.pdf' }, { doc: 'Model.xlsx' }],
    });
    await exportQuestions(store, dealId, { status: 'all', workstream: '', askedBy: [before.askedBy] });
    const back = await readImportFile(store, fileOf('log.csv', saved[0].bytes));
    if (!back.ok) throw new Error(back.error.message);
    const p = prepareImport(back.value.rows, back.value.mapping, undefined, { headings: back.value.columns });
    expect(previewImport(store, dealId, p.rows)).toEqual(NOTHING_TO_CHANGE);
    expect((await store.dispatch(ImportQuestions, { dealId, rows: p.rows })).ok).toBe(true);
    expect(store.get().questions[q1.id]).toEqual(before);
  });

  it('a response changed in the file only in its spaces is shown as such, and is the file’s own', async () => {
    const { store } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'What is the lock-up?' }); const [q1] = dealQuestions(store.get(), dealId);
    await store.dispatch(RequestDraft, { dealId, questionId: q1.id });
    for (let i = 0; i < 100 && store.get().questions[q1.id].draft?.status !== 'found'; i++) await new Promise((r) => setTimeout(r, 10));
    await store.dispatch(AcceptDraft, { dealId, questionId: q1.id });
    const was = store.get().questions[q1.id];
    const t = readCsv(new TextEncoder().encode('Number,Question,Response\n1,What is the lock-up?,"The lock-up  is 1.10x.\n"\n2,New,\n')); if (!t.ok) throw new Error('csv');
    const rows = prepareImport(t.value.rows, suggestMapping(t.value.columns)).rows;
    expect(previewImport(store, dealId, rows)).toMatchObject({
      ok: true, value: {
        changes: [{
          n: 1, field: 'Response', from: 'The lock-up is 1.10x.', to: 'The lock-up  is 1.10x.\n', spacing: true,
        }],
      },
    });
    await store.dispatch(ImportQuestions, { dealId, rows });
    const kept = { response: 'The lock-up  is 1.10x.\n', provenance: { origin: 'ai', sources: was.provenance!.sources } };
    expect(store.get().questions[q1.id]).toMatchObject(kept);
    expect(was.provenance).toMatchObject({ origin: 'ai' });
    // other words are a new response, written by whoever the file says responded
    const changed = [['1', 'What is the lock-up?', 'The lock-up is 1.20x.']];
    const prepared = prepareImport(changed, suggestMapping(['Number', 'Question', 'Response']));
    await store.dispatch(ImportQuestions, { dealId, rows: prepared.rows });
    expect(store.get().questions[q1.id].provenance).toMatchObject({ origin: 'human', sources: [] });
  });

  it('names and workstream are kept as written, through an export and merge and within one file', async () => {
    const { store, saved } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'One' }); const [q1] = dealQuestions(store.get(), dealId);
    const fields = [['askedBy', 'Lender A '], ['respondedBy', ' Sponsor'], ['workstream', 'Legal']] as const;
    for (const [field, value] of fields) {
      await store.dispatch(EditQuestionField, { dealId, questionId: q1.id, field, value });
    }
    await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: '  Yes, as written.\n' });
    const before = JSON.stringify(store.get().questions);
    await exportQuestions(store, dealId, { status: 'all', workstream: '', askedBy: ['Lender A '] });
    const back = await readImportFile(store, fileOf('log.csv', saved[0].bytes)); if (!back.ok) throw new Error(back.error.message);
    const p = prepareImport(back.value.rows, back.value.mapping);
    expect(p.rows[0]).toMatchObject({
      askedBy: 'Lender A ', respondedBy: ' Sponsor', workstream: 'Legal', response: '  Yes, as written.\n',
    });
    expect(previewImport(store, dealId, p.rows)).toEqual(NOTHING_TO_CHANGE);
    await store.dispatch(ImportQuestions, { dealId, rows: p.rows });
    expect(JSON.stringify(store.get().questions)).toBe(before);                 // the round trip changes nothing
    // a file that has the name with and without a space after it gives one submitter
    const t = readCsv(new TextEncoder().encode('Question,Submitted by,Workstream\nTwo,"Lender A ", Tax\nThree,Lender A,Tax\n')); if (!t.ok) throw new Error('csv');
    const imported = prepareImport(t.value.rows, suggestMapping(t.value.columns));
    await store.dispatch(ImportQuestions, { dealId, rows: imported.rows });
    const added = dealQuestions(store.get(), dealId).filter((q) => q.text !== 'One');
    expect(added.map((q) => q.askedBy)).toEqual(['Lender A ', 'Lender A']);
    expect(added.map((q) => q.workstream)).toEqual([' Tax', 'Tax']);   // kept as the file writes it
  });

  async function oneQuestion() {
    const { store } = make();
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'One' });
    const [first] = dealQuestions(store.get(), dealId);
    return { store, dealId, first };
  }
  const fileRows = (csv: string) => {
    const table = readCsv(new TextEncoder().encode(csv));
    if (!table.ok) throw new Error('csv');
    return prepareImport(table.value.rows, suggestMapping(table.value.columns)).rows;
  };

  it('a submitter the log holds with a trailing space stays when the file’s differs only by that space', async () => {
    const { store, dealId, first } = await oneQuestion();
    await store.dispatch(EditQuestionField, { dealId, questionId: first.id, field: 'askedBy', value: 'Lender A ' });
    const rows = fileRows('Number,Question,Submitted by\n1,One,Lender A\n');
    await store.dispatch(ImportQuestions, { dealId, rows });
    expect(store.get().questions[first.id].askedBy).toBe('Lender A ');
  });

  it('a response from a responder spelled with other capitals keeps the stored responder as its author', async () => {
    const { store, dealId, first } = await oneQuestion();
    await store.dispatch(EditQuestionField, { dealId, questionId: first.id, field: 'respondedBy', value: 'Spónsor' });
    const rows = fileRows('Number,Question,Response,Responded by\n1,One,Agreed,SPONSOR\n');
    await store.dispatch(ImportQuestions, { dealId, rows });
    const question = store.get().questions[first.id];
    expect(question.respondedBy).toBe('Spónsor');
    expect(question.provenance?.actor).toBe('Spónsor');
  });

  it('a file response differing from an accepted draft only in spaces is stored as the file has it, origin kept', async () => {
    const { store, dealId, first } = await oneQuestion();
    await store.dispatch(RequestDraft, { dealId, questionId: first.id });
    for (let i = 0; i < 100 && store.get().questions[first.id].draft?.status !== 'found'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await store.dispatch(AcceptDraft, { dealId, questionId: first.id });
    const text = store.get().questions[first.id].response;
    const rows = fileRows(`Number,Question,Response\n1,One,"${text}  "\n`);
    await store.dispatch(ImportQuestions, { dealId, rows });
    const kept = store.get().questions[first.id];
    expect(kept.response).toBe(`${text}  `);
    expect(kept.provenance).toMatchObject({ origin: 'ai' });
  });

  it('nothing longer than one Excel cell is ever saved, so the Q&A log '
    + 'exports whole and comes back unchanged', async () => {
    const { store, saved } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
    await store.dispatch(CreateQuestion, { dealId, text: 'Long one' }); const [q1] = dealQuestions(store.get(), dealId);
    // one character over the cell: refused, with the reason, and nothing changes
    const over = await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: 'x'.repeat(TEXT_MAX + 1) }, { quiet: true });
    expect(over.ok).toBe(false); expect((over as any).error.message).toMatch(/at most 32,767 characters/); expect(store.get().questions[q1.id].response).toBe('');
    expect((await store.dispatch(EditQuestionField, { dealId, questionId: q1.id, field: 'text', value: 'q'.repeat(TEXT_MAX + 1) }, { quiet: true })).ok).toBe(false);
    // exactly a cell: saved, exported whole, and a merge of that file changes nothing
    const full = Array.from({ length: 900 }, (_, i) => `Clause ${i}: the lender may sweep cash.\r\n`).join('').slice(0, TEXT_MAX);
    expect((await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: full })).ok).toBe(true);
    const filter: QaExportFilter = { status: 'all', workstream: '', askedBy: [q1.askedBy] };
    const ex = await exportQuestions(store, dealId, filter);
    expect(ex.ok && ex.value.rows).toBe(1);
    const back = await readImportFile(store, fileOf('log.csv', saved[0].bytes)); if (!back.ok) throw new Error(back.error.message);
    const p = prepareImport(back.value.rows, back.value.mapping);
    expect(p.rows[0].response.endsWith('[cut: longer than Excel allows in one cell]')).toBe(false);
    // its line breaks are stored as CR LF in the app and come back as LF: that is no change to the response
    expect(previewImport(store, dealId, p.rows)).toEqual(NOTHING_TO_CHANGE);
  });

  it('reports cancel and a refused window export before saving one copy', async () => {
    const { store, saved, setSave } = make();
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const [dealId] = Object.keys(store.get().deals);
    await store.loadDeal(dealId);
    const title = 'Curtailment risk';
    await store.dispatch(CreateFinding, { dealId, title, workstream: 'Technical' });
    const request = {
      name: 'ExportFindings',
      input: { dealId, status: 'open', workstream: 'Technical', reviewedOnly: false },
    } as const;
    setSave(ok('canceled'));
    await expect(windowCatalog(store).dispatch(request)).resolves.toMatchObject({
      ok: true, value: { kind: 'action', data: { status: 'canceled', rows: 1, cellsCut: 0 } },
    });
    setSave(fail({ kind: 'failed', message: 'disk' }));
    await expect(windowCatalog(store).dispatch(request)).resolves.toEqual(fail({ kind: 'failed', message: 'disk' }));
    expect(saved).toHaveLength(0);
    setSave(ok('saved'));
    await expect(windowCatalog(store).dispatch(request)).resolves.toMatchObject({
      ok: true, value: { kind: 'action', data: { status: 'saved', rows: 1, cellsCut: 0 } },
    });
    expect(saved).toHaveLength(1);
    const table = readCsv(saved[0].bytes);
    expect(table.ok && table.value.rows[0][0]).toBe(title);
  });

  it('reports a canceled save, an empty selection and a failed save without claiming an export', async () => {
    const { store, saved, setSave } = make(); await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
    await store.dispatch(CreateFinding, { dealId, title: 'Curtailment risk', workstream: 'Technical' });
    expect((await exportFindings(store, dealId, { status: 'closed', workstream: '', reviewedOnly: false })).ok).toBe(false);
    setSave({ ok: true, value: 'canceled' });
    const c = await exportFindings(store, dealId, { status: 'all', workstream: '', reviewedOnly: false });
    expect(c.ok && c.value.status).toBe('canceled');
    setSave({ ok: false, error: { kind: 'failed', message: 'disk' } });
    expect((await exportFindings(store, dealId, { status: 'all', workstream: '', reviewedOnly: false })).ok).toBe(false);
    setSave({ ok: true, value: 'saved' });
    const okr = await exportFindings(store, dealId, { status: 'all', workstream: '', reviewedOnly: false });
    expect(okr.ok && okr.value.rows).toBe(1);
    expect(saved.map((s) => s.name)).toEqual(['Project Datum findings.csv']);                      // the stand-in writes CSV; the app writes .xlsx through LibreOffice
    const t = readCsv(saved[0].bytes); expect(t.ok && t.value.columns.slice(0, 5)).toEqual(['Title', 'Detail', 'Workstream', 'Status', 'Raised']);
    expect(t.ok && [t.value.rows[0][0], t.value.rows[0][2], t.value.rows[0][3]]).toEqual(['Curtailment risk', 'Technical', 'Open']);
  });

  it('refuses files it cannot read, by type and content', async () => {
    const { store } = make(); await store.boot();
    expect((await readImportFile(store, fileOf('notes.docx', new Uint8Array([80, 75, 3, 4])))).ok).toBe(false);
    expect((await readImportFile(store, fileOf('bad.xlsx', new Uint8Array([1, 2, 3, 4])))).ok).toBe(false);
    expect((await readImportFile(store, fileOf('headers-only.csv', new TextEncoder().encode('Number,Question\n')))).ok).toBe(false);
  });
});

describe('files of any size are read (#1060)', () => {
  /** a Q&A log of 2,500 questions, each with a long response, about 21 MB */
  const bigLog = () => {
    const response = 'The lender confirms the covenant package as described. '.repeat(160);
    const rows = Array.from({ length: 2500 }, (_, i) => `${i + 1},"Question ${i + 1} on the deal","${response}"`);
    return new TextEncoder().encode(['No.,Question,Response', ...rows].join('\n'));
  };

  it('reads a Q&A log over 20 MB', async () => {
    const { store } = make();
    const bytes = bigLog();
    expect(bytes.length).toBeGreaterThan(20 * 1024 * 1024);
    const back = await readImportFile(store, fileOf('log.csv', bytes));
    if (!back.ok) throw new Error(back.error.message);
    expect(back.value.rows.length).toBe(2500);
  }, 30_000);

  it('reads a checklist file over 20 MB', async () => {
    const { store } = make();
    const bytes = bigLog();
    expect(bytes.length).toBeGreaterThan(20 * 1024 * 1024);
    const back = await readListFile(store, fileOf('list.txt', bytes));
    if (!back.ok) throw new Error(back.error.message);
    expect(back.value.lines).toHaveLength(2501);
  }, 30_000);

  it('a file that cannot be opened says so', async () => {
    const { store } = make();
    const arrayBuffer = async (): Promise<ArrayBuffer> => { throw new Error('gone'); };
    const qa = await readImportFile(store, { name: 'log.csv', arrayBuffer });
    const checklist = await readListFile(store, { name: 'list.txt', arrayBuffer });
    expect(qa.ok ? '' : qa.error.message).toBe('The file could not be opened: gone');
    expect(checklist.ok ? '' : checklist.error.message).toBe('The file could not be opened: gone');
  });
});

describe('search across deals', () => {
  it('finds deals, findings, cited documents and questions in deals not yet opened, without asking the AI for anything', async () => {
    const kv = disk();
    { const a = make(kv); await a.store.boot();
      await a.store.dispatch(CreateDeal, { name: 'Datum', folders: [] }); await a.store.dispatch(CreateDeal, { name: 'Margie', folders: [] });
      const [k, l] = Object.values(a.store.get().deals).sort((x, y) => x.name.localeCompare(y.name));
      await a.store.loadDeal(k.id); await a.store.loadDeal(l.id);
      await a.store.dispatch(CreateFinding, { dealId: l.id, title: 'Substation deposit unfunded', workstream: 'Legal' });
      await a.store.dispatch(CreateQuestion, { dealId: l.id, text: 'Who holds the substation lease?' });
      await a.store.dispatch(CreateQuestion, { dealId: k.id, text: 'Unrelated' }); }
    const { store, calls } = make(kv); await store.boot();                       // a new session: nothing visited
    expect(search(store.get(), '').map((h) => h.title).sort()).toEqual(['Project Datum', 'Project Margie']);
    expect(search(store.get(), 'substation')).toEqual([]);
    await loadAllForSearch(store);
    const hits = search(store.get(), 'SUBSTATION');
    expect(hits.map((h) => h.where).sort()).toEqual(['Project Margie', 'Project Margie · Q1']);
    const qh = hits.find((h) => h.hash.startsWith('qa-'))!;
    expect(qh.ui).toMatchObject({ qaFilter: { status: 'all', workstream: '', text: '' } }); expect(store.get().questions[qh.ui!.selectedQuestion!].text).toMatch(/substation/);
    expect(search(store.get(), 'q1').length).toBe(2);
    expect(calls.brief).toBe(0);
    const lam = Object.values(store.get().deals).find((d) => d.name === 'Project Margie')!;
    await store.loadDeal(lam.id);   // opening the deal page fetches its gaps, never a summary
    expect(calls.brief).toBe(0);
  });
});

describe('a port that rejects gives a failed result with its own text', () => {
  const boom = async (): Promise<never> => { throw new Error('boom'); };
  const text = (result: { ok: boolean; error?: { message: string } }) => (result.ok ? '' : result.error?.message);
  async function dealWithQuestion() {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(made.store.get().deals)[0];
    await made.store.loadDeal(dealId);
    await made.store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR covenant?' });
    return { ...made, dealId };
  }

  it.each(['sheets.write', 'fs.save'] as const)('exports when %s rejects', async (port) => {
    const { store, dealId } = await dealWithQuestion();
    if (port === 'sheets.write') store.services.sheets = { ...store.services.sheets, write: boom };
    else store.services.fs = { ...store.services.fs, save: boom };
    const filter = qaFilterFromPage(store.get(), dealId);
    expect(text(await exportQuestions(store, dealId, { ...filter, status: 'all' }))).toBe('boom');
  });

  it('reads an import file when sheets.read rejects', async () => {
    const { store } = make();
    store.services.sheets = { ...store.services.sheets, read: boom };
    expect(text(await readImportFile(store, fileOf('log.csv', new Uint8Array([1]))))).toBe('boom');
  });

  it('reads a checklist document when sheets.text rejects', async () => {
    const { store } = make();
    store.services.sheets = { ...store.services.sheets, text: boom };
    expect(text(await readListFile(store, fileOf('list.docx', new Uint8Array([1]))))).toBe('boom');
  });
});

it('names a single-firm export by the canonical spelling and keeps each original cell', async () => {
  const { store, saved } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId);
  const mapping = suggestMapping(['No.', 'Question', 'Submitted by']);
  const rows = prepareImport([['1', 'Confirm leverage', 'Müller'], ['2', 'Confirm pricing', 'MULLER']], mapping).rows;
  expect((await store.dispatch(ImportQuestions, { dealId, rows })).ok).toBe(true);
  const filter: QaExportFilter = { status: 'all', workstream: '', askedBy: ['Muller'] };
  const result = await exportQuestions(store, dealId, filter);
  expect(result.ok && result.value.rows).toBe(2);
  expect(saved[0].name).toBe('Project Datum Q&A log - MULLER.csv');
  const file = await readImportFile(store, fileOf(saved[0].name, saved[0].bytes));
  expect(file.ok && prepareImport(file.value.rows, file.value.mapping).rows.map((row) => row.askedBy))
    .toEqual(['Müller', 'MULLER']);
});
