// @vitest-environment node
// A service that rejects (throws) leaves no in-progress mark set: each site ends in its existing failed state, and
// the same action works on the next call (#1632).
import { windowCatalog } from '../../src/app/windowCatalog';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { MemoryLocal } from '../../src/adapters/local';
import { ChecklistImportSession } from '../../src/app/checklistImportSession';
import { SignInConnection, SharedFolderConnection } from '../../src/app/connection';
import { CreateDeal } from '../../src/app/commands/deals';
import { ask, askVerdict, convKey, loadPage, retry, type Scope } from '../../src/app/conversations';
import { attachFiles, chipsSendable } from '../../src/app/attachments';
import { openNewDeal, readDealFolder } from '../../src/app/dealFolders';
import { submitDealForm } from '../../src/app/dealSetup';
import { responseMergeView, selectResponseMerge, watchResponseMerges } from '../../src/app/drafting';
import { importKey, initializeKeptImports, keepImport, keptImportsReady } from '../../src/app/keptImports';
import { initializeKeptText } from '../../src/app/keptText';
import { QaImportLayout } from '../../src/app/qaImportLayout';
import { locate, openLocate, useLocated } from '../../src/app/relink';
import { submitUnresolved } from '../../src/app/addUnresolved';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { clearQaImport, loadQaImport, submitQaImport } from '../../src/app/qaImport';
import { prepareImport } from '../../src/domain/importExport';
import { readImportBytes, readImportFile, type ImportTable } from '../../src/app/transfer';
import { fail, ok } from '../../src/domain/result';
import { tableFrom } from '../../src/domain/sheets';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { checklistSpreadsheet, keepChecklistTable } from '../fixtures/checklistSpreadsheet';
import { largeDeal, make } from './dealKit';
import { recoveryApp, type RecoveryApp } from './recoveryKit';

/** Makes `target[name]` reject, and returns the way back to the real service. */
function rejecting<T extends object>(target: T, name: keyof T & string) {
  const calls = { count: 0 };
  const original = target[name];
  (target as Record<string, unknown>)[name] = async () => {
    calls.count++;
    throw new Error(`${name} rejected`);
  };
  return { calls, restore: () => { (target as Record<string, unknown>)[name] = original; } };
}

const unhandled: unknown[] = [];
const noteUnhandled = (reason: unknown) => { unhandled.push(reason); };
beforeAll(() => {
  initializeKeptText(new MemoryLocal());
});
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', noteUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', noteUnhandled);
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const updatedProposal = { sheet: 'Updated review', headerRow: 1, fields: { text: 'Question' } };

/** A 2,000-question workbook with the question in column 2 of its second sheet. */
function workbook() {
  const questions = portfolioQuestions().slice(0, 2_000);
  const head = ['Number', 'Question', 'Response'];
  const rows = questions.map((text, at) => [String(at + 1), text, `Reply ${at + 1}`]);
  return [{ name: 'Initial review', grid: [head, ...rows] }, { name: 'Updated review', grid: [head, ...rows] }];
}

describe('a chat reply', () => {
  it('ends as a failed reply that Retry answers when the model service rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const scope: Scope = { kind: 'deal', dealId };
    const ai = made.store.services.ai;
    const answer = rejecting(ai, 'answer');
    await ask(made.store, scope, 'Which of the 2,000 requests are still open?');
    const reply = made.store.get().threads[convKey(scope)].at(-1)!;
    expect(reply).toMatchObject({ role: 'ai', state: 'failed' });
    answer.restore();
    await retry(made.store, scope, reply.id);
    expect(made.store.get().threads[convKey(scope)].at(-1)).toMatchObject({ id: reply.id, state: 'done' });
  });

  it('keeps answering when a progress poll rejects, without an unhandled rejection', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const scope: Scope = { kind: 'deal', dealId };
    const ai = made.store.services.ai;
    const realAnswer = ai.answer.bind(ai);
    ai.answer = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return realAnswer(input);
    };
    ai.research = async () => {
      throw new Error('research rejected');
    };
    await ask(made.store, scope, 'Summarize the financing documents');
    await settle();
    expect(made.store.get().threads[convKey(scope)].at(-1)?.state).toBe('done');
    expect(unhandled).toEqual([]);
  });
});

