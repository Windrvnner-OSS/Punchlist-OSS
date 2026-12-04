// @vitest-environment node
// Export findings and export the Q&A list are actions: they return how the export ended as data (#1628).
import { describe, expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { dispatchWindowExport } from '../../src/app/windowExport';
import { CATALOG } from '../../src/app/catalog';
import { ExportFindings } from '../../src/app/actions/exportFindings';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { CreateFinding, ReviewFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { questionsSheet } from '../../src/domain/importExport';
import { ok, resultValue } from '../../src/domain/result';
import { FINDINGS, freshStore, largeDeal, make, QUESTIONS, refusal } from './dealKit';

const SOURCES = 900;
const LENDER_QUESTIONS = 7;
const TAX_FINDINGS = 3;
const REVIEWED_TAX_FINDINGS = 2;
const BOTH_FIRMS = ['Counsel', 'Lender'];
const ALL_QUESTIONS = { status: 'all', workstream: '', askedBy: BOTH_FIRMS } as const;
const ALL_FINDINGS = { status: 'all', workstream: '', reviewedOnly: false } as const;

type Saved = { name: string; bytes: Uint8Array };

/** A large deal with a second firm's questions, and a `save` that records what it is given. */
async function exportDeal(answer: 'saved' | 'canceled' = 'saved') {
  const saved: Saved[] = [];
  const save = async (name: string, bytes: Uint8Array) => {
    saved.push({ name, bytes });
    return { ok: true as const, value: answer };
  };
  const made = make({ fs: { save } });
  const dealId = await largeDeal(made);
  const rows = Array.from({ length: LENDER_QUESTIONS }, (_, index) => ({
    n: QUESTIONS + index + 1,
    text: `Lender question ${index + 1}: what is the hedging policy?`,
    askedBy: 'Lender',
    received: '2026-11-02',
    workstream: 'Financing',
    priority: 'High',
    response: '',
    respondedBy: '',
    responded: '',
    status: '',
  } as const));
  const imported = await made.store.dispatch(ImportQuestions, { dealId, mode: 'append', rows });
  expect(imported.ok).toBe(true);
  return { ...made, dealId, saved };
}

async function addTaxFindings(made: Awaited<ReturnType<typeof exportDeal>>) {
  const { store, dealId } = made;
  for (let index = 0; index < TAX_FINDINGS; index++) {
    await store.dispatch(CreateFinding, { dealId, title: `Tax finding ${index}`, workstream: 'Tax' }, { quiet: true });
  }
  const tax = dealFindings(store.get(), dealId).filter((finding) => finding.workstream === 'Tax');
  for (const finding of tax.slice(0, REVIEWED_TAX_FINDINGS)) {
    const reviewed = await store.dispatch(ReviewFinding, { dealId, findingId: finding.id, reviewed: true });
    expect(reviewed.ok).toBe(true);
  }
}

describe('the export actions', () => {
  it('exports all filtered rows in order from a cold window deal and refuses outside access', async () => {
    const { store, dealId, saved } = await exportDeal();
    const cold = await freshStore(store, dealId);
    const request = { name: 'ExportQuestions', input: { dealId, ...ALL_QUESTIONS } } as const;
    const outside = createCatalogSession(cold, { kind: 'outside' });
    expect(outside.describe().map(({ name }) => name)).not.toContain(request.name);
    await expect(outside.dispatch(request)).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(saved).toHaveLength(0);
    const outcome = resultValue(await windowCatalog(cold).dispatch(request));
    expect(outcome).toMatchObject({ kind: 'action', data: { status: 'saved', rows: QUESTIONS + LENDER_QUESTIONS } });
    const table = resultValue(await csvCodec.read(saved[0].bytes, saved[0].name));
    const [headings, ...rows] = questionsSheet(dealQuestions(store.get(), dealId));
    expect(table.columns).toEqual(headings);
    expect(table.rows).toEqual(rows.map((row) => row.map(String)));
    expect(saved).toHaveLength(1);
  });

  it('refuses a new export on a quiescing store before opening a save picker', async () => {
    const { store, dealId, saved } = await exportDeal();
    await store.quiesce();
    const request = { name: 'ExportQuestions', input: { dealId, ...ALL_QUESTIONS } } as const;
    await expect(windowCatalog(store).dispatch(request)).resolves.toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(saved).toHaveLength(0);
  });

  it('does not write a native export picked after the catalog retires', async () => {
    const { store, dealId, saved } = await exportDeal();
    const fs = store.services.fs;
    const writePicked = async () => ok('saved' as const);
    fs.writePicked = writePicked;
    fs.pickSave = async () => {
      retireWindowCatalog(store);
      return ok({ id: 'late-export', ext: 'csv' });
    };
    const legacySave = fs.save;
    fs.save = async (...args) => {
      await fs.pickSave!('', []);
      return legacySave(...args);
    };
    const request = { name: 'ExportQuestions', input: { dealId, ...ALL_QUESTIONS } } as const;
    await expect(windowCatalog(store).dispatch(request)).resolves.toMatchObject({ ok: false });
    expect(saved).toHaveLength(0);
  });

  it('are in the catalog', () => {
    expect(CATALOG.find((entry) => entry.name === 'ExportQuestions')).toBe(ExportQuestions);
    expect(CATALOG.find((entry) => entry.name === 'ExportFindings')).toBe(ExportFindings);
  });

  it('save every firm\'s questions once and say how many rows', async () => {
    const { store, dealId, saved } = await exportDeal();
    const result = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS });
    expect(result.ok && result.value).toEqual({
      status: 'saved',
      rows: QUESTIONS + LENDER_QUESTIONS,
      fileName: saved[0]?.name,
      cellsCut: 0,
    });
    expect(saved).toHaveLength(1);
  });

  it('save one firm\'s questions in a file named for it', async () => {
    const { store, dealId, saved } = await exportDeal();
    const result = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS, askedBy: ['Lender'] });
    expect(result.ok && result.value).toEqual({
      status: 'saved',
      rows: LENDER_QUESTIONS,
      fileName: 'Project Proseware Q&A log - Lender.csv',
      cellsCut: 0,
    });
    expect(saved.map((file) => file.name)).toEqual(['Project Proseware Q&A log - Lender.csv']);
  });

  it('report a canceled save with the rows it would have held', async () => {
    const { store, dealId } = await exportDeal('canceled');
    const result = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS, askedBy: ['Lender'] });
    expect(result.ok && result.value).toEqual({
      status: 'canceled',
      rows: LENDER_QUESTIONS,
      fileName: 'Project Proseware Q&A log - Lender.csv',
      cellsCut: 0,
    });
  });

  it('refuse a selection with no questions and a deal that is not there', async () => {
    const { store, dealId, saved } = await exportDeal();
    const none = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS, askedBy: ['Nobody'] });
    expect(refusal(none)).toMatchObject({ message: 'Nothing to export' });
    const gone = await ExportQuestions.run(store, { dealId: 'missing', ...ALL_QUESTIONS });
    expect(refusal(gone)).toMatchObject({ message: 'Deal not found' });
    expect(saved).toHaveLength(0);
  });

  it('save the reviewed findings of one workstream and say how many', async () => {
    const made = await exportDeal();
    await addTaxFindings(made);
    const input = { dealId: made.dealId, status: 'all', workstream: 'Tax', reviewedOnly: true } as const;
    const result = await ExportFindings.run(made.store, input);
    expect(result.ok && result.value).toEqual({
      status: 'saved',
      rows: REVIEWED_TAX_FINDINGS,
      fileName: 'Project Proseware findings.csv',
      cellsCut: 0,
    });
  });

  it('refuse an empty findings selection and a deal that is not there', async () => {
    const { store, dealId } = await exportDeal();
    const none = await ExportFindings.run(store, { dealId, ...ALL_FINDINGS, workstream: 'Nowhere' });
    expect(refusal(none)).toMatchObject({ message: 'Nothing to export' });
    const gone = await ExportFindings.run(store, { dealId: 'missing', ...ALL_FINDINGS });
    expect(refusal(gone)).toMatchObject({ message: 'Deal not found' });
  });

  it('save all the findings of a large deal and say how many rows', async () => {
    const { store, dealId } = await exportDeal();
    const held = dealFindings(store.get(), dealId).length;
    expect(held).toBeGreaterThanOrEqual(FINDINGS);
    const result = await ExportFindings.run(store, { dealId, ...ALL_FINDINGS });
    expect(result.ok && result.value).toMatchObject({ status: 'saved', rows: held, cellsCut: 0 });
  });

  it('say how many cells were cut when a finding\'s sources do not fit one cell', async () => {
    const { store, dealId } = await exportDeal();
    const sources = Array.from({ length: SOURCES }, (_, index) => ({
      doc: `Lease agreement for site ${index} - executed copy.pdf`, loc: '', docId: `doc_${index}`,
    }));
    const held = dealFindings(store.get(), dealId).length;
    const created = await store.dispatch(CreateFinding, { dealId, title: 'Many leases', workstream: 'Legal', sources });
    expect(created.ok).toBe(true);
    const result = await ExportFindings.run(store, { dealId, ...ALL_FINDINGS });
    expect(result.ok && result.value).toMatchObject({ status: 'saved', rows: held + 1, cellsCut: 1 });
  });

  it('refuse an empty list of firms: every firm wanted must be listed', async () => {
    const { store, dealId, saved } = await exportDeal();
    const none = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS, askedBy: [] });
    expect(refusal(none)).toMatchObject({ message: 'Nothing to export' });
    expect(saved).toHaveLength(0);
  });

  it('return the text of a sheet writer that rejects', async () => {
    const { store, dealId } = await exportDeal();
    const write = async () => {
      throw new Error('writer broke');
    };
    store.services.sheets = { ...csvCodec, write };
    const result = await ExportQuestions.run(store, { dealId, ...ALL_QUESTIONS });
    expect(refusal(result)).toMatchObject({ message: 'writer broke' });
  });
});

