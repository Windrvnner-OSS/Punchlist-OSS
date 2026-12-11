// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { checkingSays } from '../../src/app/checking';
import type { nodeAi } from '../../src/backend/ai';
import { composeBackend } from '../../src/backend/compose';
import { CitationModel as StandInService } from './citationModel';
import { failureLog } from '../../src/backend/failureLog';
import { withStopSignal } from '../../src/backend/signInToken';
import { fail, resultValue } from '../../src/domain/result';
import { dealList } from './dealList';
import { pdf } from './docsKit';
import { memRepo } from '../adapters/memRepo';
import {
  agentWalks, checkLines, deal, doc, seedCheckBaseline, isAgentAsk, isDescribeAsk, itemsIn, Mem, OK, setup, val,
} from './reviewKit';
import { processTimeout } from '../deadlines';

function storageCheckModel(sharedPath: string, away: string) {
  const agent = agentWalks();
  let calls = 0;
  let armed = false;
  const service = new StandInService((call) => {
    if (isDescribeAsk(call)) return JSON.stringify({ summary: 'An executed agreement.', keywords: ['agreement'] });
    if (armed && ++calls === 2) fs.renameSync(sharedPath, away);
    const reply = isAgentAsk(call) ? agent(call) : {
      items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })),
    };
    return JSON.stringify(reply);
  });
  return { service, arm: () => { armed = true; } };
}

