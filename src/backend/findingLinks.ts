const findingLinkPattern = /\{([^{}|]+)\|([^{}]*)\}/g;

/** Finding links in model-written prose have the form {words|id}. */
export const findingLinksIn = (text: string) => text.matchAll(findingLinkPattern);

export const findingLinkIds = (text: string) => [...findingLinksIn(text)].map((match) => match[2]);

export const replaceFindingLinks = (text: string, replace: (words: string, id: string) => string) =>
  text.replace(findingLinkPattern, (_match, words: string, id: string) => replace(words, id));
