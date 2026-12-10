import { expect, it, vi } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import { appendOwn, healOwn, wholeLines } from '../../src/backend/ownFile';
import { Store } from '../../src/app/store';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { runNoticeAction } from '../app/runNoticeAction';
import { Mem, Tearing, Versioned } from './reviewKit';

const name = 'talk-pc-0.jsonl';
const key = 'all:c1';
const at = '2026-10-10T00:00:00.000Z';
const open = (shared: Mem, local: Mem, installId = 'pc', clock = () => at) =>
  conversationLog({ shared, local, installId, user: () => 'account', clock });
const message = (id: string, text = 'Does the senior lender need to consent to the assignment?') =>
  ({ id, text, role: 'me' as const, state: 'done' as const, at });
const fault = (code: string) => Object.assign(new Error(`injected ${code}`), { code });

function tearBatch(local: Tearing, afterTear = () => {}) {
  const append = local.append.bind(local);
  local.append = (file, text) => {
    local.append = append;
    append(file, text.slice(0, text.indexOf('\n') + 1) + '{');
    afterTear();
    throw fault('ENOSPC');
  };
}

it('cuts a replaced local fragment before keeping a message during a shared refusal', async () => {
  const shared = new Versioned();
  const local = new Versioned();
  const log = open(shared, local);
  const first = message('first');
  const second = message('second');
  expect((await log.save(key, [first])).ok).toBe(true);
  local.write(name, local.read(name)! + '{"torn":');
  shared.append = () => { throw fault('EACCES'); };
  expect(await log.save(key, [second])).toMatchObject({ ok: false, keptLocally: true });
  expect(await open(shared, local).load()).toEqual({ ok: true, value: { [key]: [first, second] } });
});

it('does not restore old lines as a side effect of guarding a new append', () => {
  const shared = new Tearing();
  const local = new Mem();
  appendOwn(shared, local, 'f', 'one\n');
  shared.write('f', '');
  shared.tear = 2;
  healOwn(shared, local, 'f');
  appendOwn(shared, local, 'f', 'two\n');
  expect(shared.read('f')).toBe('on (incomplete append)\ntwo\n');
  healOwn(shared, local, 'f');
  expect(wholeLines(shared.read('f')!)).toContain('one');
});

it('restores an emptied local copy after a save without copying the new line twice', () => {
  const shared = new Versioned();
  const local = new Versioned();
  appendOwn(shared, local, 'f', 'one\n');
  healOwn(shared, local, 'f');
  local.write('f', '');
  appendOwn(shared, local, 'f', 'two\n');
  healOwn(shared, local, 'f');
  expect(wholeLines(local.read('f')!).sort()).toEqual(['one', 'two']);
});

it('backfills the local copy even while restoring missing shared lines is refused', () => {
  const shared = new Mem();
  const local = new Mem();
  shared.write('f', 'shared-only\n');
  local.write('f', 'local-only\n');
  shared.append = () => { throw fault('EBUSY'); };
  healOwn(shared, local, 'f');
  expect(local.read('f')).toBe('local-only\nshared-only\n');
});

it('does not cache a resize between the growth probes and the hint key', () => {
  const shared = new Versioned();
  const local = new Versioned();
  appendOwn(shared, local, 'f', 'one\n');
  healOwn(shared, local, 'f');
  const size = local.size.bind(local);
  let probed = false;
  const replace = () => shared.write('f', 'two\n');
  local.size = name => {
    if (local.read(name) === 'one\ntwo\n' && !probed) {
      probed = true;
      const modified = shared.modifiedAt.bind(shared);
      shared.modifiedAt = file => {
        shared.modifiedAt = modified;
        replace();
        return modified(file);
      };
    }
    return size(name);
  };
  appendOwn(shared, local, 'f', 'two\n');
  if (!probed) replace();
  healOwn(shared, local, 'f');
  expect(wholeLines(shared.read('f')!).sort()).toEqual(['one', 'two']);
});

