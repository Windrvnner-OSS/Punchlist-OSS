// @vitest-environment node
import { expect, it } from 'vitest';
import { claudeTestService } from './claudeTestService';
import { control } from '../../src/control';
import { failureLog } from '../../src/backend/failureLog';
import { createGate } from '../../src/backend/modelGate';
import { classify, cutOff, ModelError } from '../../src/backend/modelError';
import { keepChecklistRefusal } from '../../src/backend/checklistRunStop';
import { checklistRefusal, checklistRun } from '../../src/backend/checklistRunState';
import { guardChecklistAsk } from '../../src/backend/checklistEvidence';
import { readOwnChain, readOwnGroup, type Seen } from '../../src/backend/ownReads';
import { rejectedReply } from '../../src/backend/aiFailure';
import { SOURCE_GONE } from '../../src/backend/presentSources';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { deferred } from '../fixtures/deferred';
import { agent, kitWith, question, RECORDS } from './agentCheckToolsKit';
import { docsHash } from '../../src/backend/rounds';
import { items, baseline, arrivals } from './arrivalEvidenceKit';
import { checkLines, deal, itemsIn, isFixAsk, Mem, OK, recordsIn, setup, val, type Call } from './reviewKit';

const text = 'Access denied for this request.\nContact support.';
const round = 'r_00000000000000000000000000_ghost';
const refusal = () => classify({ provider: 'claude', status: 403, text });
const refuse = () => {
  throw refusal();
};
const reply = (call: Call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) });
const gaps = (call: Call) => ({ items: recordsIn(call.prompt).map(({ tag }) => ({ id: tag, result: 'gap' })) });

type Mode = 'wide' | 'narrow' | 'candidate' | 'candidate-first' | 'parallel' | 'repair' | 'part';

type FixtureOptions = { late?: () => unknown; stage?: 'check' | 'glance'; priorGap?: boolean };

function fixture(mode: Mode, options: FixtureOptions = {}) {
  const shared = new Mem();
  const failures = failureLog(new Mem());
  const docs = [...baseline, ...arrivals.slice(0, 25)];
  const size = mode === 'candidate' ? 2 : 5;
  const docList = docs.map(({ docId }) => docId);
  const pieces = items.map(({ id, text }, index) => {
    const sources = mode === 'part' && index < 4 ? docs.slice(0, 5)
      : mode === 'wide' && index === 0 ? docs.slice(0, 10)
      : mode !== 'parallel' && mode !== 'candidate-first' && index < 4
        ? docs.slice(10 + index * size, 10 + (index + 1) * size) : [];
    return {
      key: `item:${id}`, text, reason: 'new', stage: options.stage ?? 'check',
      also: sources.map(({ docId }) => docId),
    };
  });
  const plan = { id: round, kind: 'first', by: 'ghost', docs: docsHash(docList), docList, block: 20, pieces };
  const initial: object[] = [{ plan }, { left: { round, pc: 'ghost' } }];
  if (options.priorGap) initial.unshift({ item: items[0].id, text: items[0].text, result: 'gap', run: 'earlier' });
  const rows = initial.map((row, index) =>
    JSON.stringify({ v: 1, at: '2026-11-01T09:00:00Z', pc: 'ghost', n: index + 1, ...row }));
  shared.write('checks-ghost-d1.jsonl', rows.join('\n') + '\n');
  const gate = createGate({ max: () => mode === 'parallel' ? 2 : 1 });
  const script = (call: Call, number: number) => {
    if (mode === 'wide' || mode === 'narrow' || (mode === 'part' && number === 2)) return refuse();
    return mode === 'repair' ? 'This is not JSON.' : reply(call);
  };
  const s = setup(script, { d1: docs }, {
    shared, failures, gate, installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
    agent: (call, number) => {
      if (mode !== 'parallel' || number === 2) return refuse();
      return gaps(call);
    },
  });
  const uploads: string[] = [];
  const upload = s.svc.upload.bind(s.svc);
  s.svc.upload = (file) => {
    uploads.push(file.name);
    return upload(file);
  };
  if (mode === 'part') s.svc.outputLimit = () => 1000;
  if (mode === 'parallel') overlapAgentBatches(s, options.late);
  return { ...s, shared, failures, uploads };
}

