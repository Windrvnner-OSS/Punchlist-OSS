import { hashBytes } from '../../../src/backend/verifiedDocumentBytes';
import { docIdFor } from '../../../src/domain/documentId';
import { sameDocument } from '../../backend/documentReplies';
import { pdf } from '../../e2e/kit';

export const FIRST_REVISION = 'Credit Agreement v1.pdf';
export const SECOND_REVISION = 'Credit Agreement v2.pdf';
export const READ_REVISIONS = 'Read both credit agreement revisions.';

export const FIRST_REVISION_BYTES = pdf('credit agreement draft one', 2);
export const SECOND_REVISION_BYTES = pdf('credit agreement draft two', 2);
export const FIRST_REVISION_ID = docIdFor(hashBytes(FIRST_REVISION_BYTES));
export const SECOND_REVISION_ID = docIdFor(hashBytes(SECOND_REVISION_BYTES));

const revisionPeers = new Map([
  [FIRST_REVISION_ID, SECOND_REVISION_ID],
  [SECOND_REVISION_ID, FIRST_REVISION_ID],
]);

function evidenceIds(block: string) {
  return [...block.matchAll(/^BEGIN DOCUMENT TEXT (doc_\w+)\n.*\nEND DOCUMENT TEXT \1$/gm)]
    .map((match) => match[1]);
}

export function proofRelations(prompt: string) {
  const [subjectBlock, candidateBlock] = prompt.split('\nSubject:\n')[1]?.split('\n\nCandidates:\n') ?? [];
  if (!subjectBlock || !candidateBlock) return undefined;
  const [subject] = evidenceIds(subjectBlock);
  const peer = revisionPeers.get(subject);
  return peer && evidenceIds(candidateBlock).includes(peer) ? sameDocument(peer) : undefined;
}