describe('an answer check', () => {
  it('ends failed, not asking, and can be asked again', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const question = Object.values(made.store.get().questions).find((q) => q.dealId === dealId)!;
    const reply = { id: 'm1', role: 'ai' as const, text: 'Section 4 covers it.', state: 'done' as const, at: '' };
    const conversation = convKey({ kind: 'deal', dealId });
    made.store.setThread(conversation, [reply]);
    const key = `${reply.id}|${question.id}`;
    const addresses = rejecting(made.store.services.ai, 'addresses');
    await askVerdict(made.store, windowCatalog(made.store), conversation, question.id, reply.id);
    expect(made.store.get().ui.verdicts[key]).toBe('failed');
    addresses.restore();
    await askVerdict(made.store, windowCatalog(made.store), conversation, question.id, reply.id);
    expect(made.store.get().ui.verdicts[key]).toBeUndefined();
    expect(made.store.get().suggested[conversation]).toEqual([expect.objectContaining({
      question: question.id, verdict: { verdict: expect.any(String), why: expect.any(String) },
    })]);
  });
});

describe('a cited page', () => {
  it('ends failed, not loading, and is loaded again', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const ref = { doc: 'Credit agreement.pdf', docId: 'doc-credit', loc: 'p. 12' };
    const key = `${dealId}|${ref.docId}|${ref.loc}`;
    const docs = made.store.services.docs;
    const page = rejecting(docs, 'page');
    await loadPage(made.store, dealId, ref);
    expect(made.store.get().pages[key]).toBe('failed');
    page.restore();
    const view = { kind: 'pdf' as const, url: null, page: 12 };
    const again = vi.spyOn(docs, 'page').mockResolvedValue(ok(view));
    await loadPage(made.store, dealId, ref);
    expect(again).toHaveBeenCalledTimes(1);
    expect(made.store.get().pages[key]).toEqual(view);
  });
});

describe('an attachment chip', () => {
  it('comes off with a Retry notice, and does not block a send', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const conv = convKey({ kind: 'deal', dealId });
    const attach = rejecting(made.store.services.docs, 'attach');
    const file = new File(['Consent applies on a change of control.'], 'Consent.pdf');
    await attachFiles(made.store, { dealId, conv }, [file]);
    await vi.waitFor(() => expect(made.store.get().ui.toasts.some((t) => t.action?.label === 'Retry')).toBe(true));
    expect(made.store.get().ui.attachments).toEqual([]);
    expect(await chipsSendable(made.store, conv)).toBe(true);
    attach.restore();
    await attachFiles(made.store, { dealId, conv }, [file]);
    await vi.waitFor(() => expect(made.store.get().ui.attachments[0]?.state).toBe('done'));
    expect(unhandled).toEqual([]);
  });
});

describe('a new-deal folder read', () => {
  it('ends with the folder no longer reading, an error, and a second read that works', async () => {
    const made = make();
    await made.store.boot();
    openNewDeal(made.store);
    const { NewDealDraftSession } = await import('../../src/app/newDealDraft');
    const draft = new NewDealDraftSession(true, () => {});
    const form = made.store.get().ui.newDeal!;
    const path = 'D:/Transactions/Project Lucérne/VDR/01 Corporate';
    const scan = rejecting(made.store.services.docs, 'scanFolder');
    expect(await readDealFolder(made.store, draft, form, path)).toBe(false);
    expect(draft.isReading(path)).toBe(false);
    expect(made.store.get().ui.newDeal?.error).toContain('Couldn’t read');
    scan.restore();
    vi.spyOn(made.store.services.docs, 'scanFolder').mockResolvedValue(ok({ files: 40, size: '0.2 GB' }));
    expect(await readDealFolder(made.store, draft, form, path)).toBe(true);
    expect(made.store.get().ui.newDeal?.folders.map((folder) => folder.path)).toEqual([path]);
  });
});