/** Both later batches enter the provider before either returns. The successful one returns after the refusal. */
function overlapAgentBatches(s: ReturnType<typeof setup>, late?: () => unknown) {
  const started = deferred<void>();
  const script = s.svc.script;
  let calls = 0;
  s.svc.script = async (input) => {
    const number = ++calls;
    if (number === 2) await started.promise;
    if (number === 3) {
      started.resolve();
      // Let the rejection cross the provider boundary before returning this already-started answer.
      await new Promise<void>((resolve) => setImmediate(resolve));
      late?.();
    }
    return script(input);
  };
}

it.each(['wide', 'narrow', 'candidate', 'candidate-first', 'parallel', 'part'] as const)(
  'stops the 2,000-item run after refusal in %s work', async (mode) => {
    const s = fixture(mode);
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const model = ['wide', 'narrow', 'part'].includes(mode) ? 'standard' : 'fast';
    const cause = `${control.models.service} (${model}): ${text}`;
    const asks = mode === 'candidate' || mode === 'part' ? 2 : mode === 'parallel' ? 3 : 1;
    expect.soft(s.all).toHaveLength(asks);
    expect.soft(s.fixCalls).toHaveLength(0);
    if (mode === 'wide' || mode === 'narrow') expect.soft(s.agentCalls).toHaveLength(0);
    if (mode === 'wide') expect.soft(s.uploads).toHaveLength(8);
    if (mode === 'narrow') expect.soft(s.uploads).toHaveLength(5);
    expect.soft(s.failures.read().map(({ what, cause }) => ({ what, cause })))
      .toEqual([{ what: 'check ask refused', cause }]);
    const rows = val(await s.ai.checklist!('d1'));
    const completed = mode === 'candidate' ? 4 : mode === 'parallel' ? 8 : mode === 'part' ? 2 : 0;
    expect.soft(rows.filter((row) => row.result !== 'unsettled')).toHaveLength(completed);
    const interrupted = mode === 'wide' ? 1 : 0;
    const refused = rows.filter((row) => row.result === 'unsettled' && row.why === cause);
    expect.soft(refused).toHaveLength(2000 - completed - interrupted);
    if (mode === 'wide') {
      expect.soft(rows.find(({ id }) => id === items[0].id)).toMatchObject({
        result: 'unsettled',
        why: expect.stringContaining(`${baseline[8].name}, ${arrivals[0].name}: ${cause}`),
      });
    }
    expect.soft(checkLines(s.shared).filter((line) => line.round === round && line.item)).toHaveLength(2000);
  },
);

it('stops on a real connector refusal during JSON repair without retrying another tier', async () => {
  const s = fixture('repair');
  const repairModels: string[] = [];
  const connector = claudeTestService({
    fetch: async (_url, input) => {
      repairModels.push(JSON.parse(String(input?.body)).model);
      return Response.json({ type: 'error', error: { type: 'permission_error', message: text } }, {
        status: 403, headers: { 'x-should-retry': 'true' },
      });
    },
  }, { key: 'stand-in-key', maxRetries: undefined });
  const complete = s.svc.complete.bind(s.svc);
  s.svc.complete = (input, ...rest) => isFixAsk(input) ? connector.complete(input, ...rest) : complete(input, ...rest);
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect.soft(repairModels).toHaveLength(1);
  expect.soft(s.all.map(({ model }) => model)).toEqual(['standard']);
  const cause = `${control.models.service} (standard): ${text}`;
  expect.soft(s.failures.read().filter((entry) => entry.cause === cause).map(({ what }) => what))
    .toEqual(['check ask refused']);
  const rows = val(await s.ai.checklist!('d1'));
  expect(rows.filter((row) => row.result === 'unsettled' && row.why === cause)).toHaveLength(2000);
});

it('starts a fresh check after a terminal refusal', async () => {
  const s = fixture('candidate-first');
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(s.agentCalls).toHaveLength(1);
  const before = s.agentCalls.length;
  val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
  expect(s.agentCalls).toHaveLength(before + 1);
  expect(s.failures.read().filter(({ what }) => what === 'check ask refused')).toHaveLength(2);
});

it('keeps the named wrapper when the refusal cannot be tagged in place', () => {
  const refused = Object.freeze(new ModelError(text, undefined, { retryable: false }));
  const kept: Error[] = [];
  checklistRun.run({ keep: (error) => kept.push(error) }, () => {
    keepChecklistRefusal(refused, 'standard');
    expect(checklistRefusal()).toMatchObject({ provider: control.models.service, model: 'standard', cause: refused });
    expect(kept).toEqual([checklistRefusal()]);
  });
});

