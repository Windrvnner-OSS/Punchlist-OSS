import type { DocumentRelations } from '../../src/backend/documents';

export function documentDescription(summary: string, keywords: string[] = []) {
  return { summary, keywords, version: null, date: null };
}

export function sameDocument(...same: string[]): DocumentRelations {
  return { same, reason: 'Revisions of the same document.' };
}

export function unrelatedDocumentReply(): DocumentRelations {
  return { same: [], reason: 'The documents are unrelated.' };
}

/** Script the reads that make an ordinary PDF eligible as a main source under decision #434. */
export function ordinaryDocumentReply(
  prompt: string, keywords: string[] = [], summary?: string, relate?: (prompt: string) => DocumentRelations | undefined,
) {
  const name = /^Describe the document (.*)\.\n/.exec(prompt)?.[1];
  if (name !== undefined) {
    return documentDescription(summary ?? `This is ${name}.`, keywords);
  }
  if (prompt.startsWith('Judge document relations.')) {
    const relation = relate?.(prompt);
    return relation ? { ...relation, comparison: relation.comparison ?? null }
      : { ...unrelatedDocumentReply(), comparison: null };
  }
  return undefined;
}
