import { once } from 'node:events';
import net from 'node:net';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function messages(stream, send) {
  const queued = new Map();
  const waiting = new Map();
  return {
    receive({ kind, value }) {
      const match = waiting.get(kind)?.shift();
      if (match) match(value);
      else {
        if (!queued.has(kind)) queued.set(kind, []);
        queued.get(kind).push(value);
      }
    },
    next(kind) {
      const queue = queued.get(kind);
      if (queue?.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => {
        if (!waiting.has(kind)) waiting.set(kind, []);
        waiting.get(kind).push(resolve);
      });
    },
    send: (kind, value) => send({ kind, value }),
    stream,
  };
}

export function socketMessages(socket) {
  const channel = messages(socket, (message) => socket.write(JSON.stringify(message) + '\n'));
  // #1739: A force-killed peer resets the connection on Windows; 'close' already reports the end.
  socket.on('error', () => undefined);
  const lines = createInterface({ input: socket });
  // readline re-emits its input's errors on itself, so it needs the same quiet handler
  lines.on('error', () => undefined);
  lines.on('line', (line) => channel.receive(JSON.parse(line)));
  return channel;
}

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
  const refuseJournal = folder === process.env.PUNCHLIST_FIXTURE_REFUSE_FOLDER;
  const holdBoot = process.env.PUNCHLIST_FIXTURE_HOLD_BOOT;
  if (refuseJournal || holdBoot) {
    const list = repo.list.bind(repo);
    repo.list = async (...args) => {
      if (args[0] === 'op') {
        if (refuseJournal) return fail({ kind: 'failed', message: 'Fixture candidate journal refused' });
        control.send('journal scan');
        await control.next('release boot');
      }
      return list(...args);
    };
  }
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
export async function storeRequest({ store }, [action, value]) {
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

async function caller() {
  const [, , connector, home] = process.argv;
  const channel = messages(process, (message) => process.send(message));
  process.on('message', (message) => channel.receive(message));
  const { connectOrStart } = await import(pathToFileURL(connector).href);
  const install = {
    home,
    platform: process.platform,
    places: () => ({ sharedPath: process.env.PUNCHLIST_FIXTURE_SHARED }),
    soffice: () => process.env.PUNCHLIST_FIXTURE_SOFFICE ?? process.execPath,
  };
  const connected = await connectOrStart(install, 'desktop');
  channel.send('bootstrap', connected.ok ? { ok: true, epoch: connected.value.epoch } : connected);
  if (!connected.ok) return process.disconnect();
  for (;;) {
    const { kind, value, id } = await channel.next('command');
    const connection = connected.value;
    let result;
    if (kind === 'catalog.describe') result = connection.catalog?.describe() ?? { ok: false };
    else if (kind === 'catalog.dispatch') result = connection.catalog.dispatch(value);
    else if (kind === 'catalog.confirm') result = connection.catalog.confirm(value.receipt, value.answer);
    else if (kind === 'catalog.close') result = connection.close();
    else if (kind === 'describe') result = connection.describe();
    else result = connection.call('fixture', 'store', [kind, value]);
    result = Promise.resolve(result);
    void result.then((answer) => channel.send(id, answer ?? null));
  }
}

if (process.argv[1] && path.basename(process.argv[1]) === 'hostLifecycleProcess.mjs') await caller();
