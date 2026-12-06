import type { Deal } from './model';

export const PARTIES_TOPIC = 'parties';

export function memoryText(deal: Pick<Deal, 'memory'>, topic: string): string {
  return deal.memory.find((entry) => entry.topic === topic)?.text ?? '';
}

/**
 * Keep separators separately so edits leave the rest of the topic untouched. A final separator ends a line
 * without creating another addressed line (#1739).
 */
export function memoryLines(text: string): string[] {
  const parts = text.split(/(\r\n|\n|\r)/);
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** Append after the last separator, or use that same separator if the last line is unterminated (#1739). */
export function appendMemoryLine(text: string, line: string): string {
  const parts = memoryLines(text);
  const needsSeparator = parts.length % 2 === 1;
  if (!needsSeparator) return text + line;
  return text + (parts.at(-2) ?? '\n') + line;
}
