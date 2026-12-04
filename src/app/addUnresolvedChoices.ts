import { z } from 'zod';
import { keptDrafts } from './keptText';
import type { UnresolvedPreview } from './addUnresolved';
import { isApprovedLink, linkApproval, type ApprovedLinks, type UnresolvedLink } from './unresolvedLinks';

type Choices = { off: ReadonlySet<string>; linked: ApprovedLinks };

const id = z.string().min(1);
export const unresolvedChoicesInput = z.strictObject({
  off: z.array(id),
  linked: z.array(z.tuple([id, z.strictObject({ questionId: id, fingerprint: id })])),
});

type SavedChoices = z.infer<typeof unresolvedChoicesInput>;
let keptChoices: Map<string, SavedChoices> | undefined;
const choices = () => keptChoices ??= keptDrafts(
  'unresolved-choices', (value): value is SavedChoices => unresolvedChoicesInput.safeParse(value).success,
);

export function unresolvedChoices(dealId: string): Choices {
  const saved = choices().get(dealId);
  return { off: new Set(saved?.off), linked: new Map(saved?.linked) };
}

export const serializeUnresolvedChoices = ({ off, linked }: Choices): SavedChoices => ({
  off: [...off], linked: [...linked],
});

export function keepUnresolvedChoices(dealId: string, selected: Choices) {
  choices().set(dealId, serializeUnresolvedChoices(selected));
}

/** A successful Apply clears only the persisted choices it used. */
export function clearAppliedUnresolvedChoices(dealId: string) {
  const before = choices().get(dealId);
  return () => {
    if (choices().get(dealId) === before) choices().delete(dealId);
  };
}

export function pruneUnresolvedChoices(preview: UnresolvedPreview, selected: Choices): Choices {
  const linked = new Map(preview.links.filter((link) => isApprovedLink(link, selected.linked.get(link.point.key)))
    .map((link) => [link.point.key, linkApproval(link)]));
  return { off: selected.off, linked };
}

export function chooseUnresolvedLink(selected: Choices, link: UnresolvedLink, on: boolean): Choices {
  const linked = new Map(selected.linked);
  const off = new Set(selected.off);
  const key = link.point.key;
  if (on) linked.set(key, linkApproval(link));
  else {
    linked.delete(key);
    // Unticking a link leaves the new question unticked until the person checks it.
    off.add(key);
  }
  return { off, linked };
}

export function chooseUnresolvedDraft(selected: Choices, key: string, on: boolean): Choices {
  const linked = new Map(selected.linked);
  const off = new Set(selected.off);
  if (on) {
    off.delete(key);
    linked.delete(key);
  } else off.add(key);
  return { off, linked };
}