it.each([
  { count: 60, operation: 'firstPass' },
  { count: 2_000, operation: 'firstPass' },
  { count: 60, operation: 'checkAll' },
  { count: 2_000, operation: 'checkAll' },
])('$operation reports a missing shared folder with $count items (#457)', async ({ count, operation }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-storage-'));
  const sharedPath = path.join(root, 'shared');
  const away = path.join(root, 'away');
  const { items } = dealList();
  const checklist = items.slice(0, count).map((text, index) => ({ id: `item${index}`, text }));
  const names = items.slice(0, 40).map((text) => `${text}.pdf`);
  const { service, arm } = storageCheckModel(sharedPath, away);
  const backend = composeBackend({
    sharedPath, localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
    label: 'PC', user: () => 'analyst', service,
    checklist: () => ({ broad: checklist, product: [], sector: [] }),
    retry: { sleep: async () => {} },
    timing: { watch: 10, retryFirst: 1_000, giveUp: 250 },
  });
  const ai = backend.ai as ReturnType<typeof nodeAi>;
  try {
    await deal(backend.repo);
    for (const name of names) {
      const bytes = pdf(`${name}. As the item requires.`);
      val(await backend.docs.attach('d1', { name, bytes }));
    }
    arm();
    const started = Date.now();
    const result = operation === 'firstPass'
      ? await ai.firstPass('d1')
      : await ai.checkAll({ dealId: 'd1' });
    if (operation === 'checkAll') expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(fs.existsSync(away)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      error: { message: "The Punchlist folder can't be reached.", cause: expect.stringContaining('ENOENT') },
    });
    const status = resultValue(await ai.checked('d1')).checking;
    expect(status?.why?.reason).toBe('storage');
    const statusText = checkingSays(status)?.text;
    if (operation === 'firstPass') {
      expect(statusText).toMatch(/^The Punchlist folder can't be reached\. Retrying until /);
    } else {
      expect(status?.away).toBe(true);
      expect(statusText).toMatch(/^The Punchlist folder can't be reached\./);
    }
    expect(backend.failures.read()).toContainEqual(expect.objectContaining({
      what: 'checking a share of a round',
      cause: expect.stringContaining('ENOENT'),
    }));
    fs.renameSync(away, sharedPath);
    if (count === 60) {
      if (operation === 'checkAll') {
        val(await ai.checkAll({ dealId: 'd1' }));
      } else {
        await vi.waitFor(async () => {
          expect(val(await ai.checked('d1')).at).not.toBeNull();
        }, { timeout: 10_000 });
      }
      const rows = val(await ai.checklist('d1'));
      expect(rows).toHaveLength(count);
      expect(rows.every((row) => row.result !== 'unchecked')).toBe(true);
    }
  } finally {
    if (fs.existsSync(away)) fs.renameSync(away, sharedPath);
    await backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

it.each([
  new Error('Could not decode the check log'),
  Object.assign(new Error('ENOSPC: no space left on device, write /local/checks.jsonl'), {
    code: 'ENOSPC', path: '/local/checks.jsonl',
  }),
  Object.assign(new Error('ENOENT: no such file or directory, open /local/model.bin'), {
    code: 'ENOENT', path: '/local/model.bin',
  }),
])('a local disk failure on the check log neither fails the check nor blames the folder: %s (#457)', async (error) => {
  const { message } = error;
  const shared = new Mem();
  const local = new Mem();
  const { ai, repo } = setup(() => ({ items: [] }), { d1: [doc(1, 'Credit Agreement.pdf')] }, {
    shared, local,
    agent: (call) => {
      vi.spyOn(local, 'append').mockImplementationOnce(() => { throw error; });
      return { items: itemsIn(call).map((item) => ({ id: item.tag, result: 'gap' })) };
    },
    checklist: () => ({ broad: [{ id: 'item', text: 'The credit agreement is signed' }], product: [], sector: [] }),
  });
  try {
    await deal(repo);
    // the line was shared first; the local copy catches up at the next heal (#2071)
    const result = await ai.firstPass('d1');
    expectOk(result, message);
    expect(val(await ai.checked('d1')).checking?.why).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    await ai.close();
  }
});

it('classifies an unread repository Result as a Punchlist folder fault (#457)', async () => {
  const message = 'The Punchlist folder cannot be read: ENOENT: scandir';
  const repo = memRepo();
  const shared = new Mem();
  const source = doc(1, 'Credit Agreement.pdf');
  const items = [{ id: 'item', text: 'The credit agreement is signed' }];
  seedCheckBaseline(shared, items, () => [source]);
  const { ai } = setup((call) => {
    vi.spyOn(repo, 'list').mockResolvedValueOnce(fail({ kind: 'unreachable', reason: 'punchlistFolder', message }));
    return { items: itemsIn(call).map((item) => ({
      id: item.tag, result: 'finding', title: 'Unsigned credit agreement', body: ['As the item requires. [^1]'],
      sources: OK(call).where,
    })) };
  }, { d1: [source] }, {
    repo, shared, pageText: async () => 'As the item requires.', now: Date.now,
    timing: { giveUp: 50, retryFirst: 1_000, watch: 10 },
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  try {
    await deal(repo);
    expect(await ai.checkAll({ dealId: 'd1', deep: true })).toMatchObject({
      ok: false, error: { message: "The Punchlist folder can't be reached.", cause: message },
    });
  } finally {
    vi.restoreAllMocks();
    await ai.close();
    await repo.close();
  }
});

it('keeps waiting when one read of a finished round fails (#457)', async () => {
  const shared = new Mem();
  const failures = failureLog(new Mem());
  const source = doc(1, 'Credit Agreement.pdf');
  const items = [{ id: 'item', text: 'The credit agreement is signed' }];
  seedCheckBaseline(shared, items, () => [source]);
  const append = shared.append.bind(shared);
  vi.spyOn(shared, 'append').mockImplementation((name, text) => {
    append(name, text);
    if (!JSON.parse(text).done?.round) return;
    vi.spyOn(shared, 'list').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: check log temporarily locked'), { code: 'EBUSY' });
    });
  });
  const { ai, repo } = setup((call) => ({ items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })) }), {
    d1: [source],
  }, {
    shared, failures, timing: { watch: 1_000, giveUp: 2_000 },
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  try {
    await deal(repo);
    expect(val(await ai.checkAll({ dealId: 'd1', items: ['item'] })).unchecked).toEqual({ items: 0, findings: 0 });
    expect(failures.read()).toContainEqual(expect.objectContaining({
      what: 'reading a check round while waiting', cause: 'EBUSY: check log temporarily locked',
    }));
  } finally {
    vi.restoreAllMocks();
    await ai.close();
  }
});

it('keeps the same failed share cause once across watcher retries (#457)', async () => {
  const shared = new Mem();
  const failures = failureLog(new Mem());
  const source = doc(1, 'Credit Agreement.pdf');
  const items = [{ id: 'item', text: 'The credit agreement is signed' }];
  seedCheckBaseline(shared, items, () => [source]);
  const message = 'Provider temporarily unavailable';
  let attempts = 0;
  const { ai, repo } = setup((call) => {
    if (++attempts <= 2) throw Object.assign(new Error(message), { code: 'unreachable' });
    return { items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })) };
  }, { d1: [source] }, {
    shared, failures, now: Date.now, timing: { giveUp: 2_000, retryFirst: 10, watch: 10 },
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  try {
    await deal(repo);
    expect(val(await ai.checkAll({ dealId: 'd1', deep: true })).at).not.toBeNull();
    expect(attempts).toBe(3);
    expect(failures.read().filter((line) => line.cause.includes(message))).toHaveLength(1);
  } finally {
    await ai.close();
  }
});

it('uses the current documents for cached check status and defers the end notice until recovery (#457)', async () => {
  const shared = new Mem();
  const local = new Mem();
  const source = doc(1, 'Credit Agreement.pdf');
  const recs = { d1: [source] };
  const items = [{ id: 'item', text: 'The credit agreement is signed' }];
  seedCheckBaseline(shared, items, () => [source]);
  let armed = false;
  const { ai, repo } = setup(() => ({ items: [] }), recs, {
    local, shared, now: Date.now, timing: { giveUp: 10_000, retryFirst: 1_000, watch: 20 },
    agent: (call) => {
      if (armed) {
        vi.spyOn(shared, 'list').mockImplementation(() => {
          throw Object.assign(new Error('ENOENT: check log folder unavailable'), { code: 'ENOENT' });
        });
      }
      return { items: itemsIn(call).map((item) => ({ id: item.tag, result: 'gap' })) };
    },
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  const controller = new AbortController();
  let waiting: Promise<unknown> | undefined;
  try {
    await deal(repo);
    const prior = val(await ai.checkAll({ dealId: 'd1', deep: true }));
    expect(prior.unchecked?.items).toBe(1);
    const round = checkLines(shared).find((line) => line.done?.round)?.done.round;
    expect(round).toBeDefined();
    armed = true;
    waiting = withStopSignal(controller.signal, () => ai.checkAll({ dealId: 'd1', deep: true }));
    await vi.waitFor(async () => {
      expect(val(await ai.checked('d1')).checking?.why?.reason).toBe('storage');
    });
    local.write('ended-d1.json', JSON.stringify({ round, kind: 'deep' }));
    recs.d1.push(doc(2, 'Amended Credit Agreement.pdf'));
    expect(val(await ai.checked('d1'))).toMatchObject({ left: { items: 1, changed: true } });
    expect(local.read('ended-d1.json')).toContain(round);
    armed = false;
    vi.restoreAllMocks();
    expect(val(await ai.checked('d1')).ended?.summary).toMatchObject({ unchecked: { items: 1 } });
    expect(val(await ai.checked('d1')).ended).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    controller.abort();
    await waiting;
    await ai.close();
  }
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
