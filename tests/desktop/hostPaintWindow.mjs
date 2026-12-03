import { createHostChanges } from '../../src/app/hostChanges';
import { projectHostView } from '../../src/app/hostView';
import { applyViewChange, composeState, createHostReplica } from '../../src/shell/hostReplica';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const mark = (stage, value) => performance.mark(`view:${stage}:${value}`);

function projectedStore(authority, onDelivery) {
  const publisher = createHostChanges(authority, 'paint');
  let missing = false;
  const attachment = publisher.attachView((change) => {
    const serialized = JSON.stringify(change);
    const value = onDelivery(change, serialized);
    if (missing && value) {
      missing = false;
      return;
    }
    if (value) mark('receipt', value);
    if (applyViewChange(replica, JSON.parse(serialized)) !== 'applied') {
      throw new Error('The paint replica missed a publication.');
    }
  });
  const replica = createHostReplica(JSON.parse(JSON.stringify(attachment.snapshot)));
  let lastLocal;
  let lastSnapshot;
  let composed;
  const get = () => {
    const local = authority.get();
    const { snapshot } = replica;
    if (local !== lastLocal || snapshot !== lastSnapshot) {
      composed = composeState(replica, local);
      lastLocal = local;
      lastSnapshot = snapshot;
    }
    return composed;
  };
  const store = new Proxy(authority, {
    get(target, key) {
      if (key === 'get') return get;
      if (key === 'subscribe') {
        return (listener, options) => target.subscribe(() => listener(get()), options);
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store, suppress: () => { missing = true; } };
}

function portfolio(authority, dealId, at) {
  const questions = portfolioQuestions().slice(0, 2000).map((text, index) => ({
    id: authority.services.ids.next('q'), dealId, text, n: index + 1, createdAt: at, updatedAt: at, rev: 1,
  }));
  const findings = Array.from({ length: 120 }, (_, index) => ({
    id: authority.services.ids.next('f'), dealId, title: `Portfolio review ${index + 1}`, workstream: 'Finance',
    origin: 'human', raisedAt: at, createdAt: at, updatedAt: at, rev: 1,
    sources: [{ doc: 'Portfolio review.pdf', loc: `p. ${index + 1}`, docId: 'portfolio-review' }],
  }));
  return [
    ...questions.map((data) => ({ kind: 'question', id: data.id, data, expectedRev: null })),
    ...findings.map((data) => ({ kind: 'finding', id: data.id, data, expectedRev: null })),
  ];
}

async function seed(authority) {
  const created = await authority.dispatch(authority.commandNamed('CreateDeal'), {
    name: 'Portfolio paint', folders: [],
  });
  if (!created.ok) throw new Error(created.error.message);
  const [dealId] = Object.keys(authority.get().deals);
  const writes = portfolio(authority, dealId, authority.services.clock.now());
  const result = await authority.services.repo.transaction({
    writes, index: { dealId, add: writes.map(({ kind, id }) => ({ kind, id })) },
  });
  if (!result.ok) throw new Error(result.error.message);
}

function update(authority, id, text) {
  const previous = authority.get();
  const current = previous.questions[id];
  authority.set({ ...previous, questions: { ...previous.questions, [id]: { ...current, text } } });
}

async function peerResponse(authority, id, response) {
  const write = authority.get().questions[id];
  const result = await authority.services.repo.transaction({
    writes: [{ kind: 'question', id, data: { ...write, response }, expectedRev: write.rev }],
  });
  if (!result.ok) throw new Error(result.error.message);
  await authority.reloadRecord('question', id);
}

/** #1739: The adapter shares the fixture authority and runs the shell's startup workflow once. */
export function paintWindow(authority, mode) {
  let target;
  let seen;
  let held = false;
  let editorWrites = 0;
  const payloads = {};
  authority.subscribe((state) => {
    const question = state.questions[target];
    const value = question?.text;
    if (!value?.startsWith('MMMM') || value === seen) return;
    seen = value;
    mark('publish', value);
    if (mode === 'baseline') {
      mark('receipt', value);
      payloads[value] = new TextEncoder().encode(JSON.stringify(question)).byteLength;
    }
  });
  const adapter = mode === 'candidate' ? projectedStore(authority, (change, serialized) => {
    const value = change.buckets.questions?.upserts[target]?.text;
    if (!value || value !== seen) return;
    payloads[value] = new TextEncoder().encode(serialized).byteLength;
    return value;
  }) : { store: authority };
  const dispatch = authority.dispatch.bind(authority);
  authority.dispatch = (command, input, options) => {
    if (command.name === 'SetResponse') editorWrites++;
    return dispatch(command, input, options);
  };
  window.paintFieldTimer = (run, milliseconds) => held ? null : setTimeout(run, milliseconds);
  window.paint = {
    seed: () => seed(authority),
    target: (id) => { target = id; },
    project: () => projectHostView(authority.get()).buckets,
    hold: (value) => { held = value; },
    editorWrites: () => editorWrites,
    response: (id) => authority.get().questions[id].response,
    peerResponse: (id, value) => peerResponse(authority, id, value),
    update: (value) => update(authority, target, value),
    suppress: adapter.suppress,
    payloads: () => payloads,
  };
  return adapter.store;
}
