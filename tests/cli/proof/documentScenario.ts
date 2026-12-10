import { sameDocument } from '../../backend/documentReplies';

export const FIRST_REVISION = 'Credit Agreement v1.pdf';
export const SECOND_REVISION = 'Credit Agreement v2.pdf';
export const READ_REVISIONS = 'Read both credit agreement revisions.';

// Content IDs of the two PDFs written by the proof room fixture.
export const FIRST_REVISION_ID = 'doc_c835127ee53f7dce45629923';
export const SECOND_REVISION_ID = 'doc_179f50e1c949e3dfa4e8c997';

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