describe('a response merge', () => {
  it('stops being busy, tells its listener, and drafts again on the next press', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const question = Object.values(made.store.get().questions).find((q) => q.dealId === dealId)!;
    const told: (string | undefined)[] = [];
    const stop = watchResponseMerges((_id, error) => { told.push(error); });
    const ai = made.store.services.ai;
    ai.merge = async () => {
      throw new Error('merge rejected');
    };
    selectResponseMerge(made.store, question, 'The log says the lender consented.');
    await vi.waitFor(() => expect(told).toHaveLength(1));
    expect(told[0]).toContain('merge rejected');
    expect(responseMergeView(question.id)).toMatchObject({ busy: false, hasDraft: false });
    ai.merge = async () => ok({ text: 'Merged reply' });
    selectResponseMerge(made.store, question, 'The log says the lender consented.');
    await vi.waitFor(() => expect(told).toHaveLength(2));
    expect(told[1]).toBeUndefined();
    expect(unhandled).toEqual([]);
    stop();
  });
});

describe('a deal load', () => {
  it('ends failed, not loading, when the records read rejects, and loads on retry', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const list = rejecting(made.store.services.repo, 'list');
    await made.store.retryDeal(dealId);
    expect(made.store.get().dealLoad[dealId]).toBe('failed');
    list.restore();
    await made.store.retryDeal(dealId);
    expect(made.store.get().dealLoad[dealId]).toBe('loaded');
    expect(Object.values(made.store.get().questions).filter((q) => q.dealId === dealId)).toHaveLength(2000);
  });
});

describe('a deal’s gaps', () => {
  it('end as a failed ask, not a rejection, and the rest of the refresh still runs', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const gaps = rejecting(made.store.services.ai, 'gaps');
    const progress = vi.spyOn(made.store, 'refreshProgress');
    await expect(made.store.refreshGaps(dealId)).resolves.toBeUndefined();
    expect(gaps.calls.count).toBe(1);
    expect(made.store.get().gaps[dealId]).toBeUndefined();
    expect(progress).toHaveBeenCalledTimes(1);
  });
});

describe('a document’s drafts and places', () => {
  it.each(['drafts', 'places'] as const)('are asked for again after the %s read rejects', async (which) => {
    const made = make();
    const dealId = await largeDeal(made);
    const docs = made.store.services.docs;
    const load = (which === 'drafts' ? made.store.loadDrafts : made.store.loadPlaces).bind(made.store);
    const read = rejecting(docs, which);
    await load(dealId, 'doc-1');
    expect(read.calls.count).toBe(1);
    await load(dealId, 'doc-1');
    expect(read.calls.count).toBe(2);
  });
});

describe('the new-deal form', () => {
  it('ends not busy, with an error, when a read rejects, and creates the deal on the next press', async () => {
    const made = make();
    await made.store.boot();
    openNewDeal(made.store);
    made.store.ui((ui) => ({ newDeal: { ...ui.newDeal!, name: 'Fabrikam' } }));
    const form = made.store.get().ui.newDeal!;
    const typedTaken = vi.fn();
    const addPath = async () => {
      throw new Error('scan rejected');
    };
    const first = await submitDealForm(made.store, { form, typed: 'D:/VDR', addPath, typedTaken });
    expect(first).toEqual({ done: false });
    expect(made.store.get().ui.newDeal).toMatchObject({ busy: false, error: expect.stringContaining('scan rejected') });
    const second = await submitDealForm(made.store, { form, typed: '', addPath, typedTaken });
    expect(second.done).toBe(true);
    expect(second.deal?.name).toContain('Fabrikam');
  });
});

