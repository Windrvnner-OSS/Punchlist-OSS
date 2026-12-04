// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import type { Store } from '../../src/app/store';
import { applyFamilyLinks } from '../../src/backend/familyLinks';
import { automaticFamilies } from '../../src/backend/families';
import { familyLinkId, type FamilyLink } from '../../src/domain/familyLink';
import { ok, resultValue, type Result } from '../../src/domain/result';
import { emptyDeal, make } from './dealKit';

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
const drafts = documents.map(({ docId, folder, name }) => ({ docId, path: `${folder}/${name}` }));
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
      const { families, problems } = applyFamilyLinks(omit ? automaticFamilies(here) : automatic, here, links);
      return ok({
        families: families.map(({ linked, name, drafts }) => ({
          name,
          mode: linked ? 'linked' as const : 'auto' as const,
          drafts: drafts.map((draft) => ({ ...draft, clues: [] })),
        })),
        problems,
      });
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

it('UnlinkDocuments takes a document out of an automatic family and Undo puts it back', async () => {
  const { store, dealId } = await setup(auto('draft_0', true));
  const result = resultValue(await run(store, 'UnlinkDocuments', dealId, 'draft_0'));
  expectLink(store, dealId, alone('draft_0'));
  const families = familyServices(store).families;
  expect(resultValue(await families(dealId)).families.find(({ name }) => name === 'agreement 0')?.drafts)
    .toMatchObject([{ docId: 'draft_1' }, { docId: 'draft_2' }]);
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
