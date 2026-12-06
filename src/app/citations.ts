import { docKey, type Finding } from '../domain/model';

/** Whether the document is among the finding's sources: the same document, not merely the same name. */
export const inSources = (finding: Pick<Finding, 'sources'>, docId: string) =>
  finding.sources.some((source) => docKey(source) === docId);

/**
 * Whether a file attached or sent under a finding can be added to its sources: it has finished attaching and is not
 * among them already.
 */
export function canAddToSources<F extends Pick<Finding, 'sources'>>(
  finding: F | null | undefined,
  file: { doc?: string; docId?: string; state?: 'pending' | 'done' },
): finding is F {
  if (!finding || file.state === 'pending' || !file.doc || !file.docId) return false;
  return !inSources(finding, file.docId);
}
