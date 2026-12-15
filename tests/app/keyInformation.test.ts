import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import * as memory from '../../src/domain/dealMemory';
import { fail, ok } from '../../src/domain/result';
import { memRepo } from '../adapters/memRepo';
import { LOOKUP_NOTES } from '../../src/app/keyInformationStatus';
import { emptyDeal, make } from './dealKit';
import { waitForStep } from '../deadlines';

vi.setConfig(processDeadlines('testTimeout'));

const sources = [{ doc: 'Agreement.pdf', docId: 'doc_agreement', loc: 'p. 12', quoteConfirmed: true as const }];
const parties = [
  { role: 'Sponsor', name: 'Áster', sources },
  { role: 'Sponsor', name: 'Aster Fund', sources },
  { role: 'Sponsor', name: 'ASTER FUND', sources },
  { role: 'Counterparty', name: 'North-West: Holdings—LLC', sources },
  { role: 'Target', name: 'Fabrikam', sources },
  { role: 'Target', name: 'Uncited', sources: [], reason: 'No verified source' },
];
const financing = { action: 'add' as const, heading: 'Financing', text: 'A credit facility.\n' };
const reply = { sent: 1, parties, operations: [financing] };
const savedDetails = '## Financing\nA credit facility.\n';
const notAdded = 'Not added: Target: Uncited: No verified source';
const docs = { list: async () => ok([{ name: sources[0].doc, docId: sources[0].docId, folder: '' }]) };

it('parses only party bullets, leaving name punctuation and spacing alone', () => {
  expect(memory).toHaveProperty('parseParty', expect.any(Function));
  expect(memory.parseParty('Personal notes: not a party')).toBeUndefined();
  expect(memory.parseParty('- Sponsor:  North-West: Holdings—LLC — a note'))
    .toEqual({ role: 'Sponsor', name: ' North-West: Holdings—LLC' });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

async function fixture(keyInformation: (input: never) => Promise<unknown>) {
  const made = make({ ai: { keyInformation }, docs });
  const dealId = await emptyDeal(made);
  const session = createCatalogSession(made.store);
  const lookup = () => session.dispatch({ name: 'LookUpKeyInformation', input: { dealId } });
  const edit = (input: Record<string, unknown>) => made.store.dispatch(EditDeal, { dealId, ...input });
  const deal = () => made.store.get().deals[dealId];
  const applied = () => Object.values(made.store.get().ops).find(
    (op) => op.command === 'ApplyKeyInformation' && op.inverse,
  );
  return { ...made, dealId, session, lookup, edit, deal, applied };
}

it('keeps edits and adds only sourced new parties and details in one Undo', async (test) => {
  const reading = deferred<void>();
  const finish = deferred<ReturnType<typeof ok<typeof reply>>>();
  const f = await fixture(() => {
    reading.resolve();
    return finish.promise;
  });
  test.onTestFinished(() => f.session.dispose());
  const lookup = f.lookup();
  const endedEarly = lookup.then(() => { throw new Error('Lookup never started its read'); });
  await waitForStep(Promise.race([reading.promise, endedEarly]), 'the key information read to start');
  const original = [
    { topic: 'parties', text: 'Notes  \r\n- sponsor: Aster — typed by hand' },
    { topic: 'details', text: 'Original notes  ' },
  ];
  expect(await f.edit({ memory: original })).toMatchObject({ ok: true });
  finish.resolve(ok(reply));
  expect(await lookup).toMatchObject({ ok: true, value: { data: reply } });
  expect(f.deal()).toMatchObject({ counterparty: 'North-West: Holdings—LLC', target: 'Fabrikam' });
  expect(f.deal().memory).toEqual([
    { topic: 'parties', text: original[0].text + '\r\n- Sponsor: Aster Fund — Agreement.pdf, p. 12'
      + '\r\n- Counterparty: North-West: Holdings—LLC — Agreement.pdf, p. 12'
      + '\r\n- Target: Fabrikam — Agreement.pdf, p. 12' },
    { topic: 'details', text: 'Original notes  \n' + savedDetails },
  ]);
  const applied = f.applied();
  expect(applied).toBeDefined();
  expect(await f.store.undo(applied!.id)).toMatchObject({ ok: true });
  expect(f.deal()).toMatchObject({ memory: original, counterparty: '', target: '' });
  expect(f.deal().keyInfoAt).not.toBe('');
});

it('keeps the reasons a party was not added in the lookup status, not in the memory text', async (test) => {
  const f = await fixture(async () => ok(reply));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal().keyInfoError).toBe(LOOKUP_NOTES + notAdded);
  expect(memory.memoryText(f.deal(), 'details')).toBe(savedDetails);
});

it('refuses lookup Undo after the deal has changed', async (test) => {
  const f = await fixture(async () => ok(reply));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(await f.edit({ target: 'A person’s target' })).toMatchObject({ ok: true });
  expect(await f.store.undo(f.applied()!.id)).toMatchObject({ ok: false });
  expect(f.deal().target).toBe('A person’s target');
});

it('reports an empty data room without setting the marker', async (test) => {
  const empty = { sent: 0, parties: [], operations: [] };
  const read = vi.fn(async () => ok(empty));
  const f = await fixture(read);
  test.onTestFinished(() => f.session.dispose());
  f.store.services.docs.list = async () => ok([]);
  const { rev } = f.deal();
  expect(await f.lookup()).toMatchObject({
    ok: true, value: { data: { ...empty, message: 'No documents to look up' } },
  });
  expect(f.deal()).toMatchObject({ rev, keyInfoAt: '', memory: [] });
  expect(read).not.toHaveBeenCalled();
});

it('keeps the failure reason without setting the marker and lets a person retry', async (test) => {
  const read = vi.fn<() => Promise<unknown>>()
    .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Model did not answer' }))
    .mockResolvedValueOnce(ok(reply));
  const f = await fixture(read);
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: false, error: { message: 'Model did not answer' } });
  expect(f.deal()).toMatchObject({ keyInfoAt: '', keyInfoError: 'Model did not answer' });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal().keyInfoAt).not.toBe('');
  expect(f.deal().keyInfoError).toBe(LOOKUP_NOTES + notAdded);
});