it.each([
  ['unreachable', () => new ModelError('Service unreachable', undefined, { code: 'unreachable', retryable: false })],
  ['cutoff', () => cutOff('Reply cut off')],
  ['unusable reply', () => rejectedReply('standard', 'not usable', true)],
  ['doctoolong', () => new ModelError('File too long', undefined, { code: 'doctoolong', retryable: false })],
  ['upload rejection', () => classify({ provider: 'claude', status: 403, text, upload: true })],
  ['SOURCE_GONE', () => new ModelError('File left the deal', undefined, { code: SOURCE_GONE, retryable: false })],
])('does not stop at the refusal boundary for %s', (_name, error) => {
  const kept: Error[] = [];
  checklistRun.run({ keep: (failure) => kept.push(failure) }, () => {
    keepChecklistRefusal(error(), 'standard');
    expect(checklistRefusal()).toBeUndefined();
    expect(kept).toEqual([]);
  });
});

it('does not upload bytes whose read was already in progress at refusal', async () => {
  const s = fixture('narrow');
  const keeper = new StoreKeeper(s.svc, new Mem());
  const reading = deferred<void>();
  const release = deferred<void>();
  await checklistRun.run({ keep: () => undefined }, async () => {
    const result = keeper.ensure([{
      docId: baseline[0].docId,
      name: baseline[0].name,
      read: async () => {
        reading.resolve();
        await release.promise;
        return new Uint8Array([1]);
      },
    }]);
    await reading.promise;
    keepChecklistRefusal(refusal(), 'standard');
    release.resolve();
    await expect(result).rejects.toBe(checklistRefusal());
  });
  expect(s.uploads).toEqual([]);
});

it('records a late outage without rescheduling a share that already stopped on refusal', async () => {
  const outage = 'In-flight service outage';
  const notes: ErrorNote[] = [];
  const s = fixture('parallel', { late: () => {
    throw new ModelError(outage, undefined, { code: 'unreachable', retryable: false });
  } });
  installErrorNotes((note) => notes.push(note));
  try {
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
  } finally {
    installErrorNotes(undefined);
  }
  const cause = `${control.models.service} (fast): ${text}`;
  expect(s.all).toHaveLength(2);
  expect(s.failures.read().map(({ what, cause }) => ({ what, cause })))
    .toEqual([{ what: 'check ask refused', cause }]);
  expect(notes).toContainEqual({
    what: 'in-flight checklist search', text: `${control.models.service} (fast): ${outage}`,
  });
  expect(val(await s.ai.checklist!('d1')).filter((row) => row.why === cause)).toHaveLength(1996);
});

it('does not carry a refusal to another deal or PC in the same shared folder', async () => {
  const s = fixture('candidate-first');
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const second = setup(reply, { d2: s.recs.d1 }, {
    shared: s.shared, repo: s.repo, installId: 'second-pc',
    checklist: () => ({ broad: items.slice(0, 4), product: [], sector: [] }),
    agent: gaps,
  });
  await deal(s.repo, 'd2', 'Second Deal');
  val(await second.ai.firstPass('d2'));
  expect(second.agentCalls.length).toBeGreaterThan(0);
  expect(val(await second.ai.checklist!('d2')).map(({ result }) => result)).toEqual(Array(4).fill('gap'));
});

it.each(['complete', 'converse'] as const)('does not start a queued %s retry after refusal', async (dispatch) => {
  const s = fixture(dispatch === 'complete' ? 'narrow' : 'candidate-first');
  let tried = 0;
  const stopDuringReply = () => {
    if (++tried === 1) keepChecklistRefusal(refusal(), 'fast');
    return '';
  };
  if (dispatch === 'complete') s.svc.script = stopDuringReply;
  else {
    const reply = s.svc.script;
    // The connector wrapper binds converse when the fixture is created.
    s.svc.script = (call) => call.conversation ? stopDuringReply() : reply(call);
  }
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(tried).toBe(1);
});

it('does not prepare another agent turn after a refusal', async () => {
  const { kit, seen } = kitWith(() => {
    keepChecklistRefusal(refusal(), 'fast');
    return { tool: 'read', docs: [RECORDS[0].rel] };
  });
  const send = kit.send;
  const prepared: string[] = [];
  kit.send = (docs, ...args) => {
    prepared.push(...docs.map(({ rec }) => rec.docId));
    return send(docs, ...args);
  };
  await checklistRun.run({ keep: () => undefined }, () => agent(kit).check(question()));
  expect(seen.asks).toHaveLength(1);
  expect(prepared).toEqual([]);
});

