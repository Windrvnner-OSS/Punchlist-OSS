/**
 * #2009: a batch writes only while its round is open. The round log is read again only when a model call has
 * answered since the last read, because the call is the wait in which another PC can end the round; a batch that
 * makes several calls reads once after each of them, and writes made between two answers cost no read.
 */
export function readAfterEachAnswer(read: () => Promise<void>, answers: () => number): () => Promise<void> {
  let readAt: number | undefined;
  let proof: Promise<void>;
  return () => {
    const now = answers();
    if (readAt !== now) {
      readAt = now;
      proof = Promise.resolve().then(read);
    }
    return proof;
  };
}