it('repairs an equal-byte replacement during an append at the next compare', () => {
  const shared = new Versioned();
  const local = new Versioned();
  appendOwn(shared, local, 'f', 'one\n');
  healOwn(shared, local, 'f');
  const append = shared.append.bind(shared);
  shared.append = (file, text) => {
    shared.append = append;
    shared.write(file, 'BAD!');
    append(file, text);
  };
  appendOwn(shared, local, 'f', 'two\n');
  healOwn(shared, local, 'f');
  expect(wholeLines(shared.read('f')!)).toEqual(['BAD!two', 'one', 'two']);
});

it('refuses a glued shared-first write when the local copy also fails', () => {
  const shared = new Mem();
  const local = new Mem();
  const append = shared.append.bind(shared);
  shared.append = (file, text) => {
    shared.write(file, 'BAD!');
    append(file, text);
  };
  local.append = () => { throw fault('ENOSPC'); };
  expect(() => appendOwn(shared, local, 'f', 'one\n')).toThrow('the shared record in f is not whole');
});

it.each(['local', 'shared'] as const)('keeps a commit successful while %s size probes stay busy', async side => {
  const shared = new Versioned();
  const local = new Versioned();
  const folder = side === 'local' ? local : shared;
  const size = folder.size.bind(folder);
  const append = shared.append.bind(shared);
  shared.append = (file, text) => {
    append(file, text);
    folder.size = () => { throw fault('EBUSY'); };
  };
  const first = message('first');
  const log = open(shared, local);
  expect((await log.save(key, [first])).ok).toBe(true);
  expect(shared.read(name)).toBe(local.read(name));
  folder.size = size;
  expect(await log.load()).toEqual({ ok: true, value: { [key]: [first] } });
});

it('reports exactly the complete prefix of a torn batch that the next heal shares without retry', async () => {
  const shared = new Versioned();
  const local = new Tearing();
  const log = open(shared, local);
  tearBatch(local);
  local.refuseWrites = true;
  const first = message('first');
  const second = message('second');
  const result = await log.save(key, [first, second]);
  expect(result).toMatchObject({ ok: false, savedMessageIds: ['first'] });
  await log.load();
  expect(await open(shared, new Mem(), 'peer').load()).toEqual({ ok: true, value: { [key]: [first] } });
});

it('never reuses the numbers of a torn batch whose complete prefix could not be observed', async () => {
  const shared = new Versioned();
  const local = new Tearing();
  const log = open(shared, local);
  let busy = false;
  const read = local.read.bind(local);
  local.read = file => {
    if (busy) throw fault('EBUSY');
    return read(file);
  };
  tearBatch(local, () => { busy = true; });
  const failed = await log.save(key, [message('first'), message('second')]);
  expect(failed).toMatchObject({ ok: false, localOutcomeUnknown: true });
  shared.write(name, wholeLines(read(name)!).join('\n') + '\n');
  local.write(name, '');
  busy = false;
  const readShared = shared.read.bind(shared);
  shared.read = () => { throw fault('EBUSY'); };
  expect(await log.save(key, [message('third')])).toMatchObject({ ok: false, keptLocally: true });
  shared.read = readShared;
  await log.load();
  const sequences = wholeLines(shared.read(name)!).map(line => JSON.parse(line).seq);
  expect(sequences).toEqual([0, 2]);
});

it('keeps both messages across PCs when a restart cannot see its old sequence number', async () => {
  const shared = new Versioned();
  const local = new Versioned();
  const first = message('first');
  const second = message('second');
  expect((await open(shared, local).save(key, [first])).ok).toBe(true);
  local.files.delete(name);
  const read = shared.read.bind(shared);
  shared.read = () => { throw fault('EBUSY'); };
  const restarted = open(shared, local);
  expect(await restarted.save(key, [second])).toMatchObject({ ok: false, keptLocally: true });
  shared.read = read;
  const here = await restarted.load();
  const there = await open(shared, new Mem(), 'peer').load();
  expect(wholeLines(shared.read(name)!).map(line => JSON.parse(line).seq)).toEqual([0, 0]);
  for (const result of [here, there]) {
    expect(result.ok && result.value[key].map(line => line.id).sort()).toEqual(['first', 'second']);
  }
});