it('does not record unasked items as weak quick looks after a refusal', async () => {
  const s = fixture('candidate-first', { stage: 'glance', priorGap: true });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const looked = checkLines(s.shared).flatMap((line) => line.looked?.items ?? []);
  expect(looked).toEqual([]);
  expect(val(await s.ai.checklist!('d1'))[0].result).toBe('unsettled');
});

it('does not restore a prior verdict as the outcome of a stopped search', async () => {
  const s = fixture('candidate-first', { priorGap: true });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(val(await s.ai.checklist!('d1'))[0].result).toBe('unsettled');
});

it('makes no new claim when a peer releases work after refusal finalization', async () => {
  const s = fixture('candidate-first');
  const keys = [`${round}:block:check:99`];
  const append = s.shared.append.bind(s.shared);
  let sequence = 0;
  const fromPeer = (row: object) => append('checks-peer-d1.jsonl', JSON.stringify({
    v: 1, at: '2026-11-10T09:00:00Z', pc: 'peer', n: ++sequence, ...row,
  }) + '\n');
  const provider = s.svc.script;
  s.svc.script = (input) => {
    fromPeer({ member: { round, pc: 'peer', epoch: 1, ok: false } });
    fromPeer({ claim: { keys, pc: 'peer', until: '2026-11-10T10:00:00Z' } });
    return provider(input);
  };
  s.shared.append = (name, json) => {
    append(name, json);
    if (JSON.parse(json).release?.pc === 'pc') fromPeer({ release: { keys, pc: 'peer' } });
  };
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const lines = checkLines(s.shared);
  expect(lines.filter((line) => line.claim?.pc === 'pc')).toHaveLength(1);
  expect(lines.filter((line) => line.round === round && line.item)).toHaveLength(1980);
});

it('does not read the remaining part after an in-flight partial read returns', async () => {
  const item = items[0];
  const docs = baseline.slice(0, 2);
  const own = new Map([[item.id, docs]]);
  const readFor = new Map<string, Set<string>>();
  const prepared: string[][] = [];
  await checklistRun.run({ keep: () => undefined }, () =>
    readOwnGroup({ items: [item], docs }, own, readFor, async (_part, using) => {
      prepared.push(using.map(({ docId }) => docId));
      readFor.set(item.id, new Set([using[0].docId]));
      keepChecklistRefusal(refusal(), 'standard');
      return new Map<string, Seen>([[item.id, { kind: 'none', need: 'More evidence' }]]);
    }));
  expect(prepared).toEqual([docs.map(({ docId }) => docId)]);
});

it('does not prepare a later wide evidence group after refusal', async () => {
  const item = items[0];
  const docs = baseline.slice(0, 2);
  const readFor = new Map<string, Set<string>>();
  const prepared: string[][] = [];
  const seen = await checklistRun.run({ keep: () => undefined }, () =>
    readOwnChain([item], new Map([[item.id, docs]]), 1, new Map(), readFor, async (_part, using) => {
      prepared.push(using.map(({ docId }) => docId));
      keepChecklistRefusal(refusal(), 'standard');
      return new Map<string, Seen>([[item.id, { kind: 'none', need: 'More evidence' }]]);
    }));
  expect(prepared).toEqual([[docs[0].docId]]);
  const cause = `${control.models.service} (standard): ${text}`;
  expect(seen.get(item.id)).toMatchObject({
    kind: 'weak',
    reason: `${docs[1].name}: ${cause} ${docs[0].name}: The documents could not be read.`,
  });
});

it('does not rebuild evidence for a checklist ask queued after refusal', async () => {
  const item = items[0];
  let rebuilt = false;
  const ask = guardChecklistAsk(async () => {
    rebuilt = true;
    return new Map();
  });
  await checklistRun.run({ keep: () => undefined }, async () => {
    keepChecklistRefusal(refusal(), 'standard');
    const replies = await ask([item], baseline, 'thorough', {
      attempt: { holdBeforeAsk: false, onReplyLoss: 'legacy-empty' as const }, continueChosen: false,
    });
    expect(replies.get(item.id)).toMatchObject({
      kind: 'weak', last: true, reason: `${control.models.service} (standard): ${text}`,
    });
    expect(rebuilt).toBe(false);
  });
});
