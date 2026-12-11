// Regressions for defects in records, imports and exports.
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { memRepo, type MemRepo } from '../adapters/memRepo';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse, SetQuestionStatus, EditQuestionField } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { localYmd } from '../../src/domain/model';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 15, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZW${String(seq++).padStart(7, '0')}` };
function windowOn(repo: MemRepo, shared: Map<string, string>, peers: ((k: string) => void)[][], at = clock) {
  const opts: MockOptions = { latency: [0, 0] };
  const mine: ((k: string) => void)[] = []; peers.push(mine);
  const local = { read: (k: string) => { const raw = shared.get(k); return raw ? JSON.parse(raw) : null; }, write: (k: string, v: unknown) => { shared.set(k, JSON.stringify(v)); for (const p of peers) if (p !== mine) for (const fn of p) fn(k); return { ok: true as const, value: undefined }; }, watch: (fn: (k: string) => void) => { mine.push(fn); return () => {}; } };
  return new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local,
    clock: at,
    ids,
  });
}
const msg = (id: string, role: 'me' | 'ai', text: string) => ({ id, role, text, state: 'done' as const, at: clock.now() });

describe('two windows', () => {
  it('each keeps the other’s conversations: a window changes one conversation, never the whole set', async () => {
    const kv = memRepo(clock.now); const shared = new Map<string, string>(); const peers: ((k: string) => void)[][] = [];
    const a = windowOn(kv, shared, peers), b = windowOn(kv, shared, peers); await a.boot(); await b.boot();
    a.setThread('deal:d_1', [msg('a1', 'me', 'asked in window A'), msg('a2', 'ai', 'answered in A')]);
    b.setThread('all', [msg('b1', 'me', 'asked in window B'), msg('b2', 'ai', 'answered in B')]);
    const stored = JSON.parse(shared.get('threads')!);
    expect(Object.keys(stored).sort()).toEqual(['all', 'deal:d_1']);
    await new Promise((r) => setTimeout(r, 0));                                          // conversations are read through the (asynchronous) ConversationStore
    expect(Object.keys(a.get().threads).sort()).toEqual(['all', 'deal:d_1']);          // A follows what B wrote
    const again = windowOn(kv, shared, peers); await again.boot(); await new Promise((r) => setTimeout(r, 0));
    expect(again.get().threads['deal:d_1'].map((m) => m.text)).toEqual(['asked in window A', 'answered in A']);
  });
  it('a window still showing the other’s answer as waiting never takes that answer back', async () => {
    const kv = memRepo(clock.now); const shared = new Map<string, string>(); const peers: ((k: string) => void)[][] = [];
    const a = windowOn(kv, shared, peers), b = windowOn(kv, shared, peers); await a.boot(); await b.boot();
    const q = msg('a1', 'me', 'asked in window A'); const waiting = { ...msg('a2', 'ai', ''), state: 'pending' as const };
    a.setThread('all', [q, waiting]); await new Promise((r) => setTimeout(r, 0));
    expect(b.get().threads.all.map((m) => m.state)).toEqual(['done', 'pending']);
    // A's answer lands, and B asks in the same conversation before the storage event telling it so has arrived
    const late = peers[1].splice(0);
    a.setThread('all', [q, { ...waiting, text: 'answered in A', state: 'done' }]);
    b.setThread('all', [...b.get().threads.all, msg('b1', 'me', 'asked in window B'), msg('b2', 'ai', 'answered in B')]);
    peers[1].push(...late); for (const fn of late) fn('threads');
    await new Promise((r) => setTimeout(r, 0));
    const c = windowOn(kv, shared, peers); await c.boot(); await new Promise((r) => setTimeout(r, 0));
    for (const w of [a, b, c]) expect(w.get().threads.all.map((m) => m.text)).toEqual(['asked in window A', 'answered in A', 'asked in window B', 'answered in B']);
  });
  it('keeps model selection and Q&A marks when another session saves independently', async () => {
    const repo = memRepo(clock.now);
    const shared = new Map<string, string>();
    const peers: ((key: string) => void)[][] = [];
    const first = windowOn(repo, shared, peers);
    const second = windowOn(repo, shared, peers);
    await first.boot();
    await second.boot();

    const late = peers[1].splice(0);
    const qaSeen = { q_first: clock.now() };
    first.setPrefs({ model: 'careful' });
    expect(second.get().prefs.model).toBeNull();
    second.setPrefs({ qaSeen });
    peers[1].push(...late);
    const expected = { model: 'careful', qaSeen };
    expect(JSON.parse(shared.get('prefs')!)).toEqual(expected);
    expect(first.get().prefs).toEqual(expected);
    expect(second.get().prefs).toEqual(expected);

    const restarted = windowOn(repo, shared, peers);
    await restarted.boot();
    expect(restarted.get().prefs).toEqual(expected);
  });
});

describe('an Answered question keeps its response', () => {
  it('clearing the response is refused until the status is changed, and the question stays editable', async () => {
    const kv = memRepo(clock.now); const s = windowOn(kv, new Map(), []); await s.boot();
    await s.dispatch(CreateDeal, { name: 'Datum', folders: [] }); const dealId = Object.keys(s.get().deals)[0]; await s.loadDeal(dealId);
    await s.dispatch(CreateQuestion, { dealId, text: 'What is the ratio?' }); const q = dealQuestions(s.get(), dealId)[0];
    await s.dispatch(SetResponse, { dealId, questionId: q.id, response: '1.25x' }); await s.dispatch(SetQuestionStatus, { dealId, questionId: q.id, status: 'answered' });
    const r = await s.dispatch(SetResponse, { dealId, questionId: q.id, response: '' }, { quiet: true });
    expect(!r.ok && r.error.message).toMatch(/Change its status before clearing the response/);
    expect(s.get().questions[q.id]).toMatchObject({ status: 'answered', response: '1.25x' });
    expectOk(await s.dispatch(EditQuestionField, { dealId, questionId: q.id, field: 'text',
      value: 'What is the lock-up ratio?' }, { quiet: true }));
    await s.dispatch(SetQuestionStatus, { dealId, questionId: q.id, status: 'open' });
    expectOk(await s.dispatch(SetResponse, { dealId, questionId: q.id, response: '' }, { quiet: true }));
  });
});

describe('calendar dates', () => {
  it('uses local dates for display', () => {
    const was = process.env.TZ;
    try {
      process.env.TZ = 'America/Los_Angeles';
      expect(localYmd('2026-11-10T02:07:00.000Z')).toBe('2026-11-09');      // 6:07 pm on Nov 9 in Los Angeles
      expect(localYmd('2026-11-09T20:00:00.000Z')).toBe('2026-11-09');
      process.env.TZ = 'America/New_York';
      expect(localYmd('2026-11-10T04:59:00.000Z')).toBe('2026-11-09');
      expect(localYmd('2026-11-10T05:00:00.000Z')).toBe('2026-11-10');
      expect(localYmd('not a date')).toBe('');
    } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
  });
});

it('keeps the local day across UTC and New York midnight boundaries', () => {
  const savedZone = process.env.TZ;
  const seasons = [
    { prefix: '2026-01', midnight: '05:00', before: '04:59' },
    { prefix: '2026-07', midnight: '04:00', before: '03:59' },
  ];
  try {
    for (const zone of ['UTC', 'America/New_York']) {
      process.env.TZ = zone;
      for (const { prefix, midnight, before } of seasons) {
        for (let day = 2; day <= 31; day++) {
          const current = `${prefix}-${String(day).padStart(2, '0')}`;
          const prior = `${prefix}-${String(day - 1).padStart(2, '0')}`;
          expect(localYmd(`${current}T${before}:59.000Z`)).toBe(zone === 'UTC' ? current : prior);
          expect(localYmd(`${current}T${midnight}:00.000Z`)).toBe(current);
        }
      }
      expect(localYmd('not a timestamp')).toBe('');
      expect(localYmd('0100-01-02T12:00:00.000Z')).toBe('100-01-02');
    }
  } finally {
    if (savedZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedZone;
  }
});
