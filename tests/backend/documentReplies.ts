/** Script the reads that make an ordinary PDF eligible as a main source under decision #434. */
export function ordinaryDocumentReply(prompt: string, keywords: string[] = [], summary?: string) {
  const name = /^Describe the document (.*)\.\n/.exec(prompt)?.[1];
  if (name !== undefined) {
    return { summary: summary ?? `This is ${name}.`, keywords, version: null, date: null };
  }
  if (prompt.startsWith('Judge document relations.')) {
    return { same: [], comparison: null, reason: 'The documents are unrelated.' };
  }
  return undefined;
}
