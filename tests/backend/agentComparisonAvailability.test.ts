// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { carriedThread, localConversations } from '../../src/app/threads';
import type { DocRecord } from '../../src/backend/documents';
import type { ConverseInput, StandInService } from '../../src/backend/service';
import { fromStoreName } from '../../src/backend/storeKeeper';
import { answer, ask, attachments, clock, doc, NO_HELP, retry, sentNames, setupIn } from './agentDocumentFixture';

describe('a blackline needs its clean draft in the same model context (#1430)', () => {
  const clean = doc(8, 'Credit Agreement.pdf');
  const blackline = doc(9, 'Credit Agreement (blackline).pdf');
  const room = [clean, blackline];
  const read = (document: DocRecord) => ({ tool: 'read', docs: [document.name] });
  const facts = { text: 'The ratio changed. [1]', sources: [{ doc: blackline.docId, page: 2 }] };

  async function reopenCleanDraft(s: ReturnType<typeof setupIn>) {
    const first = await s.ai.answer({ ...ask('Summarize.'), attachments: attachments([clean]) });
    if (!first.ok || !first.value.thread) throw Error('The clean draft was not kept in its model conversation.');
    expect(sentNames(s.turns[0])).toEqual([clean.name]);
    const local = new MemoryLocal();
    await localConversations(local).save('d1', [{ id: 'one', role: 'ai', text: 'ok', state: 'done',
      at: clock(), thread: first.value.thread,
    }]);
    const saved = await localConversations(local).load();
    if (!saved.ok) throw Error('The conversation could not be loaded.');
    const thread = carriedThread(saved.value.d1);
    expect(thread).toMatchObject({ whole: [{ dealId: 'd1', docId: clean.docId }] });
    if (!thread) throw Error('The model thread was lost.');
    return thread;
  }

  function expectRetryContext(change: string, requests: ConverseInput[], id: string) {
    const [initial, accepted] = requests.slice(1);
    if (change === 'gone') {
      expect(initial.conversation).toBe(id);
      expect(initial.files).toHaveLength(1);
      expect(accepted.conversation).toBeUndefined();
      expect(accepted.files).toBeUndefined();
    }
    if (change === 'hybrid') {
      expect(initial.results).toHaveLength(1);
      expect(accepted.conversation).toBe(id);
      expect(accepted.results).toBeUndefined();
      expect(accepted.files).toEqual(initial.files);
    }
  }

  function changeContext(context: string, svc: StandInService, thread: Awaited<ReturnType<typeof reopenCleanDraft>>) {
    if (context === 'gone') svc.conversations.delete(thread.id);
    if (context === 'compacted') thread.tokens = 1_000_000;
    if (context === 'hybrid') svc.noToolResults = true;
  }

  it('names both unopenable files in automatic search and first-turn attachments', async () => {
    const s = setupIn(room, [], Infinity, NO_HELP, {}, [clean.docId]);
    const result = await s.ai.answer({
      ...ask('Summarize the credit agreement.'), attachments: attachments([blackline]),
    });
    expect(s.reads).toEqual([]);
    expect(sentNames(s.turns[0])).toEqual([]);
    const prompt = s.turns[0].prompt;
    expect(prompt.split(`vdr/${clean.name}`)).toHaveLength(3);
    expect(prompt.split(`vdr/${blackline.name}`)).toHaveLength(3);
    expect(result).toMatchObject({ ok: true, value: { sources: [], research: { read: { docs: 0, of: 2 } } } });
  });

  it('retries the exact omitted search result when two deals share a path', async () => {
    const other = doc(10, clean.name);
    const handle = `d2/${other.docId}`;
    const unavailable = [clean.docId, other.docId];
    const s = setupIn(room, [{
      toJSON() { unavailable.length = 0; return { tool: 'read', docs: [retry(other, 'd2')] }; },
    }, { text: 'The facility is secured. [1]', sources: [{ doc: handle, page: 2 }] }],
    Infinity, NO_HELP, { d2: [other] }, unavailable, 'native');
    const result = await s.ai.answer({ message: 'Credit Agreement', history: [], model: 'standard',
      dealIds: ['d1', 'd2'],
    });
    expect(s.turns[0].prompt).toContain(`${retry(clean)} (vdr/${clean.name})`);
    expect(s.turns[0].prompt).toContain(`${retry(other, 'd2')} (vdr/${other.name})`);
    expect(s.turns[1].files.map(({ name }) => fromStoreName(name)?.docId)).toEqual([other.docId]);
    expect(result).toMatchObject({ ok: true, value: { sources: [{ dealId: 'd2', docId: other.docId }] } });
  });

  it('allows retry references in prose but rejects them as a citation or as an ambiguous path', async () => {
    const other = doc(10, clean.name);
    const handle = retry(other, 'd2');
    const path = `vdr/${other.name}`;
    const text = `${path} (${handle}) from the second deal was unavailable.`;
    const s = setupIn([clean], [
      { text: 'The second deal is secured. [1]', sources: [{ doc: handle, page: 2 }] },
      { text: 'The second deal is secured. [1]', sources: [{ doc: path, page: 2 }] },
      { text, sources: [] },
    ], Infinity, NO_HELP, { d2: [other] }, [other.docId]);
    const result = await s.ai.answer({
      message: 'Credit Agreement', history: [], model: 'standard', dealIds: ['d1', 'd2'],
    });
    expect(s.turns[0].prompt).toContain(`${handle} (${path})`);
    expect(s.turns[0].prompt).toContain(`d1/${clean.docId}: ${path}`);
    expect(result).toMatchObject({ ok: true, value: { text, sources: [] } });
  });

  it.each([false, true])('requires an opened id for an ambiguous helper citation (exact: %s)', async (exact) => {
    const other = doc(10, clean.name);
    const text = 'The facility has first-priority security.';
    const cite = exact ? `d1/${clean.docId}` : `vdr/${clean.name}`;
    const helper = { text: `${text} [1]`, sources: [{ doc: cite, page: 2 }] };
    const s = setupIn([clean], [], Infinity, helper, { d2: [other] }, [other.docId]);
    const result = await s.ai.answer({
      message: 'Credit Agreement', history: [], model: 'standard', dealIds: ['d1', 'd2'],
    });
    expect(result.ok).toBe(true);
    expect(s.turns[0].prompt.includes(text)).toBe(exact);
    expect(s.turns[0].prompt).toContain(`${retry(other, 'd2')} (vdr/${other.name})`);
  });

  it.each(['search', 'folder'])('rejects a %s citation that also names a skipped comparison', async (tool) => {
    const other = doc(10, blackline.name);
    const text = 'The second deal has first-priority security.';
    const help = { text: `${text} [1]`, sources: [{ doc: `vdr/${blackline.name}`, page: 2 }] };
    const tools = tool === 'folder' ? [{ tool: 'folder', folder: 'vdr' }] : [];
    const s = setupIn(room, tools, Infinity, help, { d2: [other] });
    const result = await s.ai.answer({
      message: tool === 'search' ? 'Credit Agreement' : 'Summarize.', history: [],
      model: 'standard', dealIds: ['d1', 'd2'],
    });
    expect(result.ok).toBe(true);
    expect(s.reads[0].files.map(({ name }) => fromStoreName(name)?.docId)).not.toContain(other.docId);
    expect(s.turns.at(-1)?.prompt).not.toContain(text);
  });

  it('rejects a search citation that also names a file on a later page', async () => {
    const other = doc(10, clean.name);
    const text = 'The other facility is subordinated.';
    const help = { text: `${text} [1]`, sources: [{ doc: `vdr/${clean.name}`, page: 2 }] };
    const s = setupIn([clean], [], Infinity, help, { d2: [other] }, [], undefined, 1);
    const result = await s.ai.answer({
      message: 'Credit Agreement', history: [], model: 'standard', dealIds: ['d1', 'd2'],
    });
    expect(result.ok).toBe(true);
    expect(s.reads[0].files).toHaveLength(1);
    expect(s.turns[0].prompt).not.toContain(text);
  });

  it('names omitted folder evidence and reads the pair when files become available again', async () => {
    const other = doc(7, 'Board Minutes.pdf');
    const unavailable = [clean.docId];
    const folder = { tool: 'folder', folder: 'vdr', lookFor: 'facility terms' };
    const s = setupIn([...room, other], [folder, {
      toJSON() { unavailable.pop(); return folder; },
    }, facts], Infinity, NO_HELP, {}, unavailable);
    const result = await s.ai.answer(ask('Summarize.'));
    expect(s.reads.map(sentNames)).toEqual([[other.name], [blackline.name, clean.name].sort()]);
    expect(s.turns[1].prompt).toContain(`vdr/${clean.name}`);
    expect(s.turns[1].prompt).toContain(`vdr/${blackline.name}`);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: blackline.docId, reading: true }], research: { read: { docs: 3, of: 3 } },
    } });
  });

  it('a clean draft searched by a helper cannot authorize the main chat to read the blackline', async () => {
    const unavailable: string[] = [];
    const s = setupIn(room, [{
      toJSON() { unavailable.push(clean.docId); return read(blackline); },
    }], Infinity, NO_HELP, {}, unavailable, 'native');
    const result = await s.ai.answer(ask('Summarize the credit agreement.'));
    expect(s.reads.map(sentNames)).toEqual([[blackline.name, clean.name].sort()]);
    expect(sentNames(s.turns[1])).toEqual([]);
    expect(s.turns[1].prompt).toContain(`vdr/${blackline.name}`);
    expect(result).toMatchObject({ ok: true });
  });

  it('does not credit a clean draft when the model rejects the turn that tried to send it', async () => {
    const unavailable: string[] = [];
    const s = setupIn(room, [read(clean), {
      toJSON() {
        unavailable.push(clean.docId);
        throw Object.assign(new Error('The conversation is gone'), { code: 'gone' });
      },
    }, read(blackline)], Infinity, NO_HELP, {}, unavailable, 'native');
    const result = await s.ai.answer(ask('Summarize.'));
    expect(s.turns.map(sentNames)).toEqual([[], [clean.name], [], []]);
    expect(s.requests.map(({ conversation }) => Boolean(conversation))).toEqual([false, true, false, true]);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [], thread: { opened: [] }, research: { read: { docs: 0, of: 2 } },
    } });
  });

  it('does not borrow a similarly named clean draft from another deal', async () => {
    const unavailable: string[] = [];
    const other = room.map((rec) => ({ ...rec, folder: 'legal' }));
    const s = setupIn([clean], [{ tool: 'read', docs: [`vdr/${clean.name}`] }, {
      toJSON() {
        unavailable.push(clean.docId);
        return { tool: 'read', docs: [`legal/${blackline.name}`] };
      },
    }], Infinity, NO_HELP, { d2: other }, unavailable, 'native');
    const result = await s.ai.answer({ dealIds: ['d1', 'd2'], message: 'Summarize.', model: 'standard', history: [] });
    expect(s.turns.map(sentNames)).toEqual([[], [clean.name], []]);
    expect(s.turns[2].prompt).toContain(`${retry(blackline, 'd2')} (legal/${blackline.name})`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 1, of: 3 } } } });
  });

  it.each(['kept', 'hybrid', 'gone', 'compacted', 'changed'] as const)(
    'qualifies a previously attached clean draft only in its kept model context (%s)', async (context) => {
      const unavailable: string[] = [];
      const allowed = context === 'kept' || context === 'hybrid';
      const s = setupIn(room, [answer, allowed ? facts : answer], Infinity, NO_HELP, {}, unavailable, 'native');
      const thread = await reopenCleanDraft(s);
      unavailable.push(clean.docId);
      changeContext(context, s.svc, thread);
      const result = await s.ai.answer({ ...ask('What changed?'), thread, attachments: attachments([blackline]),
        ...(context === 'changed' ? { model: 'thorough' } : {}),
      });
      expectRetryContext(context, s.requests, thread.id);
      expect(sentNames(s.turns[1])).toEqual(allowed ? [blackline.name] : []);
      expect(result).toMatchObject({ ok: true, value: { sources: allowed
        ? [{ docId: blackline.docId, reading: true }] : [], research: { read: { docs: allowed ? 1 : 0, of: 2 } },
      } });
      if (!allowed) expect(s.turns[1].prompt).toContain(`vdr/${blackline.name}`);
    },
  );

  it.each([false, true])('skips a comparison with no identified draft (folder requested: %s)', async (folder) => {
    const tools = folder ? [{ tool: 'folder', folder: 'vdr' }, facts] : [facts];
    const s = setupIn([blackline], tools);
    const result = await s.ai.answer({ ...ask('Credit Agreement'), attachments: attachments([blackline]) });
    expect(s.reads).toHaveLength(0);
    expect(s.svc.uploads).toBe(0);
    expect(sentNames(s.turns[0])).toEqual([]);
    expect(result).toMatchObject({ ok: true, value: { sources: [], research: { read: { docs: 0, of: 1 } } } });
  });

  it('skips a comparison whose companion is another comparison with no identified clean draft', async () => {
    const priorDraft = doc(13, 'Credit Agreement v2.pdf');
    const ambiguous = doc(14, 'Credit Agreement v3 vs Credit Agreement v2.pdf');
    const outer = doc(15, 'Credit Agreement v3 vs Credit Agreement v2 (blackline).pdf');
    const s = setupIn([priorDraft, ambiguous, outer], []);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attachments([outer]) });
    expect(sentNames(s.turns[0])).toEqual([]);
    expect(s.svc.uploads).toBe(0);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 0, of: 3 } } } });
  });

  it('a stateless call cannot use a previous turn’s clean draft', async () => {
    const unavailable: string[] = [];
    const s = setupIn(room, [read(clean), {
      toJSON() { unavailable.push(clean.docId); return read(blackline); },
    }], Infinity, NO_HELP, {}, unavailable);
    const result = await s.ai.answer(ask('Summarize.'));
    expect(s.turns.map(sentNames)).toEqual([[], [clean.name], []]);
    expect(s.turns[2].prompt).toContain(`vdr/${blackline.name}`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 1, of: 2 } } } });
  });

  it.each([true, false])('rechecks the active read after compaction (clean available: %s)', async (recovered) => {
    const missing: string[] = [];
    const s = setupIn(room, [read(clean), {
      toJSON() { missing.push(clean.docId); return read(blackline); },
    }, {
      toJSON() {
        s.svc.tokensPerChar = 10_000;
        if (recovered) missing.pop();
        return { tool: 'search', what: 'findings', query: 'facility' };
      },
    }], Infinity, NO_HELP, {}, missing, 'native');
    const result = await s.ai.answer(ask('Summarize.'));
    expect(s.turns.slice(0, 3).map(sentNames)).toEqual([[], [clean.name], [blackline.name]]);
    expect(s.requests[3].conversation).toBeUndefined();
    expect(sentNames(s.turns[3])).toEqual(recovered ? [blackline.name, clean.name].sort() : []);
    if (!recovered) expect(s.turns[3].prompt).toContain(`- ${retry(blackline)} (vdr/${blackline.name})`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 2, of: 2 } } } });
  });

  it('checks every attachment after a comparison loses its own companion', async () => {
    const middle = doc(11, 'Credit Agreement Comparison.pdf');
    const outer = doc(12, 'Credit Agreement Comparison (blackline).pdf');
    const records = [clean, middle, outer];
    const blocked = setupIn(records, [], Infinity, NO_HELP, {}, [clean.docId]);
    const noFiles = await blocked.ai.answer({ ...ask('Summarize.'), attachments: attachments([outer]) });
    expect(sentNames(blocked.turns[0])).toEqual([]);
    expect(blocked.turns[0].prompt).toContain(`- ${retry(clean)} (vdr/${clean.name})`);
    expect(blocked.turns[0].prompt).toContain(`- ${retry(middle)} (vdr/${middle.name})`);
    expect(blocked.turns[0].prompt).toContain(`- ${retry(outer)} (vdr/${outer.name})`);
    expect(noFiles).toMatchObject({ ok: true, value: { research: { read: { docs: 0, of: 3 } } } });

    const all = setupIn(records, []);
    const readAll = await all.ai.answer({ ...ask('Summarize.'), attachments: attachments([outer]) });
    expect(sentNames(all.turns[0])).toEqual(records.map(({ name }) => name).sort());
    expect(readAll).toMatchObject({ ok: true, value: { research: { read: { docs: 3, of: 3 } } } });
  });

  it('keeps the full comparison chain together when a folder read reaches a batch boundary', async () => {
    const middle = doc(11, 'Credit Agreement Comparison.pdf');
    const outer = doc(12, 'Credit Agreement Comparison (blackline).pdf');
    const ordinary = [
      'Finance Review', 'Legal Diligence', 'Security Package',
      'Closing Mechanics', 'Regulatory Conditions', 'Disclosure Schedules',
    ].map((name, index) => doc(20 + index, `Blackline ${name}.xlsx`));
    const s = setupIn([clean, middle, outer, ...ordinary], [{
      tool: 'folder', folder: 'vdr', lookFor: 'blackline',
    }]);
    const result = await s.ai.answer(ask('Summarize.'));
    const sent = s.reads.map(sentNames).find((files) => files.includes(outer.name));
    expect(sent).toEqual(expect.arrayContaining([clean.name, middle.name, outer.name]));
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 9, of: 9 } } } });
  });

  it('continues an oversized comparison chain after its prerequisites reach the same model context', async () => {
    const middle = doc(11, 'Credit Agreement Comparison.pdf');
    const outer = doc(12, 'Credit Agreement Comparison (blackline).pdf');
    const s = setupIn([clean, middle, outer], [{ tool: 'read', docs: [retry(outer)] }],
      Infinity, NO_HELP, {}, [], 'native', 2);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attachments([outer]) });
    expect(s.turns.map(sentNames)).toEqual([[clean.name, middle.name].sort(), [outer.name]]);
    expect(s.turns[0].prompt).toContain(`- ${retry(outer)} (vdr/${outer.name})`);
    expect(s.turns[1].prompt).not.toContain('These files could not be attached.');
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 3, of: 3 } } } });
  });
});
