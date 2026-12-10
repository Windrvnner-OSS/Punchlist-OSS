// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { CATALOG } from '../fixtures/catalogEntries';
import { hostedPolicy } from '../../src/app/catalogPolicy';
import { COMMANDS } from '../../src/app/commands/all';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { applyFamilyLinks } from '../../src/backend/familyLinks';
import { automaticFamilies } from '../../src/backend/families';
import { familyLinkId, type FamilyLink } from '../../src/domain/familyLink';
import { memberId } from '../../src/domain/model';
import { ok, resultValue, type Result } from '../../src/domain/result';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
import { fixture as hostFixture } from '../host/hostLifecycleHarness';
import { callHosted } from '../host/hostedCatalogCall';
import { emptyDeal, make, refusal } from './dealKit';
import { carry, pc, syncAll } from './pcs';

type Link = Pick<FamilyLink, 'docId' | 'mode' | 'family' | 'current'>;
type ActionName = 'LinkDocuments' | 'UnlinkDocuments' | 'SetCurrentDraft';
const kind = 'familyLink' as const;
const stores: Store[] = [];

const linked = (docId: string, family: string, current = false): Link => ({ docId, family, current, mode: 'linked' });
const auto = (docId: string, current = false): Link => ({ docId, current, mode: 'auto', family: null });
const alone = (docId: string): Link => ({ docId, mode: 'alone', family: null, current: false });
const numbered = (index: number) => `doc_${String(index).padStart(4, '0')}`;

const documents = [
  ...Array.from({ length: 1_820 }, (_, index) => ({
    docId: numbered(index),
    folder: 'Data Room',
    name: `Document ${index}.pdf`,
  })),
  ...Array.from({ length: 360 }, (_, index) => ({
    docId: `draft_${index}`,
    folder: 'Legal',
    name: `Agreement ${Math.floor(index / 3)} v${index % 3 + 1}.docx`,
  })),
  { docId: 'duplicate_a', folder: 'Diligence', name: 'Same.pdf' },
  { docId: 'duplicate_b', folder: 'Diligence', name: 'Same.pdf' },
];
const drafts = documents.map(({ docId, folder, name }, index) => {
  const draftIndex = index - 1_820;
  const first = draftIndex - draftIndex % 3;
  const same = Array.from({ length: 3 }, (_, offset) => first + offset)
    .filter((other) => other !== draftIndex).map((other) => `draft_${other}`);
  return {
    docId, path: `${folder}/${name}`,
    ...(draftIndex >= 0 && draftIndex < 360 ? { relations: { same, reason: 'Revision' } } : {}),
  };
});
const automatic = automaticFamilies(drafts);
const background = Array.from({ length: 150 }, (_, index) => alone(numbered(index)));

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
});

function action(name: ActionName) {
  const entry = CATALOG.find((entry) => entry.name === name);
  if (entry?.kind !== 'action') throw new Error(`${name} is missing from the action catalog`);
  return entry;
}

function run(store: Store, name: ActionName, deal: string, ...docs: string[]): Promise<Result<{ opId: string }>> {
  return action(name).run(store, name === 'SetCurrentDraft' ? { deal, doc: docs[0] } : { deal, docs });
}

async function seed(store: Store, dealId: string, links: Link[]) {
  const at = store.services.clock.now();
  const writes = [...background, ...links].map((link) => {
    const id = familyLinkId(dealId, link.docId);
    return { kind, id, expectedRev: null, data: { ...link, id, dealId, rev: 0, createdAt: at, updatedAt: at } };
  });
  const add = writes.map(({ id }) => ({ kind, id }));
  resultValue(await store.services.repo.transaction({ writes, index: { dealId, add } }));
}

