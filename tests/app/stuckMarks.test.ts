// @vitest-environment node
// A service that rejects (throws) leaves no in-progress mark set: each site ends in its existing failed state, and
// the same action works on the next call (#1632).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { SignInConnection, SharedFolderConnection } from '../../src/app/connection';
import { ask, convKey, loadPage, type Scope } from '../../src/app/conversations';
import { attachFiles, chipsSendable } from '../../src/app/attachments';
import { openNewDeal, readDealFolder } from '../../src/app/dealFolders';
import { submitDealForm } from '../../src/app/dealSetup';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';
import { locate, openLocate, useLocated } from '../../src/app/relink';
import { submitUnresolved } from '../../src/app/addUnresolved';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { fail, ok } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';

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
    await windowCatalog(made.store).dispatch({
      name: 'RetryConversation', input: { scope, messageId: reply.id },
    });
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

describe('a cited page', () => {
  it('ends failed, not loading, and is loaded again', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const ref = { doc: 'Credit agreement.pdf', docId: 'doc-credit', loc: 'p. 12' };
    const key = `${dealId}|${ref.docId}|${ref.loc}`;
    const docs = made.store.services.docs;
    const page = rejecting(docs, 'page');
    await loadPage(made.store, dealId, ref);
    expect(made.store.get().pages[key]).toMatchObject({ kind: 'failed' });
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

