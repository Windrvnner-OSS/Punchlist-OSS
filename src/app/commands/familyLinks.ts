import { z } from 'zod';
import { FamilyLink, familyLinkId } from '../../domain/familyLink';
import { DealId } from '../../domain/model';
import { fail, notFound, ok } from '../../domain/result';
import { define } from '../command';

const kind = 'familyLink' as const;
const fields = z.object({
  docId: FamilyLink.shape.docId.describe('The document the link belongs to'),
  mode: FamilyLink.shape.mode.describe('Whether the document is alone, in an automatic family, or explicitly linked'),
  family: FamilyLink.shape.family.describe('The family key of an explicitly linked document, otherwise null'),
  current: FamilyLink.shape.current.describe('Whether the document is the chosen current draft of its family'),
});

export type FamilyLinkFields = z.infer<typeof fields>;

export const autoLink = (docId: string, current = false): FamilyLinkFields => ({
  docId, mode: 'auto', family: null, current,
});

/** The family writers and their Undo each save one transaction (#1803). */
export const WriteFamilyLinks = define({
  name: 'WriteFamilyLinks',
  description: 'Save draft family links and their current choices in one transaction',
  confirms: false,
  input: z.object({
    dealId: DealId,
    links: z.array(fields).min(1).describe('The links to save, one per document'),
    basis: z.record(z.string(), z.number().int().nonnegative()).optional()
      .describe('The revision of each link record this change was planned from'),
  }),
  targets: (_state, { dealId, links }) => links.map(({ docId }) => familyLinkId(dealId, docId)),
  plan(state, { dealId, links, basis }, { at }) {
    if (!state.deals[dealId]) return fail(notFound('Deal not found', dealId));
    const previous: FamilyLinkFields[] = [];
    const added: { kind: typeof kind; id: string }[] = [];
    const upserts = links.map((link) => {
      const id = familyLinkId(dealId, link.docId);
      const current = state.familyLinks[id];
      previous.push(current ? fields.parse(current) : autoLink(link.docId));
      if (!current) added.push({ kind, id });
      return {
        kind, expectedRev: current?.rev ?? null,
        record: { ...link, dealId, id, rev: current?.rev ?? 0, createdAt: current?.createdAt ?? at, updatedAt: at },
      };
    });
    // The action read family membership before dispatch. Refuse stale writes after other changes, including new links.
    return ok({
      dealId, upserts, audit: [],
      ...(added.length ? { index: { dealId, add: added } } : {}),
      ...(basis ? {
        expects: Object.entries(basis).map(([id, rev]) => ({ kind, id, rev })),
        expectsMembers: { dealId, kind, ids: Object.keys(basis) },
        settledInput: { dealId, links },
      } : {}),
      inverse: { command: 'WriteFamilyLinks', input: { dealId, links: previous } },
      message: 'Draft family links updated',
    });
  },
});