function familyServices(store: Store, omit?: string) {
  const here = drafts.filter(({ docId }) => docId !== omit);
  return {
    list: async () => ok(documents.filter(({ docId }) => docId !== omit)),
    families: async (dealId: string) => {
      const listed = resultValue(await store.services.repo.list(kind, dealId));
      const links = listed.map((entry) => ({ link: entry.envelope.data as FamilyLink, inConflict: !!entry.conflict }));
      const { families, problems } = applyFamilyLinks(here, links);
      return ok({
        families: families.map(({ linked, name, drafts }) => ({
          name,
          mode: linked ? 'linked' as const : 'auto' as const,
          drafts: drafts.map((draft) => ({ ...draft, clues: [] })),
        })),
        problems,
      });
    },
    drafts: async (dealId: string, docId: string) => {
      const { families } = resultValue(await familyServices(store, omit).families(dealId));
      const family = families.find(({ drafts }) => drafts.some((draft) => draft.docId === docId));
      return ok((family?.drafts ?? []).map(({ docId, path, current }) => (
        { doc: path, docId, date: null, folder: '', current, clues: [] }
      )));
    },
  };
}

async function setup(...links: Link[]) {
  const made = make();
  const { store } = made;
  stores.push(store);
  const dealId = await emptyDeal(made);
  store.services.docs = { ...store.services.docs, ...familyServices(store) };
  expect(documents).toHaveLength(2_182);
  expect(automatic).toHaveLength(120);
  await seed(store, dealId, links);
  return { store, dealId };
}

function expectLink(store: Store, dealId: string, link: Link) {
  expect(store.get().familyLinks[familyLinkId(dealId, link.docId)]).toMatchObject(link);
}

function linkWrites(calls: Parameters<Store['services']['repo']['transaction']>[]) {
  return calls.map(([batch]) => batch.writes.filter((write) => write.kind === kind))
    .filter((writes) => writes.length > 0);
}

it('LinkDocuments writes one record per document and Undo restores the earlier state', async () => {
  const { store, dealId } = await setup(alone('draft_0'));
  const result = resultValue(await run(store, 'LinkDocuments', dealId, 'Legal/Agreement 0 v2.docx', 'draft_0'));
  expectLink(store, dealId, linked('draft_0', 'draft_0'));
  expectLink(store, dealId, linked('draft_1', 'draft_0'));
  expect(store.get().familyLinks[familyLinkId(dealId, 'draft_2')]).toBeUndefined();
  expect(Object.keys(store.get().familyLinks)).toHaveLength(152);
  resultValue(await store.undo(result.opId));
  expectLink(store, dealId, alone('draft_0'));
  expectLink(store, dealId, auto('draft_1'));
});

it('a document already opened shows its family afresh after a link write and after Undo', async () => {
  const { store, dealId } = await setup();
  const current = async () => {
    const drafts = resultValue(await store.services.docs.drafts(dealId, 'draft_0'));
    return drafts.filter(({ current }) => current).map(({ docId }) => docId);
  };
  expect(await current()).toEqual([]);
  const result = resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_1'));
  expect(await current()).toEqual(['draft_1']);
  resultValue(await store.undo(result.opId));
  expect(await current()).toEqual([]);
});

it('UnlinkDocuments takes a document out of an automatic family and Undo puts it back', async () => {
  const { store, dealId } = await setup(auto('draft_0', true));
  const result = resultValue(await run(store, 'UnlinkDocuments', dealId, 'draft_0'));
  expectLink(store, dealId, alone('draft_0'));
  const families = resultValue(await familyServices(store).families(dealId)).families;
  const remaining = families.find(({ name }) => name === 'Agreement 0 v2.docx / Agreement 0 v3.docx');
  expect(remaining?.drafts).toMatchObject([{ docId: 'draft_1' }, { docId: 'draft_2' }]);
  resultValue(await store.undo(result.opId));
  expectLink(store, dealId, auto('draft_0', true));
});

it('SetCurrentDraft on an automatic family writes one auto record', async () => {
  const { store, dealId } = await setup();
  const result = resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_359'));
  expectLink(store, dealId, auto('draft_359', true));
  expect(Object.keys(store.get().familyLinks)).toHaveLength(151);
  resultValue(await store.undo(result.opId));
  expectLink(store, dealId, auto('draft_359'));
});

it('SetCurrentDraft clears the earlier automatic choice without writing the other drafts', async () => {
  const { store, dealId } = await setup(auto('draft_0', true));
  resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_1'));
  expectLink(store, dealId, auto('draft_0'));
  expectLink(store, dealId, auto('draft_1', true));
  expect(store.get().familyLinks[familyLinkId(dealId, 'draft_2')]).toBeUndefined();
});

