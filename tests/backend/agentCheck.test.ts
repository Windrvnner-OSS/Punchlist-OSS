// @vitest-environment node
/**
 * One batch of checklist items run through the check agent (agentCheck.ts): each item comes out as ok, a finding or a
 * gap with its places, or as a weak look that must never be taken for a gap.
 */
import { describe, expect, it } from 'vitest';
import { checkBatch, findDocuments } from '../../src/backend/agentCheck';
import { asRecord, asRecords } from '../../src/backend/documentData';
import type { Checked, CheckQuestion } from '../../src/backend/agentCheckLoop';
import type { Source } from '../../src/domain/model';

const ids = ['a', 'b', 'c', 'd'].map((x) => `i_${x.repeat(24)}`);
const items = ids.map((id, i) => ({ id, text: `Item ${i + 1}` }));
const place = (doc: string): Source => ({ dealId: 'd1', docId: doc, doc: `${doc}.pdf`, loc: 'p. 1', quote: 'words' });
const trail = [{ q: 'credit', n: 3 }, { q: 'permit', n: 0 }];

/** an agent that ends as `done` says, and the question it was asked */
function agentOf(done: Partial<Checked>) {
  const asked: CheckQuestion[] = [];
  const checked: Checked = {
    outcome: 'answered', items: [], trail, closed: [], unread: [], research: { steps: [], ms: 0 },
    docs: ['doc_1', 'doc_2'], ...done,
  };
  const agent = { check: async (q: CheckQuestion) => (asked.push(q), checked) };
  return { run: { agent, model: 'fast', dealId: 'd1' }, asked };
}
const given = (id: string, result: 'ok' | 'finding' | 'gap', where: Source[] = [], need = '') =>
  ({ id, result, where, need });

