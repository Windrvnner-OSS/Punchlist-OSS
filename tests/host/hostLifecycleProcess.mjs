import { once } from 'node:events';
import net from 'node:net';
import { messages, socketMessages } from './hostFixturePeers.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function fakeTime(start = Number(process.env.PUNCHLIST_FIXTURE_TIME)) {
  let now = start;
  const timers = new Set();
  const schedule = (ms, run, repeat = false) => {
    const timer = { due: now + ms, ms, run, repeat };
    timers.add(timer);
    return () => timers.delete(timer);
  };
  return {
    now: () => now,
    after: (ms, run) => schedule(ms, run),
    repeat: (ms, run) => schedule(ms, run, true),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        now = next.due;
        if (next.repeat) next.due += next.ms;
        else timers.delete(next);
        next.run();
      }
      now = end;
    },
  };
}

export async function setup() {
  const socket = net.createConnection(Number(process.env.PUNCHLIST_FIXTURE_PORT), '127.0.0.1');
  const control = socketMessages(socket);
  await once(socket, 'connect');
  const time = fakeTime();
  return { control, time, workCalls: { answers: 0, suggestions: 0, saves: 0 } };
}

function instrumentWork({ control, workCalls }, backend) {
  if (process.env.PUNCHLIST_FIXTURE_WORK === 'chat') {
    backend.ai.answer = async (request) => {
      workCalls.answers++;
      control.send('answer started', request);
      await control.next('release answer');
      const questions = process.env.PUNCHLIST_FIXTURE_HOLD_SUGGESTION
        ? ['What reports are due quarterly?', 'When does the operating covenant start?'] : [];
      return { ok: true, value: { text: 'The agreement covers operating costs.', sources: [], questions } };
    };
    backend.ai.suggestQuestion = async ({ questions }) => {
      workCalls.suggestions++;
      const ids = questions.map(({ id }) => id);
      control.send('suggestion', ids);
      if (process.env.PUNCHLIST_FIXTURE_HOLD_SUGGESTION) await control.next('release suggestion');
      return { ok: true, value: ids };
    };
  }
  if (process.env.PUNCHLIST_FIXTURE_WORK === 'log') {
    const save = backend.qaLogs.save.bind(backend.qaLogs);
    backend.qaLogs.save = async (args) => {
      workCalls.saves++;
      const result = await save(args);
      control.send('log save', { args, result });
      if (process.env.PUNCHLIST_FIXTURE_HOLD_BUSY_LOG && result.ok && result.value.status === 'later') {
        await control.next('release busy log');
      }
      return result;
    };
  }
  if (process.env.PUNCHLIST_FIXTURE_WORK === 'check') {
    backend.ai.checkAll = async (input) => {
      control.send('check started', input);
      await control.next('release check');
      return { ok: true, value: {
        at: null,
        checklistItems: 0,
        itemsInRound: 0,
        findingsInRound: 0,
        toReassess: 0,
        newFindings: 0,
        sample: null,
        offerDeep: false,
      } };
    };
    backend.ai.reassess = async (input) => {
      control.send('reassess started', input);
      await control.next('release reassess');
      return { ok: true, value: { body: ['Checked supporting material.'], sources: [] } };
    };
  }
  if (process.env.PUNCHLIST_FIXTURE_WORK === 'draft') {
    const releaseAll = control.next('release all drafts');
    backend.ai.draft = async ({ questionId, questionText }) => {
      control.send('draft started', questionId);
      if (questionText !== 'Which signed consents are already filed?') {
        await Promise.race([control.next('release draft'), releaseAll]);
      }
      return { ok: true, value: { status: 'found', text: 'Drafted from the agreement.', sources: [] } };
    };
  }
}

function instrumentBootJournal(fixture, repo, fail) {
  const { control, folder } = fixture;
  const env = process.env;
  const refuseJournal = folder === env.PUNCHLIST_FIXTURE_REFUSE_FOLDER;
  const holdBoot = env.PUNCHLIST_FIXTURE_HOLD_BOOT;
  let holdSwitch = folder === env.PUNCHLIST_FIXTURE_HOLD_SWITCH;
  const original = folder === env.PUNCHLIST_FIXTURE_SHARED;
  if (original) fixture.originalStarts = (fixture.originalStarts ?? 0) + 1;
  const refuseRestore = original && env.PUNCHLIST_FIXTURE_REFUSE_RESTORE && fixture.originalStarts === 2;
  if (!refuseJournal && !holdBoot && !holdSwitch && !refuseRestore) return;
  const list = repo.list.bind(repo);
  repo.list = async (...args) => {
    if (args[0] !== 'op') return list(...args);
    if (holdSwitch || (holdBoot && !refuseJournal)) {
      holdSwitch = false;
      control.send('journal scan');
      await control.next('release boot');
    }
    if (refuseRestore) throw new Error('previous backend refused', { cause: new Error('EIO: restore-48') });
    if (refuseJournal && env.PUNCHLIST_FIXTURE_SWITCH_DIAGNOSTICS) {
      throw new Error('replacement backend refused', { cause: new Error('EIO: records-47') });
    }
    if (refuseJournal) return fail({ kind: 'failed', message: 'Fixture candidate journal refused' });
    return list(...args);
  };
}

