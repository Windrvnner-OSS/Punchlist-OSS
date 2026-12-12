export function documentDescription(summary: string, keywords: string[] = []) {
  return { summary, keywords, version: null, date: null };
}

export function ordinaryDocumentReply(
  prompt: string, keywords: string[] = [], summary?: string,
) {
  const name = /^Describe the document (.*)\.\n/.exec(prompt)?.[1];
  if (name !== undefined) {
    return documentDescription(summary ?? `This is ${name}.`, keywords);
  }
  return undefined;
}
