// @vitest-environment node
// Export findings and export the Q&A list are actions: they return how the export ended as data (#1628).
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { ExportFindings } from '../../src/app/actions/exportFindings';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { CreateFinding, ReviewFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealFindings } from '../../src/app/state';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { largeDeal, make, QUESTIONS, refusal } from './dealKit';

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
    });
  });

  it('refuse an empty findings selection and a deal that is not there', async () => {
    const { store, dealId } = await exportDeal();
    const none = await ExportFindings.run(store, { dealId, ...ALL_FINDINGS, workstream: 'Nowhere' });
    expect(refusal(none)).toMatchObject({ message: 'Nothing to export' });
    const gone = await ExportFindings.run(store, { dealId: 'missing', ...ALL_FINDINGS });
    expect(refusal(gone)).toMatchObject({ message: 'Deal not found' });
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