it('SetCurrentDraft moves the flag in a linked family in one transaction', async () => {
  const { store, dealId } = await setup(linked('draft_0', 'deal-agreement', true), linked('draft_1', 'deal-agreement'),
    linked('draft_2', 'deal-agreement'));
  const transaction = vi.spyOn(store.services.repo, 'transaction');
  const result = resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_2'));
  expect(linkWrites(transaction.mock.calls)).toEqual([expect.arrayContaining([
    expect.objectContaining({ data: expect.objectContaining(linked('draft_0', 'deal-agreement')) }),
    expect.objectContaining({ data: expect.objectContaining(linked('draft_1', 'deal-agreement')) }),
    expect.objectContaining({ data: expect.objectContaining(linked('draft_2', 'deal-agreement', true)) }),
  ])]);
  expect(linkWrites(transaction.mock.calls)[0]).toHaveLength(3);
  resultValue(await store.undo(result.opId));
  expectLink(store, dealId, linked('draft_0', 'deal-agreement', true));
  expectLink(store, dealId, linked('draft_2', 'deal-agreement'));
});

it('SetCurrentDraft repairs two stored current drafts when the linked family falls back', async () => {
  const { store, dealId } = await setup(
    linked('draft_0', 'selected', true), linked('draft_1', 'selected', true), linked('draft_4', 'selected'),
  );
  const families = familyServices(store).families;
  expect(resultValue(await families(dealId)).problems).toEqual([
    { docId: 'draft_0', reason: 'severalCurrent' },
    { docId: 'draft_1', reason: 'severalCurrent' },
  ]);
  resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_4'));
  expectLink(store, dealId, linked('draft_0', 'selected'));
  expectLink(store, dealId, linked('draft_1', 'selected'));
  expectLink(store, dealId, linked('draft_4', 'selected', true));
  expect(resultValue(await families(dealId)).problems).toEqual([]);
});

it('SetCurrentDraft leaves a link in a removed folder alone when repairing competing choices', async () => {
  const dormant = 'draft_7';
  const { store, dealId } = await setup(
    linked('draft_0', 'selected', true), linked('draft_1', 'selected', true), linked('draft_4', 'selected'),
    linked(dormant, 'selected', true),
  );
  store.services.docs = { ...store.services.docs, ...familyServices(store, dormant) };
  const transaction = vi.spyOn(store.services.repo, 'transaction');
  resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_4'));
  expectLink(store, dealId, linked(dormant, 'selected', true));
  expect(linkWrites(transaction.mock.calls)[0].map(({ id }) => id)).not.toContain(familyLinkId(dealId, dormant));
  const listed = resultValue(await store.services.docs.families!(dealId));
  expect(listed.problems).toEqual([]);
  expect(listed.families.find(({ mode }) => mode === 'linked')?.drafts.filter(({ current }) => current))
    .toMatchObject([{ docId: 'draft_4' }]);
});

it('refuses an unknown document, one document and an ambiguous path with a reason', async () => {
  const { store, dealId } = await setup();
  expect(refusal(await run(store, 'LinkDocuments', dealId, 'missing', 'draft_0'))).toMatchObject({
    kind: 'notFound', message: 'Document not found', recordId: 'missing',
  });
  for (const docs of [['draft_0'], ['draft_0', 'Legal/Agreement 0 v1.docx']]) {
    expect(refusal(await run(store, 'LinkDocuments', dealId, ...docs))).toMatchObject({
      kind: 'rejected', message: 'Link at least two different documents',
    });
  }
  expect(refusal(await run(store, 'LinkDocuments', dealId, 'Diligence/Same.pdf', 'draft_0'))).toEqual({
    kind: 'rejected', reason: 'ambiguous',
    message: 'More than one document matches Diligence/Same.pdf: duplicate_a, duplicate_b',
  });
});

it('joins listed documents to the one family that holds one of them and refuses two families', async () => {
  const { store, dealId } = await setup(
    linked('draft_0', 'first', true), linked('draft_1', 'first'),
    linked('draft_3', 'second'), linked('draft_4', 'second'),
  );
  resultValue(await run(store, 'LinkDocuments', dealId, numbered(1_810), 'draft_0'));
  expectLink(store, dealId, linked(numbered(1_810), 'first'));
  expectLink(store, dealId, linked('draft_0', 'first', true));
  expect(refusal(await run(store, 'LinkDocuments', dealId, 'draft_0', 'draft_3'))).toMatchObject({
    kind: 'rejected',
    message: expect.stringMatching(/Agreement 0 v1\.docx.*Agreement 1 v1\.docx.*[Uu]nlink/),
  });
});