describe('the Q&A import layout', () => {
  const apps: RecoveryApp[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) {
      app.store.closing();
      await app.repo.close();
    }
  });

  async function layoutOn() {
    const app = recoveryApp();
    apps.push(app);
    const sheets = workbook();
    app.store.services.sheets.read = async (_bytes, _name, where) => ok(tableFrom(sheets, where)!);
    const first = await readImportBytes(app.store, 'Requests.xlsx', new Uint8Array(4), { sheet: 'Initial review' });
    if (!first.ok) throw new Error(first.error.message);
    const layout = new QaImportLayout(app.store, first.value, first.value.mapping, () => {});
    return { app, layout, table: first.value as ImportTable };
  }

  it('stops asking when the proposal rejects, and asks again', async () => {
    const { app, layout, table } = await layoutOn();
    const proposal = rejecting(app.store.services.ai, 'layout');
    await layout.ask(table);
    expect(layout.view.asking).toBe(false);
    proposal.restore();
    app.store.services.ai.layout = async () => ok(updatedProposal);
    expect(await layout.ask(table)).toBe('');
    expect(layout.view.table?.sheet).toBe('Updated review');
  });

  it('keeps a newer ask’s mark when an older proposal rejects', async () => {
    const { app, layout, table } = await layoutOn();
    let rejectOlder: (reason: Error) => void = () => {};
    let answerNewer: (value: ReturnType<typeof ok>) => void = () => {};
    const replies = [
      new Promise((_, reject) => { rejectOlder = reject; }),
      new Promise((resolve) => { answerNewer = resolve; }),
    ];
    app.store.services.ai.layout = () => replies.shift() as never;
    const older = layout.ask(table);
    const newer = layout.ask(table);
    rejectOlder(new Error('older proposal rejected'));
    await older;
    expect(layout.view.asking).toBe(true);
    answerNewer(ok(updatedProposal));
    await newer;
    expect(layout.view.asking).toBe(false);
  });

  it('stops reading with an error when a sheet read rejects, and reads again', async () => {
    const { app, layout } = await layoutOn();
    const sheets = app.store.services.sheets;
    const read = rejecting(sheets, 'read');
    await layout.reread({ sheet: 'Updated review' });
    expect(layout.view.reading).toBe(false);
    expect(layout.view.error).toContain('read rejected');
    read.restore();
    sheets.read = async (_bytes, _name, where) => ok(tableFrom(workbook(), where)!);
    await layout.reread({ sheet: 'Updated review' });
    expect(layout.view).toMatchObject({ reading: false, error: '' });
    expect(layout.view.table?.sheet).toBe('Updated review');
  });
});

describe('Locate and Use these folders', () => {
  const place = { dealId: 'd_1', folder: 'D:/VDR', local: 'E:/VDR' };

  async function locating() {
    const made = make({ fs: { pickFolders: async () => ok(['E:/Moved']) } });
    await made.store.boot();
    openLocate(made.store);
    return made;
  }

  it('Locate stops being busy with an error, and locates on the next press', async () => {
    const made = await locating();
    const docs = made.store.services.docs;
    const top = rejecting(docs, 'locateTop');
    await locate(made.store, 'D:/VDR');
    expect(made.store.get().ui.locate).toMatchObject({ busy: false, error: expect.stringContaining('rejected') });
    top.restore();
    docs.locateTop = async () => ok([place]);
    await locate(made.store, 'D:/VDR');
    expect(made.store.get().ui.locate).toMatchObject({ busy: false, error: '' });
    expect(made.store.get().ui.locate?.located).toHaveLength(1);
  });

  it('Use these folders stops being busy with an error, and uses them on the next press', async () => {
    const made = await locating();
    const docs = made.store.services.docs;
    docs.locateTop = async () => ok([place]);
    await locate(made.store, 'D:/VDR');
    const placed = rejecting(docs, 'placeFolders');
    await useLocated(made.store);
    expect(made.store.get().ui.locate).toMatchObject({ busy: false, error: expect.stringContaining('rejected') });
    placed.restore();
    docs.placeFolders = async () => ok(1);
    await useLocated(made.store);
    expect(made.store.get().ui.locate).toBeNull();
  });
});