it('does not revise the deal for another lookup with the same saved failure', async (test) => {
  const f = await fixture(async () => fail({ kind: 'failed', message: 'Model did not answer' }));
  test.onTestFinished(() => f.session.dispose());
  const failed = { ok: false, error: { message: 'Model did not answer' } };
  expect(await f.lookup()).toMatchObject(failed);
  const { rev } = f.deal();
  expect(f.deal().keyInfoError).toBe('Model did not answer');
  expect(await f.lookup()).toMatchObject(failed);
  expect(f.deal().rev).toBe(rev);
});

it('replans the reply over a peer edit that reached the shared folder during the read', async (test) => {
  const reading = deferred<void>();
  const finish = deferred<ReturnType<typeof ok<typeof reply>>>();
  const f = await fixture(() => {
    reading.resolve();
    return finish.promise;
  });
  test.onTestFinished(() => f.session.dispose());
  const lookup = f.lookup();
  const endedEarly = lookup.then(() => { throw new Error('Lookup never started its read'); });
  await waitForStep(Promise.race([reading.promise, endedEarly]), 'the key information read to start');
  const peer = make({ repo: memRepo(undefined, { shared: f.repo.shared, label: 'Other PC' }) });
  await peer.store.boot();
  const memory = [{ topic: 'details', text: 'Peer notes' }];
  try {
    expect(await peer.store.dispatch(EditDeal, { dealId: f.dealId, memory })).toMatchObject({ ok: true });
  } finally {
    finish.resolve(ok(reply));
  }
  expect(await lookup).toMatchObject({ ok: true });
  expect(f.deal().memory).toContainEqual({
    topic: 'details', text: 'Peer notes\n' + savedDetails,
  });
});

