import { hostPreferences } from '../../src/backend/hostPreferences';
import { memFolder } from '../adapters/memFolder';
import { Store } from '../../src/app/store';
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { DiscardKeptText, KeepText, ReadKeptText } from '../../src/app/actions/keptText';
import { largeDeal, make } from './dealKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const keep = (made: ReturnType<typeof make>, input: object) => KeepText.run(made.store, input as never);
const read = (made: ReturnType<typeof make>, input: object = {}) =>
  ReadKeptText.run(made.store, input as never);

describe('unsent text', () => {
  it('keeps text for a target and reads it back in full', async () => {
    const made = make();
    expect(await keep(made, { target: 'question:q1:response', text: 'Half an answer\nwith two lines' }))
      .toMatchObject({ ok: true, value: { target: 'question:q1:response', replaced: null } });
    const listed = await read(made);
    expect(listed).toMatchObject({
      ok: true,
      value: { texts: [{ target: 'question:q1:response', text: 'Half an answer\nwith two lines' }] },
    });
  });

  it('returns the earlier text when a target is kept again, so nothing is lost', async () => {
    const made = make();
    await keep(made, { target: 'deal:new', text: 'first' });
    expect(await keep(made, { target: 'deal:new', text: 'second' }))
      .toMatchObject({ ok: true, value: { replaced: 'first' } });
    expect(await read(made, { target: 'deal:new' }))
      .toMatchObject({ ok: true, value: { texts: [{ text: 'second' }] } });
  });

  it('refuses empty text and a target nobody kept', async () => {
    const made = make();
    expect(await keep(made, { target: 'deal:new', text: '' })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    expect(await read(made, { target: 'none' })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  });

  it('says whether the record changed since the text was started, and keeps the text either way', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    await made.store.loadDeal(dealId);
    const question = Object.values(made.store.get().questions).find((row) => row.dealId === dealId)!;
    const target = `question:${question.id}:response`;
    await keep(made, { target, text: 'draft', record: question.id, base: question.rev });
    expect(await read(made, { target })).toMatchObject({
      ok: true, value: { texts: [{ record: question.id, base: question.rev, rev: question.rev, changedSince: false }] },
    });
    await keep(made, { target, text: 'draft', record: question.id, base: question.rev + 1 });
    expect(await read(made, { target })).toMatchObject({ ok: true, value: { texts: [{ changedSince: true }] } });
    await keep(made, { target, text: 'draft', record: 'q_not_loaded', base: 3 });
    expect(await read(made, { target })).toMatchObject({
      ok: true, value: { texts: [{ rev: null, changedSince: null, text: 'draft' }] },
    });
  });

  it('discards one target and returns what it held; the others stay', async () => {
    const made = make();
    await keep(made, { target: 'a', text: 'one' });
    await keep(made, { target: 'b', text: 'two' });
    expect(await DiscardKeptText.run(made.store, { target: 'a' }))
      .toMatchObject({ ok: true, value: { target: 'a', text: 'one' } });
    expect(await read(made)).toMatchObject({ ok: true, value: { texts: [{ target: 'b' }] } });
    expect(await DiscardKeptText.run(made.store, { target: 'a' }))
      .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  });

  it('holds 2,000 targets, each saved and listed in order', async () => {
    const made = make();
    const local = made.store.services.local;
    const reads = vi.spyOn(local, 'read');
    const writes = vi.spyOn(local, 'write');
    for (let n = 0; n < 2000; n++) {
      const kept = await keep(made, { target: `question:q${String(n).padStart(4, '0')}:response`, text: `Draft ${n}` });
      expectOk(kept);
    }
    const listed = await read(made);
    if (!listed.ok) throw new Error('read failed');
    expect(listed.value.texts).toHaveLength(2000);
    expect(listed.value.texts[1999].text).toBe('Draft 1999');
    // One read and one write per save, plus one read to list the drafts (the same work as main).
    expect(reads.mock.calls.filter(([key]) => key === 'kept-text')).toHaveLength(2001);
    expect(writes.mock.calls.filter(([key]) => key === 'kept-text')).toHaveLength(2000);
  });

  it('never drops an entry it does not recognise, and returns the text of one it replaces', async () => {
    const made = make();
    made.store.services.local.write('kept-text', { odd: { text: 'older wording' }, other: { note: 1 } });
    expect(await keep(made, { target: 'odd', text: 'newer' }))
      .toMatchObject({ ok: true, value: { replaced: 'older wording' } });
    expect(made.store.services.local.read('kept-text')).toMatchObject({ other: { note: 1 }, odd: { text: 'newer' } });
    expect(await DiscardKeptText.run(made.store, { target: 'odd' }))
      .toMatchObject({ ok: true, value: { text: 'newer' } });
    expect(made.store.services.local.read('kept-text')).toMatchObject({ other: { note: 1 } });
  });

  it('treats a target or record named like an object property as an ordinary name', async () => {
    const made = make();
    expect(await read(made, { target: 'constructor' })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    await keep(made, { target: 'constructor', text: 'x', record: 'constructor', base: 1 });
    expect(await read(made, { target: 'constructor' }))
      .toMatchObject({ ok: true, value: { texts: [{ target: 'constructor', rev: null, changedSince: null }] } });
  });
});

it('Refused kept-text edit leaves original bytes', async () => {
  const made = make();
  const local = made.store.services.local;
  const map = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [
    `draft-${index}`, { text: `Original ${index}` },
  ]));
  const target = 'draft-500';
  map[target] = { text: 500 } as unknown as { text: string };
  for (const value of [map, Object.entries(map)]) {
    local.write('kept-text', value);
    const before = JSON.stringify(local.read('kept-text'));
    expect.soft(await keep(made, { target, text: 'Replacement' })).toMatchObject({ ok: false });
    expect.soft(JSON.stringify(local.read('kept-text'))).toBe(before);
    local.write('kept-text', value);
    expect.soft(await DiscardKeptText.run(made.store, { target })).toMatchObject({ ok: false });
    expect.soft(JSON.stringify(local.read('kept-text'))).toBe(before);
  }
});