it('folds revisions tied on time, PC and sequence the same way in either read order', async () => {
  const shared = new Mem();
  const line = { v: 1, pc: 'pc', seq: 0, at, by: 'account', key };
  const old = JSON.stringify({ ...line, m: message('first', 'Escrow is $10 million.') });
  const revised = JSON.stringify({ ...line, m: message('first', 'Escrow is $12 million.') });
  shared.write(name, `${old}\n${revised}\n`);
  const first = await open(shared, new Mem(), 'first').load();
  shared.write(name, `${revised}\n${old}\n`);
  expect(await open(shared, new Mem(), 'second').load()).toEqual(first);
});

it.each(['same writer', 'fast peer'])('keeps a correction after a higher timestamp from the %s', async writer => {
  const shared = new Versioned();
  const local = new Versioned();
  let now = writer === 'same writer' ? '2026-10-11T00:00:00.000Z' : '2026-10-11T00:00:00Z';
  const old = message('first', 'The escrow is $10 million.');
  const revised = message('first', 'Correction: the escrow is $12 million.');
  const log = open(shared, local, 'pc', () => now);
  const original = writer === 'same writer' ? log : open(shared, new Mem(), 'z-ahead', () => now);
  expect((await original.save(key, [old])).ok).toBe(true);
  now = at;
  expect((await log.save(key, [revised])).ok).toBe(true);
  expect(await open(shared, new Mem(), 'peer').load()).toEqual({ ok: true, value: { [key]: [revised] } });
});

it('reports the partly saved conversation and retries only the missing message', async () => {
  const shared = new Mem();
  const local = new Tearing();
  const store = new Store({
    repo: memRepo(),
    ai: mockAi({ latency: [0, 0] }),
    docs: mockDocuments({}),
    fs: {},
    sheets: csvCodec,
    session: mockSession({ latency: [0, 0] }),
    local: new MemoryLocal(),
    conversations: conversationLog({ shared, local, installId: 'pc', user: () => 'adoe', clock: () => at }),
    clock: { now: () => at },
    ids: { next: (prefix: string) => `${prefix}_test` },
  } as any);
  await store.boot();
  tearBatch(local);
  const thread = [message('first'), { ...message('second', 'Yes.'), role: 'ai' as const }];
  await store.setThread(key, thread);
  const notice = store.get().ui.toasts.at(-1)!;
  expect(notice.text).toMatch(/^Conversation partly saved/);
  expect(notice.action?.label).toBe('Retry');
  await runNoticeAction(store, notice.action);
  const saved = wholeLines(shared.read(name) ?? '').map(line => JSON.parse(line).m.id);
  expect(saved).toEqual(['first', 'second']);
});

it('commits 2,500 messages in one local-first append per copy and reloads them on a peer', async () => {
  const shared = new Versioned();
  const local = new Versioned();
  const sharedAppend = vi.spyOn(shared, 'append');
  const localAppend = vi.spyOn(local, 'append');
  const questions = portfolioQuestions();
  const thread = Array.from({ length: 2500 }, (_, index) =>
    message(`m${index}`, questions[index % questions.length]));
  expect((await open(shared, local).save(key, thread)).ok).toBe(true);
  expect(localAppend).toHaveBeenCalledOnce();
  expect(sharedAppend).toHaveBeenCalledOnce();
  expect(localAppend.mock.invocationCallOrder[0]).toBeLessThan(sharedAppend.mock.invocationCallOrder[0]);
  expect(await open(shared, new Mem(), 'peer').load()).toEqual({ ok: true, value: { [key]: thread } });
});