export function instrumentBackend(fixture, backend, fail) {
  const { control, time, folder } = fixture;
  instrumentWork(fixture, backend);
  const repo = backend.repo;
  const watch = repo.watch.bind(repo);
  repo.watch = (callback) => {
    const off = watch(callback);
    return () => {
      off();
      control.send('watch stopped');
    };
  };
  instrumentBootJournal(fixture, repo, fail);
  const transaction = repo.transaction.bind(repo);
  let mode;
  control.arm = (next) => { mode = next; };
  repo.transaction = async (tx) => {
    const target = tx.writes.find((write) => write.kind === 'question');
    const selected = target && mode;
    if (selected) {
      mode = undefined;
      const ops = await repo.list('op');
      control.send('pending', ops);
      if (selected === 'hold') await control.next('release');
      else return fail({ kind: 'storageFull', message: 'Fixture write refused' });
    }
    const result = await transaction(tx);
    if (target) control.send('target', result);
    if (tx.writes.some((write) => write.kind === 'op' && write.data?.state === 'interrupted')) {
      control.send('interrupted', result);
    }
    return result;
  };
  const cached = backend.docs.cached.bind(backend.docs);
  backend.docs.cached = async () => {
    control.send('cached started', folder);
    if (process.env.PUNCHLIST_FIXTURE_HOLD_CACHED) await control.next('release cached');
    const result = await cached();
    control.send('cached settled');
    return result;
  };
  const close = backend.close.bind(backend);
  backend.close = async () => {
    await close();
    control.send('backend closed', folder);
  };
  return { now: () => new Date(time.now()).toISOString() };
}

const storeIds = new WeakMap();
export async function storeRequest(runtime, [action, value]) {
  const { store } = runtime;
  if (action === 'sync') return { ok: true, value: await store.refreshSync() };
  if (action === 'delete') return store.dispatch(store.commandNamed('DeleteQuestion'), value);
  if (action === 'identity') {
    if (!storeIds.has(store)) storeIds.set(store, globalThis.crypto.randomUUID());
    return { ok: true, value: storeIds.get(store) };
  }
  if (action === 'load') {
    await store.loadDeal(value, { gaps: false });
    return { ok: true, value: store.get().dealLoad[value] };
  }
  if (action === 'snapshot') {
    const { questions, findings, conflicts } = store.get();
    return { ok: true, value: { questions, findings, conflicts } };
  }
  if (action === 'edit') return store.dispatch(store.commandNamed('EditQuestionField'), value);
  if (action === 'undo') return store.undo(value);
  if (action === 'retry') return store.retryOp(value);
  return { ok: true, value: store.get().ops };
}

async function callerRequest(connection, kind, value) {
  const { catalog } = connection;
  if (kind === 'catalog.describe') return catalog.describe();
  if (kind === 'catalog.stageFile') return catalog.stageFile(value);
  if (kind === 'catalog.dispatch') return catalog.dispatch(value);
  if (kind === 'catalog.confirm') return catalog.confirm(value.receipt, value.answer);
  if (kind === 'catalog.close') return connection.close();
  if (kind === 'edit') return catalog.dispatch({ name: 'EditQuestionField', input: value });
  if (kind === 'chat') {
    const { text, dealId, attachments } = value;
    const input = { message: text, dealId, wait: false, ...(attachments ? { attachments } : {}) };
    return catalog.dispatch({ name: 'Chat', input });
  }
  if (kind === 'retry answer') {
    return catalog.dispatch({ name: 'Chat', input: { dealId: value.dealId, retry: true } });
  }
  if (kind === 'draft all') {
    const preview = await catalog.dispatch({ name: 'DraftAll', input: { dealId: value } });
    if (!preview.ok || preview.value.kind !== 'confirmation') return preview;
    return catalog.confirm(preview.value.receipt, { kind: 'approve' });
  }
  if (kind === 'draft retry') return catalog.dispatch({ name: 'RequestQuestionDraft', input: value });
  if (kind === 'update log') return catalog.dispatch({ name: 'RetryQaLog', input: { dealId: value } });
  throw new Error(`Unknown catalog fixture request: ${kind}`);
}

async function caller() {
  const [, , connector, home] = process.argv;
  const channel = messages(process, (message) => process.send(message));
  process.on('message', (message) => channel.receive(message));
  const { connectOrStart } = await import(pathToFileURL(connector).href);
  const install = {
    home,
    platform: process.platform,
    places: () => ({ sharedPath: process.env.PUNCHLIST_FIXTURE_SHARED, localPath: path.join(home, 'local') }),
    soffice: () => process.env.PUNCHLIST_FIXTURE_SOFFICE ?? process.execPath,
  };
  const connected = await connectOrStart(install);
  channel.send('bootstrap', connected.ok ? { ok: true, epoch: connected.value.epoch } : connected);
  if (!connected.ok) return process.disconnect();
  for (;;) {
    const { kind, value, id } = await channel.next('command');
    void callerRequest(connected.value, kind, value).then(
      (answer) => channel.send(id, answer ?? null),
      (error) => channel.send(id, { ok: false, error: { kind: 'failed', message: String(error) } }),
    );
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === 'hostLifecycleProcess.mjs') await caller();
