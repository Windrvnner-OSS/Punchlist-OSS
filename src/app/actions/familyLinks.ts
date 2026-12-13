import { z } from 'zod';
import { familyLinkId, type FamilyLink } from '../../domain/familyLink';
import { fail, notFound, ok, rejected, versionsOpen, type Result } from '../../domain/result';
import type { DocListing, DraftFamily, FamilyLinkProblem } from '../../ports';
import { defineAction } from '../action';
import { autoLink, WriteFamilyLinks, type FamilyLinkFields } from '../commands/familyLinks';
import { storedConflict } from '../state';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';
import { dealField } from './reads';

const docField = z.string().min(1).describe('A document id or exact path in the deal');
const docsInput = z.object({ deal: dealField, docs: z.array(docField).describe('The documents to change') });

type FamilySelection = {
  docs: string[];
  links: Map<string, FamilyLink>;
  memberships: Map<string, DraftFamily>;
  problems: Map<string, FamilyLinkProblem['reason']>;
};

function documentIds(references: string[], listed: DocListing[]): Result<string[]> {
  const byId = new Set(listed.map(({ docId }) => docId));
  const byPath = new Map<string, Set<string>>();
  const addPath = (docId: string, path: string) => {
    const ids = byPath.get(path) ?? new Set<string>();
    ids.add(docId);
    byPath.set(path, ids);
  };
  for (const { docId, folder, name } of listed) {
    addPath(docId, folder && folder !== '.' ? `${folder}/${name}` : name);
  }
  const selected = new Set<string>();
  for (const reference of references) {
    const matches = byId.has(reference) ? [reference] : [...(byPath.get(reference) ?? [])];
    if (!matches.length) return fail(notFound('Document not found', reference));
    if (matches.length > 1) {
      return fail({
        kind: 'rejected', reason: 'ambiguous',
        message: `More than one document matches ${reference}: ${matches.sort().join(', ')}`,
      });
    }
    selected.add(matches[0]);
  }
  return ok([...selected]);
}

type PlanLinks = (selection: FamilySelection) => Result<FamilyLinkFields[]>;

async function changeFamilies(store: Store, dealId: string, references: string[], plan: PlanLinks) {
  const ready = await loadedDeal(store, dealId);
  if (!ready.ok) return ready;
  const service = store.services.docs;
  if (!service.list || !service.families) return fail(rejected('The backend does not offer this'));

  const records = Object.values(store.get().familyLinks).filter((link) => link.dealId === dealId);
  const listed = await service.list(dealId);
  if (!listed.ok) return listed;
  const families = await service.families(dealId);
  if (!families.ok) return families;
  const memberships = new Map<string, DraftFamily>();
  for (const family of families.value.families) {
    for (const { docId, renditionIds } of family.drafts) {
      for (const id of renditionIds ?? [docId]) memberships.set(id, family);
    }
  }
  const docs = documentIds(references, listed.value);
  if (!docs.ok) return docs;
  const problems = new Map(families.value.problems.map(({ docId, reason }) => [docId, reason]));
  const conflict = docs.value.find((docId) => problems.get(docId) === 'conflict');
  if (conflict) {
    const recordId = familyLinkId(dealId, conflict);
    const open = store.get().familyLinkConflicts[recordId] ?? { id: recordId, versions: [] };
    return fail(versionsOpen(`Document ${conflict} has two link versions. Choose one first`, storedConflict(open)));
  }
  const links = new Map(records.map((record) => [record.docId, record]));
  const changes = plan({ docs: docs.value, links, memberships, problems });
  if (!changes.ok) return changes;
  const basis = Object.fromEntries(records.map(({ id, rev }) => [id, rev]));
  const written = await store.dispatch(WriteFamilyLinks, { dealId, links: changes.value, basis });
  return written.ok ? ok({ opId: written.value.opId, affected: written.value.affected }) : written;
}

const linked = (docId: string, family: string, current = false): FamilyLinkFields => ({
  docId, mode: 'linked', family, current,
});

function linkDocuments({ docs, links, memberships }: FamilySelection): Result<FamilyLinkFields[]> {
  if (docs.length < 2) return fail(rejected('Link at least two different documents'));
  const existing = new Set<DraftFamily>();
  for (const docId of docs) {
    const family = memberships.get(docId);
    if (family) existing.add(family);
  }
  if (existing.size > 1) {
    const names = [...existing].map(({ name }) => name).sort().join(', ');
    return fail(rejected(`The documents belong to different draft families: ${names}. Unlink them first`));
  }
  const member = docs.find((docId) => memberships.get(docId)?.mode === 'linked');
  const joined = member ? links.get(member)?.family : null;
  const family = joined ?? [...docs].sort()[0];
  const collision = joined ? undefined : occupiedFamily(family, docs, links, memberships);
  if (collision) return fail(rejected(`The draft family ${collision} still uses this link. Unlink its drafts first`));
  return ok(docs.map((docId) => {
    const earlier = links.get(docId);
    return linked(docId, family, keepsCurrent(earlier, joined));
  }));
}

