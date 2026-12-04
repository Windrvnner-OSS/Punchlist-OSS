// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { dispatchCatalog } from '../../src/app/dispatchCatalog';
import { STALE_MS } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { Finding, Question, type Operation } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { listenLocal } from '../../src/host/localSocket';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { ownershipEndpoint } from '../../src/host/ownership';
import {
  base, beginEdit, buildFixture, cleanFixture, deferred, fixture, fixtureCall, gate, instrumentHostLifecycle,
  output, processHost,
  processTimeout, readDurable, seed, undo,
} from './hostLifecycleHarness';
import { seedPortfolio } from './hostLifecyclePortfolio';
import './hostLifecycleStore';
import './dispatchCatalog';
import './dispatchCatalogConflicts';
import './dispatchCatalogAdmission';
import './dispatchCatalogConfirmation';

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture());
test('instruments host source with CRLF line endings', () => {
  const source = readFileSync('src/host/main.ts', 'utf8').replace(/\r?\n/g, '\r\n');
  const { transform } = instrumentHostLifecycle();
  const transformed = transform(source, '/src/host/main.ts');
  expect(transformed).toContain("fixture.control.send('public retired');");
});

test('killing the caller after the journal barrier leaves one durable edit and one Undo', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  try {
    await beginEdit(host, input, 'hold');
    const pending = await readDurable(options, input.questionId);
    const heartbeat = path.join(options.install.windowPath, 'window-alive.json');
    expect(readFileSync(heartbeat, 'utf8')).toContain(pending.operation.window!);
    host.caller.kill('SIGKILL');
    await host.callerExit;
    await host.control.next('detach');
    expect(await readDurable(options, input.questionId)).toEqual(pending);
    const { connectOrStart } = await import(pathToFileURL(path.join(output, 'connect.mjs')).href);
    const outside = resultValue(await connectOrStart(options.install, 'outside')) as {
      epoch: string;
      close(): Promise<void>;
    };
    expect(outside.epoch).toBe(host.hello.epoch);
    await outside.close();
    host.control.send('release');
    expect(await host.control.next('private result')).toMatchObject({ connected: false, result: { ok: true } });
    const saved = await readDurable(options, input.questionId);
    expect(saved.text).toBe(input.value);
    expect(saved.operation).toMatchObject({ id: pending.operation.id, state: 'succeeded', inverse: expect.anything() });
    await undo(host, pending.operation.id);
    expect((await readDurable(options, input.questionId)).text).toBe('Original');
  } finally {
    await host.close();
    const listener = await listenLocal(await ownershipEndpoint(options.install), (socket) => socket.destroy());
    await listener.close();
    options.clean();
  }
}, processTimeout);

