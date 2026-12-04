import { z } from 'zod';
import type { FamilyLink } from '../../domain/familyLink';
import { fail, notFound, ok, rejected, versionsOpen, type Result } from '../../domain/result';
import type { DocListing, DraftFamily, FamilyLinkProblem } from '../../ports';
import { defineAction } from '../action';
import { WriteFamilyLinks, type FamilyLinkFields } from '../commands/familyLinks';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';
import { dealField, resolveDeal } from './reads';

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

async function changeFamilies(store: Store, dealName: string, references: string[], plan: PlanLinks) {
  const deal = resolveDeal(store, dealName);
  if (!deal.ok) return deal;
  const dealId = deal.value.id;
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
    for (const { docId } of family.drafts) memberships.set(docId, family);
  }
  const docs = documentIds(references, listed.value);
  if (!docs.ok) return docs;
  const problems = new Map(families.value.problems.map(({ docId, reason }) => [docId, reason]));
  const conflict = docs.value.find((docId) => problems.get(docId) === 'conflict');
  if (conflict) return fail(versionsOpen(`Document ${conflict} has two link versions. Choose one first`));
  const links = new Map(records.map((record) => [record.docId, record]));
  const changes = plan({ docs: docs.value, links, memberships, problems });
  if (!changes.ok) return changes;
  const basis = Object.fromEntries(records.map(({ id, rev }) => [id, rev]));
  const written = await store.dispatch(WriteFamilyLinks, { dealId, links: changes.value, basis });
  return written.ok ? ok({ opId: written.value.opId }) : written;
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
    const current = earlier?.mode === 'linked' && earlier.family === joined && earlier.current;
    return linked(docId, family, current);
  }));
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

export const LinkDocuments = defineAction({
  name: 'LinkDocuments',
  description: 'Link at least two documents into one draft family',
  confirms: false,
  input: docsInput,
  run: (store, { deal, docs }) => changeFamilies(store, deal, docs, linkDocuments),
});
