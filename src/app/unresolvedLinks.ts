import type { Question } from '../domain/model';
import type { Unresolved } from './state';

export type UnresolvedLink = { point: Unresolved; q: Question };
export type LinkApproval = { questionId: string; fingerprint: string };
export type ApprovedLinks = ReadonlyMap<string, LinkApproval>;

export const unresolvedPointFingerprint = (point: Unresolved) => JSON.stringify([
  point.key, point.kind, point.what, point.need, point.workstream, point.itemId, point.findingId,
]);

/** The recommendation's inputs, kept with the exact question and point a person chose (#88). */
export const linkApproval = ({ point, q }: UnresolvedLink): LinkApproval => ({
  questionId: q.id,
  fingerprint: JSON.stringify([unresolvedPointFingerprint(point), q.text]),
});

export function isApprovedLink(link: UnresolvedLink, approved: LinkApproval | undefined): boolean {
  return approved?.questionId === link.q.id && approved.fingerprint === linkApproval(link).fingerprint;
}

/**
 * Whether the model may offer a question to link a gap or finding to. Any question in the log can repeat one, whatever
 * its status or response; only a question already linked elsewhere or in two versions cannot be taken. This is the one
 * rule, for the search, the preview, the approval and the write (#1961).
 */
export function canLinkUnresolved(q: Question, conflicted: boolean): boolean {
  return !!q.text.trim() && !q.linkedItem && !q.linkedFinding && !conflicted;
}