/** #1803: A document keeps its chosen current flag when its family only becomes explicit, or stays the same family. */
function keepsCurrent(earlier: FamilyLinkFields | undefined, joined: string | null | undefined): boolean {
  if (!earlier?.current) return false;
  return joined ? earlier.mode === 'linked' && earlier.family === joined : earlier.mode === 'auto';
}

/** #1803: A family retains its key after the document that supplied it is unlinked. */
function occupiedFamily(
  key: string, docs: string[], links: FamilySelection['links'], memberships: FamilySelection['memberships'],
) {
  const selected = new Set(docs);
  const member = [...links.values()].find(({ docId, mode, family }) => {
    return mode === 'linked' && family === key && !selected.has(docId);
  });
  const shown = member && memberships.get(member.docId);
  return shown?.mode === 'linked' ? shown.name : member?.docId;
}

const noFamily = (docId: string) => fail(rejected(`Document ${docId} is not in a draft family`));

function unlinkDocuments({ docs, memberships }: FamilySelection): Result<FamilyLinkFields[]> {
  if (!docs.length) return fail(rejected('Choose at least one document to unlink'));
  const selected = new Set(docs);
  const families = new Set<DraftFamily>();
  const changes: FamilyLinkFields[] = [];
  for (const docId of docs) {
    const family = memberships.get(docId);
    if (!family) return noFamily(docId);
    if (family.mode === 'linked') families.add(family);
    changes.push({ docId, mode: 'alone', family: null, current: false });
  }
  for (const family of families) {
    const left = family.drafts.flatMap(({ docId, renditionIds }) => renditionIds ?? [docId])
      .filter((id) => !selected.has(id));
    if (left.length === 1) changes.push(autoLink(left[0]));
  }
  return ok(changes);
}

/** #1803: A linked family with competing current drafts falls back to automatic grouping until repaired. */
function linkedMembers(docId: string, { links, memberships, problems }: FamilySelection) {
  const link = links.get(docId);
  if (link?.mode !== 'linked' || link.family === null) return null;
  const family = memberships.get(docId);
  if (family?.mode === 'linked') {
    return { key: link.family, docs: family.drafts.flatMap(({ docId, renditionIds }) => renditionIds ?? [docId]) };
  }
  const competing = [...problems].flatMap(([member, problem]) => {
    const other = links.get(member);
    return problem === 'severalCurrent' && other?.mode === 'linked' && other.family === link.family ? [member] : [];
  });
  return competing.length ? { key: link.family, docs: [...new Set([docId, ...competing])] } : null;
}

function chooseCurrent(selection: FamilySelection): Result<FamilyLinkFields[]> {
  const { docs: [docId], memberships, links, problems } = selection;
  const manual = linkedMembers(docId, selection);
  if (manual) return ok(manual.docs.map((member) => linked(member, manual.key, member === docId)));
  const family = memberships.get(docId);
  if (!family) return noFamily(docId);
  const earlier = family.drafts.filter((draft) => {
    const link = links.get(draft.docId);
    return draft.docId !== docId && link?.mode === 'auto' && link.current && problems.get(draft.docId) !== 'conflict';
  });
  return ok([autoLink(docId, true), ...earlier.map((draft) => autoLink(draft.docId))]);
}

export const LinkDocuments = defineAction({
  name: 'LinkDocuments',
  description: 'Link at least two documents into one draft family',
  confirms: false,
  input: docsInput,
  run: (store, { deal, docs }) => changeFamilies(store, deal, docs, linkDocuments),
});

export const UnlinkDocuments = defineAction({
  name: 'UnlinkDocuments',
  description: 'Remove documents from their draft families',
  confirms: false,
  input: docsInput,
  run: (store, { deal, docs }) => changeFamilies(store, deal, docs, unlinkDocuments),
});

export const SetCurrentDraft = defineAction({
  name: 'SetCurrentDraft',
  description: 'Choose which document is current in its draft family',
  confirms: false,
  input: z.object({ deal: dealField, doc: docField }),
  run: (store, { deal, doc }) => changeFamilies(store, deal, [doc], chooseCurrent),
});