test.each(['hold', 'refuse'])('interrupted journal work stays retryable after %s', async (mode) => {
  const options = fixture();
  const input = await seed(options);
  let host = await processHost(options);
  try {
    await beginEdit(host, input, mode);
    if (mode === 'hold') {
      process.kill(host.pid, 'SIGKILL');
      await host.hostExit;
      await host.eof;
    } else {
      expect(await host.ipc.next('edit')).toMatchObject({ ok: false });
    }
    const pending = await readDurable(options, input.questionId);
    expect(pending.text).toBe('Original');
    expect(pending.operation).toMatchObject({ state: 'pending', input });
    await host.close();
    host = await processHost(options, base + 1);
    if (mode === 'hold') {
      expect(await readDurable(options, input.questionId)).toEqual(pending);
      await host.command('advance', STALE_MS);
      await host.control.next('interrupted');
    }
    const interrupted = await readDurable(options, input.questionId);
    expect(interrupted.text).toBe('Original');
    expect(interrupted.operation).toMatchObject({ ...pending.operation, state: 'interrupted' });
    expect(interrupted.edit?.rev).toBeGreaterThan(pending.edit!.rev);
    await host.command('load', input.dealId);
    await host.control.next('fixture result');
    await host.command('retry', pending.operation.id);
    expect(await host.control.next('fixture result')).toMatchObject({ ok: true });
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
    await undo(host, pending.operation.id);
    expect((await readDurable(options, input.questionId)).text).toBe('Original');
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

test('public disconnect leaves private requests and Store running', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_HOLD_PUBLIC: '1' });
  try {
    const identity = await fixtureCall(host, 'identity');
    const { connectOrStart } = await import(pathToFileURL(path.join(output, 'connect.mjs')).href);
    const outside = await connectOrStart(options.install, 'outside');
    expect(outside.ok).toBe(true);
    const response = outside.value.describe();
    await host.control.next('public request');
    await outside.value.close();
    host.control.send('release public');
    expect(await response).toMatchObject({ ok: false });
    await host.control.next('public retired');
    expect(await fixtureCall(host, 'identity')).toBe(identity);
    expect(outside.value.epoch).toBe(host.hello.epoch);
    await fixtureCall(host, 'load', input.dealId);
    host.ipc.send('command', { kind: 'edit', value: input, id: 'private edit' });
    expect(await host.ipc.next('private edit')).toMatchObject({ ok: true });
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

test('peer loss while a request is held before accept leaves the repository unchanged', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  try {
    const baseline = await readDurable(options, input.questionId);
    await fixtureCall(host, 'load', input.dealId);
    host.ipc.send('command', { kind: 'preaccept', value: input });
    await host.control.next('preaccept');
    host.caller.kill('SIGKILL');
    await host.callerExit;
    await host.control.next('detach');
    host.control.send('release');
    expect(await host.control.next('private result')).toMatchObject({ connected: false, result: { ok: false } });
    expect(await readDurable(options, input.questionId)).toEqual(baseline);
    await fixtureCall(host, 'edit', input);
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

async function holdPrivateEdit(host: Awaited<ReturnType<typeof processHost>>, input: Awaited<ReturnType<typeof seed>>) {
  await fixtureCall(host, 'load', input.dealId);
  host.ipc.send('command', { kind: 'before Store', value: input, id: 'held edit' });
  await host.control.next('before Store');
}

test('host close drains an accepted private edit that has not reached the Store (#1739)', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  try {
    await holdPrivateEdit(host, input);
    await host.command('close');
    await host.control.next('shutdown started');
    expect(await readDurable(options, input.questionId)).toMatchObject({ text: 'Original' });
    host.control.send('release before Store');
    expect(await Promise.race([
      host.control.next('private result'),
      host.eof.then(() => 'closed before the edit replied'),
    ])).toMatchObject({ result: { ok: true } });
    await host.eof;
    expect(await readDurable(options, input.questionId)).toMatchObject({
      text: input.value, operation: { state: 'succeeded' },
    });
  } finally {
    await host.close();
  }
}, processTimeout);

test.each(['disconnect', 'error'])('private IPC %s detaches without a late reply (#1739)', async (event) => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  try {
    await holdPrivateEdit(host, input);
    const abort = host.command('abort peer', event);
    await Promise.race([
      abort,
      host.hostExit.then(() => { throw new Error('Host exited while detaching the private peer'); }),
    ]);
    await host.control.next('detach');
    host.control.send('release before Store');
    expect(await host.control.next('private result')).toMatchObject({ connected: true, result: { ok: true } });
    expect(await host.control.next('sent after abort')).toEqual([]);
  } finally {
    await host.close();
  }
}, processTimeout);

test('host shutdown drains queued edits before retiring its heartbeat and endpoint', async () => {
  const options = fixture();
  const input = await seed(options);
  const localFile = path.join(options.install.windowPath, 'window-local.json');
  const seedLocal = JSON.stringify({ notThese: [] });
  writeFileSync(localFile, seedLocal);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_HOLD_CACHED: '1' });
  try {
    await host.command('advance', 150);
    await host.control.next('cached started');
    await beginEdit(host, input, 'hold');
    const pending = await readDurable(options, input.questionId);
    const heartbeat = path.join(options.install.windowPath, 'window-alive.json');
    expect(readFileSync(heartbeat, 'utf8')).toContain(pending.operation.window!);
    host.ipc.send('command', { kind: 'edit', value: { ...input, value: 'Queued' }, id: 'queued' });
    await host.control.next('private admitted');
    await host.control.next('private admitted');
    await host.command('close');
    expect(await host.control.next('shutdown started')).toBe(true);
    await host.command('edit', { ...input, value: 'Too late' });
    expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
    expect(readFileSync(heartbeat, 'utf8')).toContain(pending.operation.window!);
    const endpoint = await ownershipEndpoint(options.install);
    await expect(listenLocal(endpoint, (socket) => socket.destroy())).rejects.toMatchObject({ code: 'EADDRINUSE' });
    host.control.send('release');
    await host.control.next('target');
    await host.control.next('target');
    expect((await readDurable(options, input.questionId)).text).toBe('Queued');
    await host.control.next('watch stopped');
    const beforeDrain = JSON.parse(readFileSync(heartbeat, 'utf8')).alive[pending.operation.window!];
    await host.command('advance', STALE_MS);
    const duringDrain = JSON.parse(readFileSync(heartbeat, 'utf8')).alive[pending.operation.window!];
    expect(Date.parse(duringDrain)).toBeGreaterThan(Date.parse(beforeDrain));
    host.control.send('release cached');
    await host.control.next('cached settled');
    await host.control.next('backend closed');
    await host.eof;
    expect(readFileSync(heartbeat, 'utf8')).not.toContain(pending.operation.window!);
    expect(readFileSync(localFile, 'utf8')).toBe(seedLocal);
    const listener = await listenLocal(endpoint, (socket) => socket.destroy());
    await listener.close();
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

test('failed folder switch restores the previous backend and saved setting', async () => {
  const options = fixture();
  const other = fixture();
  const input = await seed(options);
  const otherInput = await seed(other);
  const refused = path.join(options.home, 'refused');
  const host = await processHost(options, base, {
    PUNCHLIST_FIXTURE_REFUSE_FOLDER: refused, PUNCHLIST_FIXTURE_HOLD_CACHED: '1',
  });
  const settings = path.join(options.install.places().localPath, 'settings.json');
  try {
    expect(await host.control.next('composed')).toBe(options.folder);
    const saved = readFileSync(settings, 'utf8');
    await fixtureCall(host, 'load', input.dealId);
    await fixtureCall(host, 'edit', input);
    const before = await readDurable(options, input.questionId);
    const blocked = path.join(options.home, 'blocked');
    writeFileSync(blocked, '');
    await host.command('switch', blocked);
    expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
    expect(await readDurable(options, input.questionId)).toEqual(before);
    await host.command('advance', 150);
    expect(await host.control.next('cached started')).toBe(options.folder);
    host.control.send('command', { kind: 'switch', value: refused });
    await host.control.next('watch stopped');
    expect(readFileSync(settings, 'utf8')).toBe(saved);
    host.control.send('release cached');
    expect(await host.control.next('backend closed')).toBe(options.folder);
    expect(await host.control.next('composed')).toBe(refused);
    expect(await host.control.next('backend closed')).toBe(refused);
    expect(await host.control.next('composed')).toBe(options.folder);
    expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
    await host.control.next('ack');
    expect(readFileSync(settings, 'utf8')).toBe(saved);
    expect(await readDurable(options, input.questionId)).toEqual(before);
    await fixtureCall(host, 'load', input.dealId);
    await undo(host, before.operation.id);
    expect((await readDurable(options, input.questionId)).text).toBe('Original');
    await fixtureCall(host, 'edit', { ...input, value: 'After rollback' });
    expect((await readDurable(options, input.questionId)).text).toBe('After rollback');
    await fixtureCall(host, 'switch', other.folder);
    expect(options.install.places().sharedPath).toBe(other.folder);
    await fixtureCall(host, 'load', otherInput.dealId);
    await fixtureCall(host, 'edit', otherInput);
    expect((await readDurable(other, otherInput.questionId)).text).toBe(otherInput.value);
    expect((await readDurable(options, input.questionId)).text).toBe('After rollback');
    const { connectOrStart } = await import(pathToFileURL(path.join(output, 'connect.mjs')).href);
    const outside = await connectOrStart(options.install, 'outside');
    expect(outside.ok).toBe(true);
    expect(outside.value.epoch).toBe(host.hello.epoch);
    await outside.value.close();
  } finally {
    await host.close();
    options.clean();
    other.clean();
  }
}, processTimeout);

async function expectPortfolioSnapshot(
  host: Awaited<ReturnType<typeof processHost>>, expected: Awaited<ReturnType<typeof readPortfolio>>,
  last: Pick<Question, 'id' | 'text'>, lastFinding: Awaited<ReturnType<typeof seedPortfolio>>['lastFinding'],
) {
  const state = await fixtureCall(host, 'snapshot') as {
    questions: Record<string, Question>;
    findings: Record<string, Finding>;
    conflicts: Record<string, { versions: { id: string; raw: unknown; data: Question }[] }>;
  };
  const questions = Object.fromEntries(expected.questions.map((row) => [
    row.id, Question.parse({ ...row.envelope.data as Question, rev: row.rev }),
  ]));
  const findings = Object.fromEntries(expected.findings.map((row) => [
    row.id, Finding.parse({ ...row.envelope.data as Finding, rev: row.rev }),
  ]));
  expect(state.questions).toEqual(questions);
  expect(state.questions[last.id].text).toBe(last.text);
  expect(state.findings).toEqual(findings);
  expect(state.findings[lastFinding.id].sources).toEqual(lastFinding.sources);
  const conflicts = expected.questions.filter((row) => row.conflict);
  expect(Object.keys(state.conflicts)).toHaveLength(101);
  for (const { id, rev, conflict } of conflicts) {
    const versions = conflict!.map(({ id, data }) => ({
      id, raw: data, data: Question.parse({ ...data as Question, rev }),
    }));
    expect(state.conflicts[id].versions.map(({ id, raw, data }) => ({ id, raw, data }))).toEqual(versions);
  }
}

async function readPortfolio(backend: ReturnType<typeof composeBackend>, dealId: string) {
  return {
    questions: resultValue(await backend.repo.list('question', dealId)),
    findings: resultValue(await backend.repo.list('finding', dealId)),
  };
}

test('deal-load recovery preserves the portfolio records, conflict versions and citations', async () => {
  const started = performance.now();
  const options = fixture();
  const other = fixture();
  const input = await seed(options);
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(other.backendOptions(other.folder));
  try {
    const at = new Date(base - STALE_MS).toISOString();
    const { operation, last, lastFinding } =
      await seedPortfolio(office, home, options.folder, other.folder, input.dealId, input.questionId, at);
    const expected = await readPortfolio(office, input.dealId);
    const pending = resultValue(await office.repo.get('op', operation.id))!;
    await Promise.all([office.close(), home.close()]);
    expect(expected.questions).toHaveLength(2376);
    expect(expected.findings).toHaveLength(120);
    expect(expected.questions.filter((row) => row.conflict?.length === 2)).toHaveLength(101);
    const host = await processHost(options);
    const reader = composeBackend(options.backendOptions(options.folder));
    try {
      const repaired = resultValue(await reader.repo.get('op', operation.id))!;
      expect(repaired.envelope.data).toMatchObject({ ...operation, state: 'interrupted' });
      expect(repaired.rev).toBeGreaterThan(pending.rev);
      expect(await readPortfolio(reader, input.dealId)).toEqual(expected);
      expect(await fixtureCall(host, 'load', input.dealId)).toBe('loaded');
      await expectPortfolioSnapshot(host, expected, last, lastFinding);
      expect(await readPortfolio(reader, input.dealId)).toEqual(expected);
      expect(resultValue(await reader.repo.get('op', operation.id))).toEqual(repaired);
    } finally {
      await reader.close();
      await host.close();
    }
  } finally {
    await Promise.all([office.close(), home.close()]);
    options.clean();
    other.clean();
    process.stdout.write(`Portfolio host lifecycle: ${Math.round(performance.now() - started)} ms\n`);
  }
}, processTimeout);

test('the endpoint refuses services while the owning Store scans its journal', async () => {
  const options = fixture();
  let host: Awaited<ReturnType<typeof processHost>> | undefined;
  try {
    host = await processHost(options, base, { PUNCHLIST_FIXTURE_HOLD_BOOT: '1' }, async (control) => {
      await control.next('journal scan');
      const { connectOrStart } = await import(pathToFileURL(path.join(output, 'connect.mjs')).href);
      try {
        expect(await connectOrStart(options.install, 'outside')).toMatchObject({
          ok: false, error: { kind: 'rejected', reason: 'busy' },
        });
      } finally {
        control.send('release boot');
      }
    });
    expect(await host.control.next('ready')).toBe(host.hello.epoch);
    for (const id of ['first description', 'second description']) {
      host.ipc.send('command', { kind: 'describe', id });
      expect(await host.ipc.next(id)).toMatchObject({ ok: true, value: { repo: expect.any(Array) } });
    }
  } finally {
    await host?.close();
    options.clean();
  }
}, processTimeout);

test('host close drains a held portfolio draft and the reopened host can draft the same question', async () => {
  const options = fixture();
  const other = fixture();
  try {
    const input = await seed(options);
    const office = composeBackend(options.backendOptions(options.folder));
    const home = composeBackend(other.backendOptions(other.folder));
    const { dealId, questionId } = input;
    const at = new Date(base - STALE_MS).toISOString();
    const { last } = await seedPortfolio(office, home, options.folder, other.folder, dealId, questionId, at)
      .finally(() => Promise.all([office.close(), home.close()]));
    await drainPortfolioDraft(options, { dealId, questionId: last.id });
  } finally {
    options.clean();
    other.clean();
  }
}, processTimeout);

async function drainPortfolioDraft(
  options: ReturnType<typeof fixture>,
  input: { dealId: string; questionId: string },
) {
  const held = deferred<void>();
  const draft = vi.fn(async () => {
    await held.promise;
    return ok({ status: 'none' as const, text: '', sources: [] });
  });
  const start = async () => resultValue(await startHost({
    ...options, storeServices: (backend) => ({ ...hostServices(backend), ai: { ...backend.ai, draft } }),
  }));
  let host = await start();
  const request = () => host.accept(({ store }) => dispatchCatalog(
    store, { name: 'RequestDraft', input }, { kind: 'outside' },
  ));
  const { store, backend } = host.active()!;
  const original = store.quiesce.bind(store);
  const entered = deferred<void>();
  const quiescing = vi.spyOn(store, 'quiesce').mockImplementation(() => {
    entered.resolve();
    return original();
  });
  const drain = backend.drain.bind(backend);
  let draftSettled = false;
  let settledAtDrain: boolean | undefined;
  const drainingBackend = vi.spyOn(backend, 'drain').mockImplementation(() => {
    settledAtDrain ??= draftSettled;
    return drain();
  });
  let close: Promise<void> | undefined;
  try {
    const first = resultValue(await request());
    if (first.kind !== 'command') throw new Error('Expected a draft command receipt');
    expect(await request()).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'busy' } });
    expect(draft).toHaveBeenCalledTimes(1);
    void store.settled(first.opId).then(() => {
      draftSettled = true;
    });
    const closed = vi.fn();
    close = host.close().then(closed);
    await entered.promise;
    expect(closed).not.toHaveBeenCalled();
    held.resolve();
    await close;
    expect(settledAtDrain).toBe(true);
    host = await start();
    const saved = resultValue(await host.active()!.backend.repo.get('question', input.questionId));
    expect(saved?.envelope.data).toMatchObject({ draft: { opId: first.opId, status: 'none' } });
    resultValue(await request());
    expect(draft).toHaveBeenCalledTimes(2);
  } finally {
    held.resolve();
    await close;
    quiescing.mockRestore();
    drainingBackend.mockRestore();
    await host.close();
  }
}

test.each(['shutdown', 'switch', 'rollback'] as const)(
  'a write queued after the first Store drain finishes on its original backend during %s',
  async (mode) => {
    const options = fixture();
    const replacement = fixture();
    const input = await seed(options);
    const other = await seed(replacement);
    const host = resultValue(await startHost({
      ...options,
      backendOptions(folder) {
        if (mode === 'rollback' && folder === replacement.folder) throw new Error('Refused candidate');
        return options.backendOptions(folder);
      },
      storeServices: hostServices,
    }));
    const runtime = host.active()!;
    const firstDrain = gate<void>();
    const releaseWrite = gate<void>();
    const quiesce = runtime.store.quiesce.bind(runtime.store);
    const drain = runtime.backend.drain.bind(runtime.backend);
    let write: Promise<unknown> | undefined;
    let first = true;
    let writeFinished = false;
    let finishedAtBackendDrain = false;
    vi.spyOn(runtime.store, 'quiesce').mockImplementation(() => {
      const pending = quiesce();
      if (first) {
        first = false;
        void pending.then(firstDrain.resolve);
      } else releaseWrite.resolve();
      return pending;
    });
    vi.spyOn(runtime.backend, 'drain').mockImplementation(async () => {
      finishedAtBackendDrain = writeFinished;
      releaseWrite.resolve();
      await write;
      await drain();
    });
    try {
      await runtime.store.loadDeal(input.dealId, { gaps: false });
      const admitted = host.accept(async ({ store }) => {
        await firstDrain.promise;
        write = store.track(releaseWrite.promise.then(async () => {
          resultValue(await store.dispatch(store.commandNamed('EditQuestionField')!, input));
          writeFinished = true;
        }));
        return ok(undefined);
      });
      const result = mode === 'shutdown' ? await host.close() : await host.changeFolder(replacement.folder);
      await admitted;
      expect(finishedAtBackendDrain).toBe(true);
      expect((await readDurable(options, input.questionId)).text).toBe(input.value);
      expect((await readDurable(replacement, other.questionId)).text).toBe('Original');
      if (mode === 'rollback') expect(result).toMatchObject({ ok: false });
      if (mode === 'switch') expect(result).toMatchObject({ ok: true });
    } finally {
      await host.close();
    }
  },
  processTimeout,
);
