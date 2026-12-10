import { sameDocument } from '../../backend/documentReplies';

export const FIRST_REVISION = 'Credit Agreement v1.pdf';
export const SECOND_REVISION = 'Credit Agreement v2.pdf';
export const READ_REVISIONS = 'Read both credit agreement revisions.';

function evidence(block: string) {
  return [...block.matchAll(/^BEGIN DOCUMENT TEXT (doc_\w+)\n(.*)\nEND DOCUMENT TEXT \1$/gm)]
    .map((match) => {
      const row = JSON.parse(match[2]) as { places: { name: string }[] };
      return { id: match[1], name: row.places[0]?.name };
    });
}

/** Name-keyed model stand-in for the known proof pair, using IDs from the current batch. */
export function proofRelations(prompt: string) {
  const [subjectBlock, candidateBlock] = prompt.split('\nSubject:\n')[1]?.split('\n\nCandidates:\n') ?? [];
  if (!subjectBlock || !candidateBlock) return undefined;
  const [subject] = evidence(subjectBlock);
  const peerName = subject?.name === FIRST_REVISION ? SECOND_REVISION
    : subject?.name === SECOND_REVISION ? FIRST_REVISION : undefined;
  if (!peerName) return undefined;
  const peer = evidence(candidateBlock).find(({ name }) => name === peerName);
  return peer ? sameDocument(peer.id) : undefined;
}