it('LinkDocuments links only the listed members when starting from an automatic family', async () => {
  const { store, dealId } = await setup(auto('draft_1', true));
  resultValue(await run(store, 'LinkDocuments', dealId, 'draft_1', 'draft_0'));
  expectLink(store, dealId, linked('draft_0', 'draft_0'));
  expectLink(store, dealId, linked('draft_1', 'draft_0', true));
  expect(store.get().familyLinks[familyLinkId(dealId, 'draft_2')]).toBeUndefined();
});

it('LinkDocuments keeps the chosen current draft of an automatic family when its drafts are linked', async () => {
  const { store, dealId } = await setup();
  resultValue(await run(store, 'SetCurrentDraft', dealId, 'draft_1'));
  resultValue(await run(store, 'LinkDocuments', dealId, 'draft_0', 'draft_1', 'draft_2'));
  expectLink(store, dealId, linked('draft_1', 'draft_0', true));
  expectLink(store, dealId, linked('draft_0', 'draft_0'));
  expectLink(store, dealId, linked('draft_2', 'draft_0'));
});

it('LinkDocuments refuses documents from two automatic families and names both', async () => {
  const { store, dealId } = await setup();
  expect(refusal(await run(store, 'LinkDocuments', dealId, 'draft_0', 'draft_4'))).toMatchObject({
    kind: 'rejected', message: expect.stringMatching(/Agreement 0 v1.*Agreement 1 v1.*Unlink/),
  });
});

it('LinkDocuments leaves an existing family alone when its first draft is linked again', async () => {
  const key = numbered(1_810);
  const { store, dealId } = await setup(
    linked(key, key), linked('draft_1', key, true), linked('draft_2', key),
  );
  resultValue(await run(store, 'UnlinkDocuments', dealId, key));
  expect(refusal(await run(store, 'LinkDocuments', dealId, key, numbered(1_811)))).toMatchObject({
    kind: 'rejected', message: expect.stringMatching(/Agreement 0 v2\.docx.*Unlink/),
  });
  expectLink(store, dealId, alone(key));
  expectLink(store, dealId, linked('draft_1', key, true));
});

it('leaves a linked family with no chosen current when its current draft is unlinked', async () => {
  const { store, dealId } = await setup(linked('draft_0', 'first', true), linked('draft_1', 'first'),
    linked('draft_2', 'first'));
  resultValue(await run(store, 'UnlinkDocuments', dealId, 'draft_0'));
  expectLink(store, dealId, alone('draft_0'));
  expectLink(store, dealId, linked('draft_1', 'first'));
  expectLink(store, dealId, linked('draft_2', 'first'));
});

it('dissolves a linked family left with one draft', async () => {
  const { store, dealId } = await setup(linked('draft_0', 'first'), linked('draft_1', 'first', true));
  const result = resultValue(await run(store, 'UnlinkDocuments', dealId, 'draft_0'));
  expectLink(store, dealId, alone('draft_0'));
  expectLink(store, dealId, auto('draft_1'));
  resultValue(await store.undo(result.opId));
  expectLink(store, dealId, linked('draft_0', 'first'));
  expectLink(store, dealId, linked('draft_1', 'first', true));
});

it.each(['UnlinkDocuments', 'SetCurrentDraft'] as const)('refuses %s on a document with no family', async (name) => {
  const { store, dealId } = await setup();
  expect(refusal(await run(store, name, dealId, numbered(1_810)))).toMatchObject({
    kind: 'rejected', message: `Document ${numbered(1_810)} is not in a draft family`,
  });
});

it.each(['LinkDocuments', 'UnlinkDocuments', 'SetCurrentDraft'] as const)(
  'refuses %s when the backend cannot list draft families', async (name) => {
    const made = make();
    stores.push(made.store);
    const dealId = await emptyDeal(made);
    expect(refusal(await run(made.store, name, dealId, 'draft_0', 'draft_1'))).toEqual({
      kind: 'rejected', message: 'The backend does not offer this',
    });
  },
);