describe('one batch of checklist items', () => {
  it('asks about the deal’s items by id, in the model it is given', async () => {
    const { run, asked } = agentOf({});
    await checkBatch(run, items);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ deals: ['d1'], model: 'fast', items: ids, withDeal: false });
    expect(asked[0].message).toContain(asRecords(items));
    // an item's id is the code on its marker lines and is written nowhere else
    for (const { id } of items) expect(asked[0].message.split(id)).toHaveLength(3);
  });

  it('gives each item its own result, with its opened places and the documents the run was given', async () => {
    const { run } = agentOf({
      items: [given(ids[0], 'ok', [place('doc_1')]), given(ids[1], 'finding', [place('doc_2')]),
        given(ids[2], 'gap', [], 'the lease'), given(ids[3], 'ok', [place('doc_1')])],
    });
    const out = await checkBatch(run, items);
    expect(out.get(ids[0])).toEqual({ kind: 'ok', where: [place('doc_1')], trail });
    expect(out.get(ids[1])).toMatchObject({ kind: 'finding', where: [place('doc_2')] });
    expect(out.get(ids[2])).toEqual({ kind: 'gap', need: 'the lease', trail, read: ['doc_1', 'doc_2'] });
    expect(out.get(ids[3])).toMatchObject({ kind: 'ok' });
  });

  it('makes a gap of an item the answer left out, with the batch’s searches as its trail', async () => {
    const { run } = agentOf({ items: [given(ids[0], 'ok', [place('doc_1')])] });
    const out = await checkBatch(run, items);
    expect(out.get(ids[1])).toMatchObject({ kind: 'gap', trail, read: ['doc_1', 'doc_2'] });
    expect(out.size).toBe(4);
  });

  it('makes gaps, never drops an item, when the run hit its step cap', async () => {
    const { run } = agentOf({ outcome: 'capped' });
    const out = await checkBatch(run, items);
    expect([...out.values()].map((r) => r.kind)).toEqual(['gap', 'gap', 'gap', 'gap']);
    for (const r of out.values()) expect(r.kind === 'gap' && r.trail.length).toBeGreaterThan(0);
  });

  it('calls a failed run weak for every item, not a gap', async () => {
    const { run } = agentOf({ outcome: 'failed' });
    const out = await checkBatch(run, items);
    expect([...out.values()].map((r) => r.kind)).toEqual(['weak', 'weak', 'weak', 'weak']);
  });

  it('keeps why a run failed on each of its 43 weak items and on the error findDocuments throws', async () => {
    const many = Array.from({ length: 43 }, (_, k) => ({ id: `i_${String(k).padStart(24, '0')}`, text: `Item ${k}` }));
    const cause = 'claude (claude-haiku-5-5): HTTP 400: prompt is too long';
    const { run } = agentOf({ outcome: 'failed', docs: [], cause });
    const out = await checkBatch(run, many);
    expect(out.size).toBe(43);
    const why = `The documents could not be searched. (${cause})`;
    for (const r of out.values()) expect(r).toEqual({ kind: 'weak', why });
    await expect(findDocuments(run, { id: 'read', text: 'x' })).rejects.toThrow(cause);
  });

  it('hands on why a run carried on after an error, when it still gave answers', async () => {
    const kept: string[] = [];
    const { run } = agentOf({ items: [given(ids[0], 'ok', [place('doc_1')])], cause: 'claude (m): HTTP 500' });
    await checkBatch({ ...run, kept: (cause) => kept.push(cause) }, items);
    expect(kept).toEqual(['claude (m): HTTP 500']);
  });

  it('hands on why a search that failed after reading some documents still gives them', async () => {
    const kept: string[] = [];
    const { run } = agentOf({ outcome: 'failed', docs: ['doc_1'], cause: 'claude (m): HTTP 500' });
    expect(await findDocuments({ ...run, kept: (cause) => kept.push(cause) }, { id: 'read', text: 'x' }))
      .toEqual(['doc_1']);
    expect(kept).toEqual(['claude (m): HTTP 500']);
  });

  it('calls an ok or a finding with no place that stands weak', async () => {
    const { run } = agentOf({ items: [given(ids[0], 'ok'), given(ids[1], 'finding'), given(ids[2], 'gap')] });
    const out = await checkBatch(run, items);
    expect(out.get(ids[0])?.kind).toBe('weak');
    expect(out.get(ids[1])?.kind).toBe('weak');
    expect(out.get(ids[2])?.kind).toBe('gap');
  });

  it('names the closed folders the searches matched on a gap, and only there', async () => {
    const { run } = agentOf({ items: [given(ids[0], 'ok', [place('doc_1')])], closed: ['Permits'] });
    const out = await checkBatch(run, items);
    expect(out.get(ids[1])).toMatchObject({ kind: 'gap', closed: ['Permits'] });
    expect(out.get(ids[0])).not.toHaveProperty('closed');
  });

  it('names the documents that could not be read on a gap, so the item is held and not called a gap', async () => {
    const { run } = agentOf({ items: [given(ids[0], 'ok', [place('doc_1')])], unread: ['doc_9'] });
    const out = await checkBatch(run, items);
    expect(out.get(ids[1])).toMatchObject({ kind: 'gap', unread: ['doc_9'] });
    expect(out.get(ids[0])).not.toHaveProperty('unread');
  });

  it('lets an unreachable service through', async () => {
    const outage = Object.assign(new Error('Connection dropped while checking the batch'), { code: 'unreachable' });
    const agent = { check: async () => { throw outage; } };
    const pending = checkBatch({ agent, model: 'fast', dealId: 'd1' }, items);
    await expect(pending).rejects.toBe(outage);
    await expect(pending).rejects.toMatchObject({ code: 'unreachable' });
  });
});

describe('finding the documents a request is answered from', () => {
  const request = { id: 'read', text: 'The lock-up ratio' };

  it('gives the documents the agent read', async () => {
    const { run, asked } = agentOf({ docs: ['doc_1', 'doc_2'] });
    expect(await findDocuments(run, request)).toEqual(['doc_1', 'doc_2']);
    expect(asked[0].message).toContain(asRecord(request.id, request.text));
  });

  const keepsUnreadTitle = 'keeps a document the agent chose but could not open, '
    + 'so the read that follows fails on it, not on nothing';
  it(keepsUnreadTitle, async () => {
    const { run } = agentOf({ docs: [], unread: ['doc_9'] });
    expect(await findDocuments(run, request)).toEqual(['doc_9']);
    const some = agentOf({ docs: ['doc_1'], unread: ['doc_9'] });
    expect(await findDocuments(some.run, request)).toEqual(['doc_1', 'doc_9']);
  });
});

describe('the deal’s scope rule', () => {
  it('is in the message the check agent is asked, which is all of the question its turns show', async () => {
    const { run, asked } = agentOf({});
    await checkBatch({ ...run, scope: 'The target is Northwind Freight Ltd.' }, items);
    expect(asked[0].message).toContain('The target is Northwind Freight Ltd.');
  });
  it('is absent from the message without one', async () => {
    const { run, asked } = agentOf({});
    await checkBatch(run, items);
    expect(asked[0].message).not.toContain('target');
  });
});
