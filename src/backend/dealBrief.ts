/** A large deal brief reads findings in parts, then combines their briefs. */
import { findingLinkIds } from './findingLinks';
import { asData } from './documentData';
import { highlightsPrompt } from './fencedPrompts';
import { tokensOf } from './limits';
import { inParts, partSize } from './parts';
import { unreadBecause } from './aiFailure';

type Findings = Parameters<typeof highlightsPrompt>[0];
type Ask = (prompt: string, shown: string[]) => Promise<string[]>;

export async function briefInParts(open: Findings, inputLimit: number, ask: Ask): Promise<string[]> {
  const whole = highlightsPrompt(open);
  if (tokensOf(whole) <= inputLimit) return ask(whole, open.map(({ id }) => id));
  const size = partSize({ cap: open.length, out: 0, outLimit: Infinity,
    in: Math.ceil(tokensOf(whole) / open.length), inLimit: inputLimit });
  const done = await inParts(open, size, async (part) => {
    const paragraphs = await ask(highlightsPrompt(part), part.map(({ id }) => id));
    if (!paragraphs.length) throw unreadBecause('The brief reply had no paragraphs.');
    const got = new Map(part.map((_, index) => [index, paragraphs]));
    return { got };
  });
  if (done.stopped !== undefined) throw done.stopped;
  return combineBriefs([...new Set(done.got.values())], inputLimit, ask);
}

function combinePrompt(parts: string[][]): string {
  return 'Combine these partial deal briefs into two short paragraphs about what matters most and why. '
    + 'Keep finding links as {words|its id} where they support the combined brief. Never write an id elsewhere.\n'
    + `${asData(parts.map((part) => part.join('\n\n')).join('\n\n'))}\n`
    + 'Reply as JSON: {"paragraphs": ["…", "…"]}';
}

async function combineBriefs(parts: string[][], inputLimit: number, ask: Ask): Promise<string[]> {
  if (parts.length < 2) return parts[0] ?? [];
  const all = combinePrompt(parts);
  if (tokensOf(all) <= inputLimit) return combineAsk(parts, all, ask);
  const size = partSize({ cap: parts.length, out: 0, outLimit: Infinity,
    in: Math.ceil(tokensOf(all) / parts.length), inLimit: inputLimit });
  const done = await inParts(parts, size, async (batch) => {
    if (batch.length === 1) return { got: new Map([[0, batch[0]]]) };
    const combined = await combineAsk(batch, combinePrompt(batch), ask);
    if (!combined.length) throw unreadBecause('The combined brief reply had no paragraphs.');
    return { got: new Map(batch.map((_, index) => [index, combined])) };
  });
  if (done.stopped !== undefined) throw done.stopped;
  const combined = [...new Set(done.got.values())];
  if (combined.length >= parts.length) return combined.flat();
  return combineBriefs(combined, inputLimit, ask);
}

function combineAsk(parts: string[][], prompt: string, ask: Ask) {
  const shown = new Set(parts.flat(1).flatMap(findingLinkIds));
  return ask(prompt, [...shown]);
}
