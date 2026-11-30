// @vitest-environment node
// The Store runs with no window: what it told the browser directly (the address, a connected event, a frame) it now
// says to whoever subscribed (#1240).
import { describe, it, expect } from 'vitest';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { movedHash } from '../../src/app/recovered';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { memRepo, disk } from '../adapters/memRepo';

const clock = { now: () => '2026-11-19T10:00:00.000Z' };
let sequence = 0;
const ids = { next: (kind: string) => `${kind}_01HZZZZZZZZZZZZZZZZ${String(sequence++).padStart(7, '0')}` };
const fsStub = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };

describe('a Store with no browser globals', () => {
  it('a copy taken after a deleted deal moves the selected question and tells onNavigate the new address', async () => {
    const app = recoveryApp();
    const dealId = await recoveryDeal(app);
    await app.store.dispatch(CreateDeal, { name: 'Copy', folders: [] });
    const copyId = Object.keys(app.store.get().deals).find((id) => id !== dealId)!;
    const question = 'q_01HZZZZZZZZZZZZZZZZ0000001';
    const copyQuestion = 'q_01HZZZZZZZZZZZZZZZZ0000002';
    app.store.ui({ route: { name: 'qa', dealId }, selectedQuestion: question });
    const told: string[] = [];
    app.store.onNavigate((hash) => told.push(hash));
    await app.store.tookCopy(dealId, copyId, { [dealId]: copyId, [question]: copyQuestion });
    expect(app.store.get().ui.selectedQuestion).toBe(copyQuestion);
    expect(told).toEqual([movedHash(`qa-${dealId}`, { [dealId]: copyId })]);
  });

  it('the network probe coming back tells onConnected once', async () => {
    let down = true;
    const options: MockOptions = { latency: [0, 0], unreachable: () => down };
    const repo = memRepo(clock.now, disk());
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    }, []);
    await store.boot();
    expect(store.get().net.down).toBe(true);
    let connected = 0;
    store.onConnected(() => { connected++; });
    down = false;
    await store.probeOnce();
    await store.probeOnce();
    expect(store.get().net.down).toBe(false);
    expect(connected).toBe(1);
  });

  it('two peer changes in one tick render the listeners once, on the scheduler the shell gave', async () => {
    const options = { latency: [0, 0] as [number, number] };
    const repo = memRepo(clock.now, disk());
    const frames: Array<() => void> = [];
    const store = new Store({
      repo, ai: mockAi(options, repo), docs: mockDocuments(options), fs: fsStub, sheets: csvCodec,
      session: mockSession(options), local: new MemoryLocal(), clock, ids,
    }, [CreateDeal, CreateFinding], {
      schedule: (fn) => {
        frames.push(fn);
        return () => {};
      },
    });
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Peer', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' });
    const finding = Object.values(store.get().findings)[0];
    store.ui({ route: { name: 'deal', dealId } });
    let rendered = 0;
    store.subscribe(() => { rendered++; }, { peerFrame: true });
    const who = { by: 'sroe', from: 'PC B', at: '2026-11-10T17:42:00.000Z' };
    repo.peer.edit('finding', finding.id, { ...finding, title: 'One' }, who);
    repo.peer.edit('finding', finding.id, { ...finding, title: 'Two' }, who);
    await repo.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(frames).toHaveLength(1);
    rendered = 0;
    frames[0]();
    expect(rendered).toBe(1);
  });
});