it('lets two PCs read before either applies, but only one writes the reply', async (test) => {
  const bothReading = deferred<void>();
  const finish = deferred<ReturnType<typeof ok<typeof reply>>>();
  const read = vi.fn(() => {
    if (read.mock.calls.length === 2) bothReading.resolve();
    return finish.promise;
  });
  const f = await fixture(read);
  test.onTestFinished(() => f.session.dispose());
  const rev = f.deal().rev;
  const repo = memRepo(undefined, { shared: f.repo.shared, label: 'Other PC' });
  const peer = make({ ai: { keyInformation: read }, docs, repo });
  await peer.store.boot();
  const session = createCatalogSession(peer.store);
  test.onTestFinished(() => session.dispose());
  const first = f.lookup();
  const second = session.dispatch({ name: 'LookUpKeyInformation', input: { dealId: f.dealId } });
  try {
    await waitForStep(Promise.race([bothReading.promise, first, second]), 'both key information reads or a result');
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    finish.resolve(ok(reply));
    await Promise.all([first, second]);
  }
  await f.store.loadDeal(f.dealId, { recordsOnly: true });
  expect(f.deal().rev).toBe(rev + 1);
  expect(memory.memoryText(f.deal(), 'parties').match(/^- Sponsor: Áster /gm)).toHaveLength(1);
});

