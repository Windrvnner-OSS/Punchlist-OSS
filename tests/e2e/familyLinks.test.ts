// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { CATALOG } from '../fixtures/catalogEntries';
import { Undo } from '../../src/app/commands/undo';
import { composeBackend } from '../../src/backend/compose';
import { docIdFor, type DocRecord } from '../../src/backend/documents';
import { documentJournal } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { familyFingerprint, familyViews } from '../../src/backend/familyRound';
import { cleanFamilyDecision } from '../../src/backend/familySettlement';
import { sha256 } from '../../src/domain/sha256';
import { StandInService } from '../../src/backend/service';
import { familyLinkId } from '../../src/domain/familyLink';
import { resultValue } from '../../src/domain/result';
import { createFolderRuntime, hostServices, type FolderRuntime } from '../../src/host/runtime';
import { clock, keepLines, pdf, put, tmp } from '../backend/docsKit';
import { isAgentAsk, isDescribeAsk, itemsIn } from '../backend/reviewKit';
import { processTimeout } from '../deadlines';
import { until } from './kit';

const roomName = 'Data Room';
const dealName = 'Project Collateral';
const original = 'Facility Draft.pdf';
const changed = 'Renegotiated Terms.pdf';
const stated = 'Execution Version';

function catalog(runtime: FolderRuntime, name: string, input: object) {
  const entry = name === 'Undo' ? Undo : CATALOG.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`${name} is missing from the catalog`);
  return runtime.accept(async () => resultValue(await (entry.kind === 'action'
    ? entry.run(runtime.store, input)
    : runtime.store.dispatch(entry, input))));
}

// Each room document reads differently, as real ones do; versions of one document read alike.
function describedAs(rel: string) {
  const stem = rel.replace(/\d{4}-\d{2}-\d{2}/, '').replace(/\W/g, '');
  return Array.from({ length: 8 }, (_, word) => `${stem}x${word}`).join(' ');
}

function record(folder: string, rel: string, indexed: boolean): DocRecord {
  const name = path.posix.basename(rel);
  const bytes = pdf(name === changed ? stated : rel);
  put(folder, rel, bytes);
  const hash = sha256(bytes);
  return {
    docId: docIdFor(hash), hash, folder, rel, name, size: bytes.length, pages: 1,
    ...(indexed ? { summary: describedAs(rel), keywords: [] } : {}),
  };
}

function fixtures(folder: string) {
  const families = Array.from({ length: 120 }, (_, index) => [1, 2].map((version) =>
    record(folder, `Collateral/Parcel ${index}/Facility ${index} 2026-01-0${version}.pdf`, true))).flat();
  const independent = Array.from({ length: 1_760 }, (_, index) =>
    record(folder, `Index/Parcel ${index}.pdf`, true));
  return {
    first: record(folder, `Focus/${original}`, false),
    second: record(folder, `Focus/${changed}`, false),
    families, independent,
  };
}

function mockModel(listings: string[]) {
  const model = new StandInService((call) => {
    if (isDescribeAsk(call)) {
      const reading = call.prompt.includes(changed) ? { version: { page: 1, quote: stated } } : {};
      return JSON.stringify({ summary: 'Facility terms.', keywords: ['facility'], ...reading });
    }
    if (!isAgentAsk(call)) return '{}';
    if (/^This is turn 1 of at most /m.test(call.prompt)) {
      return JSON.stringify({ tool: 'open_folder', folder: `${roomName}/Focus` });
    }
    listings.push(call.prompt);
    const items = itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap', need: 'Evidence of lender consent' }));
    return JSON.stringify({ items });
  }, 'Deal reviewer');
  // The stand-in supplies the full prompt on each turn, including the checklist items being answered.
  (model as { converse?: unknown }).converse = undefined;
  return model;
}