it('claims one window export before opening a native picker', async () => {
  const { store, dealId } = await exportDeal();
  const request = { name: 'ExportQuestions', input: { dealId, ...ALL_QUESTIONS } } as const;
  let pickers = 0;
  store.services.fs.pickSave = async () => {
    pickers++;
    return ok(null);
  };
  store.services.fs.writePicked = async () => ok('saved');
  const { dispatch } = windowCatalog(store);
  const first = dispatch(request);
  const second = dispatch(request);
  expect(await second).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(await first).toMatchObject({ ok: true, value: { data: { status: 'canceled' } } });
  expect(pickers).toBe(1);
});


it('closes only the export dialog that owned the completed save', async () => {
  const { store, dealId } = await exportDeal();
  const request = { name: 'ExportQuestions', input: { dealId, ...ALL_QUESTIONS } } as const;
  store.ui({ dialog: { kind: 'exportQa', dealId } });
  expect((await dispatchWindowExport(store, request)).ok).toBe(true);
  expect(store.get().ui.dialog).toBeNull();
  expect(store.get().ui.toasts.at(-1)?.text).toMatch(/^Exported .+ questions to Excel$/);

  store.ui({ dialog: { kind: 'exportQa', dealId } });
  const replacement = { kind: 'importQa' as const, dealId };
  store.services.fs.save = async () => {
    store.ui({ dialog: replacement });
    return ok('saved');
  };
  expect((await dispatchWindowExport(store, request)).ok).toBe(true);
  expect(store.get().ui.dialog).toBe(replacement);
});
