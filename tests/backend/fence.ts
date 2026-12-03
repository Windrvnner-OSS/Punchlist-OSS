import { expect } from 'vitest';

/** the fence a prompt puts around text it holds as data (#1709): the same code opens and closes it */
export const fencedPattern = (pattern: string) =>
  new RegExp(`BEGIN DOCUMENT TEXT (\\S+)\\n${pattern}\\nEND DOCUMENT TEXT \\1(?=\\n|$)`);
export const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** the pattern of exactly `text` inside a fence */
export const fenced = (text: string) => fencedPattern(escaped(text));

/** The expected block is present and its evidence occurs nowhere outside complete fences. */
export function expectFencedEvidence(prompt: string, evidence: string, block = evidence): void {
  expect(prompt).toMatch(fenced(block));
  const complete = new RegExp(fencedPattern('[\\s\\S]*?').source, 'g');
  expect(prompt.replace(complete, '')).not.toContain(evidence);
}
