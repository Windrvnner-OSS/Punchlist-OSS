/** Collapse runs of whitespace to one space, including at the edges. */
export const foldWhitespace = (text: string): string => text.replace(/\s+/g, ' ');

/** Collapse runs of whitespace and remove any edge spaces. */
export const oneLine = (text: string): string => foldWhitespace(text).trim();