describe('the sign-in and shared-folder forms', () => {
  it('the key form stops being busy with an error, and takes the key on the next press', async () => {
    const paste = vi.fn().mockRejectedValueOnce(new Error('paste rejected')).mockResolvedValue(ok(undefined));
    const status = async () => ok({ signedIn: false } as never);
    const form = new SignInConnection({ status, startSso: async () => ok(undefined), paste });
    form.setKey('sk-test-key');
    await form.useKey();
    expect(form.get()).toMatchObject({ busy: false, error: { message: 'paste rejected', away: false } });
    await form.useKey();
    expect(paste).toHaveBeenCalledTimes(2);
    expect(form.get()).toMatchObject({ busy: false, key: '', error: null });
  });

  it('the folder form stops being busy with an error, and tries again on the next press', async () => {
    const use = vi.fn()
      .mockRejectedValueOnce(new Error('use rejected'))
      .mockResolvedValue(fail({ kind: 'failed', message: 'x' }));
    const form = new SharedFolderConnection({ get: async () => ok({} as never), pick: async () => ok(null), use });
    await form.useFolder('C:/OneDrive/Punchlist');
    expect(form.get()).toMatchObject({ busy: false, error: 'use rejected' });
    await form.useFolder('C:/OneDrive/Punchlist');
    expect(use).toHaveBeenCalledTimes(2);
  });
});

describe('the checklist import dialog', () => {
  let app: RecoveryApp;
  const sessions: ChecklistImportSession[] = [];
  beforeEach(async () => {
    initializeKeptImports(new MemoryKeptImports());
    await keptImportsReady;
    app = recoveryApp();
    await app.store.boot();
  });
  afterEach(async () => {
    for (const session of sessions.splice(0)) session.dispose();
    app.store.closing();
    await app.repo.close();
  });
  function open() {
    app.store.ui({ firmChecklist: { step: 'import' } });
    const session = new ChecklistImportSession(app.store, {});
    sessions.push(session);
    void session.start();
    return session;
  }

  it('stops reading when reading the file rejects, and reads the next file', async () => {
    const session = open();
    const text = rejecting(app.store.services.sheets, 'text');
    await session.load(new File(['x'], 'Requests.docx'));
    expect(session.view.work.busy).toBe('');
    expect(session.view.work.error).toContain('text rejected');
    text.restore();
    app.store.services.sheets.text = async () => ok('Tax returns\nTitle report');
    await session.load(new File(['x'], 'Requests.docx'));
    expect(session.view.work.error).toBe('');
    expect(session.view.source.lines).toEqual(['Tax returns', 'Title report']);
  });

  it('stops asking when the model’s reading rejects, and reads again on Retry', async () => {
    const session = open();
    const read = rejecting(app.store.services.ai, 'readList');
    session.setPaste('Tax returns\nTitle report');
    await session.pasted();
    expect(session.view.work.busy).toBe('');
    expect(session.view.source.readFailed).toBe('failed');
    read.restore();
    app.store.services.ai.readList = async ({ lines }) => {
      return ok({ lines: lines.map((_, at) => ({ n: at + 1, k: 'item' })) });
    };
    await session.readNow();
    expect(session.view.work.busy).toBe('');
    expect(session.view.source.readFailed).toBe('');
  });

  it('stops reading when a worksheet read rejects', async () => {
    app.store.services.sheets = checklistSpreadsheet;
    app.store.services.ai.readList = async () => fail({ kind: 'failed', message: 'Unavailable' });
    await keepChecklistTable(app.store, new File(['Item,Section\nLegal opinion,Financing'], 'Lender list.ods'));
    const session = open();
    await vi.waitFor(() => expect(session.view.source.readFailed).toBe('failed'));
    const read = rejecting(app.store.services.sheets, 'read');
    await session.chooseColumns();
    expect(session.view.work.busy).toBe('');
    expect(session.view.work.error).toContain('read rejected');
    expect(read.calls.count).toBe(1);
  });
});