it("plans against the deal's stored links when called through the hosted catalog", async () => {
  const host = hostFixture();
  const backend = composeBackend(host.backendOptions(host.folder));
  const writer = new Store({ ...hostServices(backend), local: new MemoryLocal() });
  await writer.boot();
  resultValue(await writer.dispatch(CreateDeal, { name: 'Hosted', folders: [] }));
  const hostedDeal = Object.keys(writer.get().deals)[0];
  const member = memberId(hostedDeal, writer.get().user!.name);
  expect(writer.get().members[member]).toMatchObject({ on: true });
  await seed(writer, hostedDeal, [linked('draft_0', 'stored', true), linked('draft_1', 'stored')]);
  writer.dispose();
  const runtime = createFolderRuntime(host.folder, backend, { ...hostServices(backend), local: new MemoryLocal() });
  try {
    resultValue(await runtime.ready());
    runtime.store.services.docs = { ...runtime.store.services.docs, ...familyServices(runtime.store) };
    expect(runtime.store.get().dealLoad[hostedDeal]).not.toBe('loaded');
    expect(runtime.store.get().deals[hostedDeal]).toMatchObject({ name: 'Project Hosted' });
    expect(runtime.store.get().members[member]).toMatchObject({ on: true });
    resultValue(await runtime.accept(() => callHosted(runtime.store, {
      name: 'LinkDocuments',
      input: { deal: 'Project Hosted', docs: [numbered(1_810), 'draft_0'] },
    })));
    expectLink(runtime.store, hostedDeal, linked(numbered(1_810), 'stored'));
    expectLink(runtime.store, hostedDeal, linked('draft_0', 'stored', true));
  } finally {
    await runtime.close();
    host.clean();
  }
});

it('keeps WriteFamilyLinks private to the host', () => {
  expect(COMMANDS.some(({ name }) => name === 'WriteFamilyLinks')).toBe(true);
  expect(hostedPolicy('WriteFamilyLinks')).toBeUndefined();
});

async function twoPcs() {
  // Use the real repository sync path and an independent Store to write the newer revision.
  const first = pc('PC A', 'adoe');
  const second = pc('PC B', 'sroe');
  const { store } = first;
  stores.push(store, second.store);
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Shared deal', folders: [] }));
  const dealId = Object.keys(store.get().deals)[0];
  await seed(store, dealId, []);
  store.services.docs = { ...store.services.docs, ...familyServices(store) };
  second.store.services.docs = { ...second.store.services.docs, ...familyServices(second.store) };
  return { first, second, store, dealId };
}

async function shareDeal({ first, second, dealId }: Awaited<ReturnType<typeof twoPcs>>) {
  carry(first.shared, second.shared);
  resultValue(await second.repo.sync());
  await second.store.boot();
  expect(second.store.get().deals[dealId]).toMatchObject({ name: 'Project Shared deal' });
}

it('refuses Undo after another PC wrote one of the same links', async () => {
  const both = await twoPcs();
  const { first, second, store, dealId } = both;
  const result = resultValue(await run(store, 'LinkDocuments', dealId, 'draft_1', 'draft_0'));
  await shareDeal(both);
  resultValue(await run(second.store, 'SetCurrentDraft', dealId, 'draft_1'));
  await syncAll(first, second);
  expectLink(store, dealId, linked('draft_1', 'draft_0', true));
  expect(refusal(await store.undo(result.opId))).toMatchObject({
    kind: 'rejected',
    message: 'Not undone: “Write Family Links” still stands because '
      + '2 records in “Project Shared deal” changed since.',
  });
  expectLink(store, dealId, linked('draft_1', 'draft_0', true));
});

it('shows the drafts of an opened document afresh after another PC changes its family link', async () => {
  const both = await twoPcs();
  const { first, second, store, dealId } = both;
  await shareDeal(both);
  const before = resultValue(await store.services.docs.drafts(dealId, 'draft_0'));
  expect(before.some(({ current }) => current)).toBe(false);
  resultValue(await run(second.store, 'SetCurrentDraft', dealId, 'draft_1'));
  await syncAll(first, second);
  const after = resultValue(await store.services.docs.drafts(dealId, 'draft_0'));
  expect(after.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['draft_1']);
});