async function setup() {
  const root = tmp();
  const folder = path.join(root, roomName);
  const listings: string[] = [];
  const service = mockModel(listings);
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'), workPath: path.join(root, 'work'),
    label: 'Office', user: () => 'Deal reviewer', service,
    checklist: () => ({ broad: [{ id: 'consent', text: 'Confirm lender consent.' }], product: [], sector: [] }),
  });
  const runtime = createFolderRuntime(root, backend, { ...hostServices(backend), local: new MemoryLocal() });
  try {
    return await seedRoom(runtime, root, folder, listings);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

function seedFamilyOutcomes(root: string, installId: string, dealId: string) {
  const shared = nodeFolder(path.join(root, 'shared'));
  const local = nodeFolder(path.join(root, 'local'));
  const journal = documentJournal({ shared, local, installId, clock });
  const view = familyViews()(journal.read(dealId));
  for (const component of view.components) {
    const families = [cleanFamilyDecision(component.input.map((id) => [id]))];
    journal.appendFamily(dealId, {
      kind: 'family', input: component.input, fingerprint: familyFingerprint(component, []),
      families, comparisons: [], scores: [], checkedPairs: [], checkedMeaning: [], comparisonCandidates: [], gone: [],
    });
  }
}

async function seedRoom(runtime: FolderRuntime, root: string, folder: string, listings: string[]) {
  const { backend } = runtime;
  resultValue(await runtime.ready());
  const { first, second, families, independent } = fixtures(folder);
  const records = [first, second, ...families, ...independent];
  const folders = [{ path: folder, label: roomName, files: records.length, size: '' }];
  await catalog(runtime, 'CreateDeal', { name: dealName, folders });
  const dealId = Object.values(runtime.store.get().deals).find(({ name }) => name === dealName)!.id;
  const at = clock();
  keepLines(root, records.map((record) => ({ v: 1, at, pc: backend.installId, ...record })), dealId);
  seedFamilyOutcomes(root, backend.installId, dealId);
  const writes = families.slice(0, 150).map(({ docId }) => {
    const id = familyLinkId(dealId, docId);
    const data = {
      id, dealId, docId, mode: 'auto', family: null, current: false, rev: 0, createdAt: at, updatedAt: at,
    };
    return { kind: 'familyLink' as const, id, data, expectedRev: null };
  });
  const add = writes.map(({ kind, id }) => ({ kind, id }));
  resultValue(await backend.repo.transaction({ writes, index: { dealId, add } }));
  const listing = async () => {
    const before = listings.length;
    resultValue(await runtime.accept(() => backend.ai.checkAll!({ dealId, deep: true })));
    expect(listings.length).toBeGreaterThan(before);
    return listings.at(-1)!;
  };
  return { runtime, dealId, first, second, listing };
}

const task = 'links, unlinks and chooses the current draft, undoes each, and the agent listing follows';

it(task, async () => {
  const { runtime, dealId, first, second, listing } = await setup();
  try {
    const run = (name: string, input: object) => catalog(runtime, name, { deal: dealId, ...input });
    const link = () => run('LinkDocuments', { docs: [first.docId, second.docId] });
    const choose = () => run('SetCurrentDraft', { doc: second.docId });
    const undo = (opId: string) => catalog(runtime, 'Undo', { opId });

    const initial = await run('ListFamilies', {});
    expect(initial.total).toBe(120);
    expect((await run('ListDocuments', {})).total).toBe(2_002);
    // a draft's entry: its path is the line after the begin line whose code is its handle (#2020)
    const focused = (prompt: string) => {
      const lines = prompt.split('\n');
      return lines.filter((_, index) => [first.docId, second.docId]
        .some((docId) => lines[index - 1] === `BEGIN DOCUMENT TEXT ${docId}`));
    };
    expect(focused(await listing())).toEqual([]);

    const linked = await link();
    const page = await run('ListFamilies', {});
    expect(page.total).toBe(121);
    // Families are sorted by name. The 120 numbered Facility families sort before the linked Facility Draft.
    expect(page.families.every(({ mode }: { mode: string }) => mode === 'auto')).toBe(true);
    const linkedPage = await run('ListFamilies', { document: second.docId });
    expect(linkedPage.families).toContainEqual(expect.objectContaining({ mode: 'linked' }));
    // Opening Focus queues these drafts even if they were not on the ListFamilies page.
    expect(focused(await listing())).toHaveLength(2);
    await until('the focused draft to be described', async () => {
      const drafts = resultValue(await runtime.backend.docs.drafts(dealId, second.docId));
      return drafts.some((draft) => draft.docId === second.docId && draft.clues?.some((clue) => clue.text === stated));
    });
    const unchosen = await listing();
    expect(focused(unchosen)).toHaveLength(2);
    expect(unchosen).toContain(`Stated version (model reading, p. 1): ${stated}`);
    const lastPage = await run('ListFamilies', { page: page.pages });
    expect(lastPage.families).toContainEqual(expect.objectContaining({ mode: 'linked' }));
    await undo(linked.opId);
    expect(focused(await listing())).toEqual([]);

    await link();
    const current = await choose();
    const chosen = await listing();
    expect(chosen).toContain(`(family name)\n${changed}\nEND DOCUMENT TEXT`);
    expect(focused(chosen)).toContain(`${roomName}/Focus/${changed} (current chosen)`);
    expect(chosen).toContain(`Stated version (model reading, p. 1): ${stated}`);
    await undo(current.opId);
    const unchosenAgain = focused(await listing());
    expect(unchosenAgain).toHaveLength(2);
    expect(unchosenAgain.every((line) => !line.endsWith('(current chosen)'))).toBe(true);

    await choose();
    const unlinked = await run('UnlinkDocuments', { docs: [second.docId] });
    expect(focused(await listing())).toEqual([]);
    await undo(unlinked.opId);
    const restored = await listing();
    expect(focused(restored)).toHaveLength(2);
    expect(restored).toContain(`(family name)\n${changed}\nEND DOCUMENT TEXT`);
    expect(focused(restored)).toContain(`${roomName}/Focus/${changed} (current chosen)`);
    expect(restored).not.toContain('newest is');
  } finally {
    await runtime.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