it('keeps the base usable when the read opens no documents', async (test) => {
  const f = await fixture(async () => ok({ sent: 0, parties: [], operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  const { rev } = f.deal();
  expect(await f.lookup()).toMatchObject({ ok: true, value: { data: { sent: 0 } } });
  expect(f.deal().rev).toBe(rev);
  expect(await f.session.dispatch({
    name: 'EditMemory', input: { dealId: f.dealId, topic: 'details', text: 'Manual edit' }, base: rev,
  })).toMatchObject({ ok: true });
});

it('does not compare a deal revision when the completed read opened no documents', async (test) => {
  const reading = deferred<void>();
  const finish = deferred<ReturnType<typeof ok<{ sent: number; parties: []; operations: [] }>>>();
  const f = await fixture(() => {
    reading.resolve();
    return finish.promise;
  });
  test.onTestFinished(() => f.session.dispose());
  const lookup = f.lookup();
  await waitForStep(reading.promise, 'the key information read to start');
  const repo = f.store.services.repo;
  const transact = repo.transaction.bind(repo);
  repo.transaction = async (tx) => {
    if (!tx.writes.length && tx.expects?.some(({ id }) => id === f.dealId)) {
      return fail({ kind: 'conflict', message: 'This deal changed elsewhere' });
    }
    return transact(tx);
  };
  finish.resolve(ok({ sent: 0, parties: [], operations: [] }));
  expect(await lookup).toMatchObject({ ok: true, value: { data: { sent: 0 } } });
});

it('matches all party bullet markers by role and name regardless of the citation', async (test) => {
  const parties = [{ role: 'Sponsor', name: 'Aster', sources }, { role: 'Buyer', name: 'North: West', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  const original = '* Sponsor: Aster — Agreement.pdf, p. 2\n+ Buyer: North: West — a note';
  expect(await f.edit({ memory: [{ topic: 'parties', text: original }] })).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'parties')).toBe(original);
});

it('explains ambiguous party separators instead of appending misparsed lines', async (test) => {
  const proposals = [
    { role: 'Lender: Agent', name: 'Bank', sources },
    { role: 'Sponsor', name: 'North — West', sources },
    { role: 'Sponsor', name: 'Trailing —', sources },
  ];
  let loc = 'p. 12';
  const f = await fixture(async () => ok({
    sent: 1, operations: [], parties: proposals.map((party) => ({ ...party, sources: [{ ...sources[0], loc }] })),
  }));
  test.onTestFinished(() => f.session.dispose());
  await f.lookup();
  loc = 'p. 14';
  await f.lookup();
  expect(memory.memoryText(f.deal(), 'parties')).toBe('');
  const status = f.deal().keyInfoError;
  expect(status).toContain('Not added: Lender: Agent: Bank: The role cannot contain ": "');
  expect(status).toContain('Not added: Sponsor: North — West: The name cannot contain " — "');
  expect(status).toContain('Not added: Sponsor: Trailing —:');
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
});

it('updates a section in place from the sections it is shown and never repeats it', async (test) => {
  const seen: unknown[] = [];
  let operations: unknown[] = [financing];
  const f = await fixture(async (input: unknown) => {
    seen.push(input);
    return ok({ sent: 1, parties: [], operations });
  });
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  operations = [{ action: 'replace', heading: 'Financing', shown: 'A credit facility.\n', text: 'A term loan.' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(seen[1]).toEqual({
    dealId: f.dealId, shown: [{ handle: 's1', heading: 'Financing', text: 'A credit facility.\n' }],
  });
  operations = [{ action: 'rename', heading: 'Financing', shown: 'A term loan.\n', newHeading: 'Debt' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('## Debt\nA term loan.\n');
  operations = [{ action: 'remove', heading: 'Debt', shown: 'A term loan.\n' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
});

it('refuses a section a person changed after it was read, names it, and applies the other operations', async (test) => {
  const f = await fixture(async () => ok({
    sent: 1, parties: [],
    operations: [
      { action: 'replace', heading: 'Financing', shown: 'A credit facility.\n', text: 'Overwrite' },
      { action: 'add', heading: 'Timeline', text: 'Signing in June.\n' },
    ],
  }));
  test.onTestFinished(() => f.session.dispose());
  const edited = '## Financing\nEdited by hand\n';
  expect(await f.edit({ memory: [{ topic: 'details', text: edited }] })).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe(`${edited}## Timeline\nSigning in June.\n`);
  expect(f.deal().keyInfoError).toContain('Section "Financing" changed since it was read');
});

it('refuses model text that holds a section heading line and keeps the rest', async (test) => {
  const f = await fixture(async () => ok({
    sent: 1, parties: [],
    operations: [
      { action: 'add', heading: 'Bad', text: 'x\n## Sneaky\n' },
      { action: 'add', heading: 'Good', text: 'y\n' },
    ],
  }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('## Good\ny\n');
  expect(f.deal().keyInfoError).toContain('cannot hold a line that starts with "## "');
});

it('keeps 40 sections the same size over ten lookups and returns them with one Undo', async (test) => {
  const body = `${'x'.repeat(2000)}\n`;
  const f = await fixture(async (input: unknown) => {
    const { shown } = input as { shown: { heading: string; text: string }[] };
    const held = new Map(shown.map((section) => [section.heading, section.text]));
    const operations = Array.from({ length: 40 }, (_unused, n) => {
      const heading = `Section ${n}`;
      return held.has(heading)
        ? { action: 'replace', heading, shown: held.get(heading), text: body }
        : { action: 'add', heading, text: body };
    });
    return ok({ sent: 1, parties: [], operations });
  });
  test.onTestFinished(() => f.session.dispose());
  const sizes: number[] = [];
  for (let run = 0; run < 10; run++) {
    expect(await f.lookup()).toMatchObject({ ok: true });
    sizes.push(memory.memoryText(f.deal(), 'details').length);
  }
  expect(new Set(sizes).size).toBe(1);
  expect(f.deal().keyInfoError).toBe('');
  expect(await f.store.undo(f.applied()!.id)).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
});

it('does not revise the deal when later successful lookups add nothing', async (test) => {
  const f = await fixture(async () => ok({ sent: 1, parties: [], operations: [financing] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  const { rev, keyInfoAt } = f.deal();
  expect(keyInfoAt).not.toBe('');
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await f.lookup()).toMatchObject({ ok: true });
    expect(f.deal()).toMatchObject({ rev, keyInfoAt });
  }
});

it('does not repeat the section when the same parties are now listed', async (test) => {
  const f = await fixture(async () => ok(reply));
  test.onTestFinished(() => f.session.dispose());
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(await f.lookup()).toMatchObject({ ok: true });
  }
  expect(memory.memoryText(f.deal(), 'details')).toBe(savedDetails);
});

it('clears a local save failure when a successful retry adds nothing', async (test) => {
  const add = [{ action: 'add', heading: 'Notes', text: 'Original reply\n' }];
  let operations: unknown[] = add;
  const f = await fixture(async () => ok({ sent: 1, parties: [], operations }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  const { rev } = f.deal();
  const repo = f.store.services.repo;
  const transact = repo.transaction.bind(repo);
  repo.transaction = (tx) => tx.writes.some((write) => write.kind === 'deal')
    ? Promise.resolve(fail({ kind: 'conflict', message: 'The deal changed during the apply' }))
    : transact(tx);
  const status = () => f.session.dispatch({ name: 'DealStatus', input: { deal: f.dealId } });
  operations = [{ action: 'replace', heading: 'Notes', shown: 'Original reply\n', text: 'Changed reply' }];
  expect(await f.lookup()).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(await status()).toMatchObject({
    ok: true, value: { data: { keyInformationError: 'Key information lookup failed: Could not save the lookup: '
      + 'The deal changed during the apply' } },
  });
  repo.transaction = transact;
  operations = add;
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(await status()).toMatchObject({ ok: true, value: { data: { keyInformationError: null } } });
  expect(f.deal().rev).toBe(rev);
});

it('writes no details when the reply has no operations', async (test) => {
  const f = await fixture(async () => ok({ sent: 1, parties: [], operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal().memory).toEqual([]);
  expect(f.deal().keyInfoAt).not.toBe('');
});

it.for([true, false])('shows the reason when apply retries run out (can save status: %s)', async (canSave, test) => {
  const f = await fixture(async () => ok(reply));
  test.onTestFinished(() => f.session.dispose());
  const repo = f.store.services.repo;
  const transact = repo.transaction.bind(repo);
  let refused = 0;
  repo.transaction = async (tx) => {
    const dealWrite = tx.writes.find((write) => write.kind === 'deal');
    const data = dealWrite?.data as Pick<ReturnType<typeof f.deal>, 'keyInfoAt'> | undefined;
    if (dealWrite && (!canSave || data?.keyInfoAt)) {
      refused++;
      return fail({ kind: 'conflict', message: 'The deal changed during the apply' });
    }
    return transact(tx);
  };
  expect(await f.lookup()).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(refused).toBeGreaterThan(1);
  expect(await f.session.dispatch({ name: 'DealStatus', input: { deal: f.dealId } })).toMatchObject({
    ok: true,
    value: { data: {
      keyInformationError: 'Key information not looked up: Could not save the lookup: '
        + 'The deal changed during the apply',
    } },
  });
});

const lineOf = (f: { deal: () => Parameters<typeof memory.memoryText>[0] }) => memory.memoryText(f.deal(), 'parties');

it('keeps every role of a party on its one line and cites the new role', async (test) => {
  const parties = [{ role: 'Buyer', name: 'ASTER fund', sources }, { role: 'Sponsor', name: 'Aster Fund', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.edit({ memory: [{ topic: 'parties', text: '- Sponsor: Áster Fund — Facility.pdf, p. 1' }] }))
    .toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe('- Sponsor / Buyer: Áster Fund — Facility.pdf, p. 1; Agreement.pdf, p. 12');
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe('- Sponsor / Buyer: Áster Fund — Facility.pdf, p. 1; Agreement.pdf, p. 12');
});

it('gives a new party named under several roles in one reply a single line', async (test) => {
  const parties = ['Seller', 'Sponsor', 'seller'].map((role) => ({ role, name: 'Rowan Holdings', sources }));
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe('- Seller / Sponsor: Rowan Holdings — Agreement.pdf, p. 12');
});

it('lists 300 parties once each over repeated lookups with varying roles', async (test) => {
  const roles = ['Seller', 'Sponsor', 'Guarantor'];
  const names = Array.from({ length: 300 }, (_, index) => `Party ${index} Holdings`);
  const proposals = (round: number) => names.flatMap((name, index) => roles.map((_role, roleIndex) => ({
    role: roles[(roleIndex + round) % roles.length],
    name: index % 2 ? name.toUpperCase() : name,
    sources,
  })));
  let round = 0;
  const f = await fixture(async () => ok({ sent: 1, parties: proposals(round++), operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  for (let again = 0; again < 3; again += 1) expect(await f.lookup()).toMatchObject({ ok: true });
  const lines = memory.memoryLines(lineOf(f)).map(memory.parseParty).filter((party) => party !== undefined);
  expect(lines).toHaveLength(300);
  expect(new Set(lines.map((party) => party.name.toLowerCase())).size).toBe(300);
  expect(lines.every((party) => memory.partyRoles(party.role).length === 3)).toBe(true);
});

it('fills the target field from a Target role added to a listed party', async (test) => {
  const parties = [{ role: 'Target', name: 'Acme Ltd', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.edit({ memory: [{ topic: 'parties', text: '- Borrower: Acme Ltd — Facility.pdf, p. 1' }] }))
    .toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal().target).toBe('Acme Ltd');
  expect(lineOf(f)).toBe('- Borrower / Target: Acme Ltd — Facility.pdf, p. 1; Agreement.pdf, p. 12');
});

it('adds a role to a hand-written line whose role holds a dash, and ignores empty roles', async (test) => {
  const parties = [{ role: 'Buyer / ', name: 'Acme', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.edit({ memory: [{ topic: 'parties', text: '- Lead — co: Acme' }] })).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe('- Lead — co / Buyer: Acme — Agreement.pdf, p. 12');
  expect(memory.partyRoles('Sponsor / ')).toEqual(['Sponsor']);
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe('- Lead — co / Buyer: Acme — Agreement.pdf, p. 12');
});

it('does not refill a cleared target when the added role is not Target', async (test) => {
  const parties = [{ role: 'Target / Buyer', name: 'Acme', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  const cleared = { memory: [{ topic: 'parties', text: '- Target: Acme' }], target: '' };
  expect(await f.edit(cleared)).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal().target).toBe('');
});

it('fills both header fields from a party that holds both roles', async (test) => {
  const parties = [{ role: 'Counterparty / Target', name: 'Acme', sources }];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(f.deal()).toMatchObject({ counterparty: 'Acme', target: 'Acme' });
});

it('keeps a new citation that is only a prefix of one already on the line', () => {
  const line = '- Sponsor: Acme Ltd — Agreement.pdf, p. 12';
  expect(memory.withPartyRole(line, 'Buyer', 'Agreement.pdf, p. 1'))
    .toBe('- Sponsor / Buyer: Acme Ltd — Agreement.pdf, p. 12; Agreement.pdf, p. 1');
  expect(memory.withPartyRole(line, 'Buyer', 'Agreement.pdf, p. 12'))
    .toBe('- Sponsor / Buyer: Acme Ltd — Agreement.pdf, p. 12');
});

it('records a refusal for an unsourced new role of a listed party, but not for a role it already has', async (test) => {
  const parties = [
    { role: 'Target', name: 'Acme Ltd', sources: [], reason: 'No verified source was found.' },
    { role: 'sponsor', name: 'Acme Ltd', sources: [], reason: 'No verified source was found.' },
  ];
  const f = await fixture(async () => ok({ sent: 1, parties, operations: [] }));
  test.onTestFinished(() => f.session.dispose());
  const original = '- Sponsor: Acme Ltd';
  expect(await f.edit({ memory: [{ topic: 'parties', text: original }] })).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(lineOf(f)).toBe(original);
  const status = f.deal().keyInfoError;
  expect(status).toContain('Not added: Target: Acme Ltd: No verified source was found.');
  expect(status).not.toContain('Not added: sponsor');
});

it('keeps a whole new citation even when a name holds the citation delimiter', () => {
  const line = '- Sponsor: Acme Ltd — Corporate; Facility.pdf, p. 1';
  expect(memory.withPartyRole(line, 'Buyer', 'Corporate; Purchase.pdf, p. 2'))
    .toBe('- Sponsor / Buyer: Acme Ltd — Corporate; Facility.pdf, p. 1; Corporate; Purchase.pdf, p. 2');
  const repeated = '- Sponsor: Acme Ltd — A.pdf, p. 1; B.pdf, p. 2';
  expect(memory.withPartyRole(repeated, 'Buyer', 'B.pdf, p. 2'))
    .toBe('- Sponsor / Buyer: Acme Ltd — A.pdf, p. 1; B.pdf, p. 2');
  expect(memory.withPartyRole(repeated, 'Buyer', 'A.pdf, p. 1; B.pdf, p. 2'))
    .toBe('- Sponsor / Buyer: Acme Ltd — A.pdf, p. 1; B.pdf, p. 2');
});

it('keeps what the service said when a key information lookup fails', async (test) => {
  const cause = 'claude (m): HTTP 400: prompt is too long';
  const f = await fixture(async () => fail({ kind: 'failed', message: 'The documents could not be read', cause }));
  test.onTestFinished(() => f.session.dispose());
  const message = expect.stringContaining(cause);
  expect(await f.lookup()).toMatchObject({ ok: false, error: { message, cause } });
});