it('retains an unreadable draft before saving a new one, without hiding healthy drafts', async () => {
  const made = make();
  const files = memFolder();
  const original = '{"kept-text":{"broken":{"text":500},"healthy":{"text":"Keep me"}}}';
  files.write('preferences.json', original);
  const warn = vi.fn();
  const local = hostPreferences(files, warn);
  const store = new Store({ ...made.store.services, local });
  expect(await KeepText.run(store, { target: 'broken', text: 'New text' }))
    .toMatchObject({ ok: true, value: { replaced: null } });
  const backup = files.list().find((name) => name.startsWith('preferences.json.damaged-'));
  expect(backup && files.read(backup)).toBe(original);
  expect(local.read('kept-text')).toMatchObject({ broken: { text: 'New text' }, healthy: { text: 'Keep me' } });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('The saved text for broken is unreadable'));
});

it('does not overwrite a peer file installed by a recovery observer', async () => {
  const made = make();
  const files = memFolder();
  const original = '{"kept-text":{"broken":{"text":500}},"other":"original"}';
  files.write('preferences.json', original);
  const local = hostPreferences(files, () => {
    const live = JSON.parse(files.read('preferences.json')!);
    files.write('preferences.json', JSON.stringify({ ...live, other: 'new edit' }));
  });
  const store = new Store({ ...made.store.services, local });
  expect(await KeepText.run(store, { target: 'broken', text: 'New text' })).toMatchObject({ ok: true });
  expect(JSON.parse(files.read('preferences.json')!)).toMatchObject({
    'kept-text': { broken: { text: 'New text' } }, other: 'new edit',
  });
  const backup = files.list().find((name) => name.startsWith('preferences.json.damaged-'));
  expect(backup && files.read(backup)).toBe(original);
});