describe('a checklist or review read that rejects', () => {
  it('is a failed result with its own text when the checklist rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    rejecting(made.store.services.ai, 'checklist');
    const read = await ChecklistStanding.run(made.store, { dealId });
    expect(read.ok === false && read.error.message).toBe('checklist rejected');
  });

  it('gives Add unresolved its failed outcome when the checklist rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    rejecting(made.store.services.ai, 'checklist');
    const outcome = await submitUnresolved(made.store, dealId, { points: [], links: [] });
    expect(outcome).toEqual({ kind: 'failed', error: { kind: 'failed', message: 'checklist rejected' } });
  });

  it.each(['progress', 'checked'] as const)('leaves the deal as it was when %s rejects', async (name) => {
    const made = make();
    const dealId = await largeDeal(made);
    await settle();
    const slice = () => (name === 'progress' ? made.store.get().progress : made.store.get().checks);
    const before = slice();
    rejecting(made.store.services.ai, name);
    await (name === 'progress' ? made.store.refreshProgress(dealId) : made.store.refreshChecked(dealId));
    await settle();
    expect(slice()).toBe(before);
    expect(unhandled).toEqual([]);
  });
});

describe('a record history read that rejects', () => {
  it('resolves, keeps the audit as it was, and raises no unhandled rejection', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    rejecting(made.store.services.repo, 'audit');
    await made.store.loadAudit(dealId);
    await settle();
    expect(made.store.get().audit[dealId]).toBeUndefined();
    expect(unhandled).toEqual([]);
  });
});

describe('releasing a kept Q&A import', () => {
  beforeEach(async () => {
    initializeKeptImports(new MemoryKeptImports());
    await keptImportsReady;
  });

  /** A kept import with a submission, as one left after a send that did not finish. */
  async function keptWithSubmission(made: ReturnType<typeof make>, dealId: string) {
    const file = { name: 'log.csv', arrayBuffer: async () => new TextEncoder().encode('Question\nA?\n').buffer };
    const table = await readImportFile(made.store, file as never);
    if (!table.ok) throw new Error(table.error.message);
    const key = importKey.qa(dealId);
    const choices = { mapping: table.value.mapping, path: null, mode: 'merge', answered: false, makeLog: false,
      touched: false };
    const submission = { key: 'qa-import:one', table: table.value, choices, rows: [] };
    keepImport(key, { table: table.value, choices, submission });
    return key;
  }

  it('is a failed result with its own text when the repository rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const key = await keptWithSubmission(made, dealId);
    rejecting(made.store.services.repo, 'list');
    const cleared = await clearQaImport(made.store, key);
    expect(cleared.ok === false && cleared.error.message).toBe('list rejected');
  });

  it('clears the file and raises no unhandled rejection when the later retire of its correlation rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const key = await keptWithSubmission(made, dealId);
    const repo = made.store.services.repo;
    const list = repo.list.bind(repo);
    let opReads = 0;
    repo.list = async (...args) => {
      if (args[0] === 'op' && ++opReads > 1) throw new Error('retire rejected');
      return list(...args);
    };
    const cleared = await clearQaImport(made.store, key);
    await settle();
    expect(cleared.ok).toBe(true);
    expect(opReads).toBe(2);
    expect(unhandled).toEqual([]);
  });

  it('is a failed result with its own text when completing the import rejects', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const file = new File(['Question\nIs the lease assigned?\n'], 'Lender Q&A.csv');
    const loaded = await loadQaImport(made.store, dealId, file);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const { table, path } = loaded.value;
    const choices = {
      mapping: table.mapping, path, mode: 'merge' as const, answered: false, makeLog: false, touched: false,
    };
    const release = made.store.releaseImportResult.bind(made.store);
    vi.spyOn(made.store, 'releaseImportResult').mockImplementation((...args) => {
      vi.spyOn(made.store.services.repo, 'list').mockRejectedValueOnce(new Error('release rejected'));
      return release(...args);
    });
    const rows = prepareImport(table.rows, table.mapping).rows;
    const submitted = await submitQaImport(made.store, dealId, { table, choices }, rows);
    expect(submitted.ok === false && submitted.error.message).toBe('release rejected');
  });
});
