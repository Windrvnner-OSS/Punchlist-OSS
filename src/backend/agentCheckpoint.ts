import { noted } from '../ports/errorNotes';
import type { AgentRun } from './agentRun';
import { isKind, chained } from '../domain/errors';
import { estimateTokens } from './agentBudget';
import type { AgentKit } from './agentKit';
import type { Entry } from './agentLedger';
import { asData, withDataRule } from './documentData';
import { readJson } from './lenient';
import { partSize } from './parts';
import { promptIdsIn } from './recordIds';
import { prepareSources } from './presentSources';

export type Checkpoint = { covers: number; index: string; prose: string };

const SYSTEM = 'Summarize the supplied research. Keep the objective, what was found, and what remains unknown. '
  + 'Use only identifiers in the supplied text. Return a JSON object with a nonempty summary string.';

const systemTokens = () => estimateTokens(withDataRule({ prompt: '', system: SYSTEM }).system);

type Summarize = (text: string) => Promise<string>;

/** `system` and `kind` default to the research summary; a chat's own summary (chatSummary.ts) names its own */
export function modelSummary(
  kit: Pick<AgentKit, 'askJson'>, model: string, shown: ReadonlySet<string>,
  preparation = prepareSources([]), system = SYSTEM, kind = 'chat compaction',
): Summarize {
  return async (prompt) => {
    const why: { error?: Error } = {};
    const reply = await kit.askJson({
      kind, model, system, prompt, preparation, why,
      unusable: (text) => {
        const summary = readJson(text, ['summary'])?.summary;
        if (typeof summary !== 'string' || !summary.trim()) return 'The summary was empty or not JSON.';
        return promptIdsIn(summary).some((id) => !shown.has(id)) ? 'It names an unshown identifier.' : false;
      },
    }, ['summary'], '{"summary":"..."}');
    const summary = reply?.summary;
    if (typeof summary === 'string' && summary.trim()) return summary;
    throw chained(`No usable summary from ${model}`, why.error ?? new Error('The summary was empty.'));
  };
}

export async function summarizePart(
  text: string, limit: number, summarize: Summarize, overhead = systemTokens(),
): Promise<string> {
  const prompt = asData(text);
  if (estimateTokens(prompt) + overhead <= limit) {
    try {
      return await summarize(prompt);
    } catch (error) {
      if (!isKind(error, 'toolong') || text.length < 2) throw error;
      noted(error, 'splitting a summary request');
    }
  }
  // never inside a surrogate pair: a half of one is not a character the model could read
  const half = Math.floor(text.length / 2);
  const middle = half > 0 && text.charCodeAt(half) >= 0xdc00 && text.charCodeAt(half) <= 0xdfff ? half - 1 : half;
  if (!middle) throw new Error('The summary request cannot fit within the input limit.');
  const left = await summarizePart(text.slice(0, middle), limit, summarize, overhead);
  const right = await summarizePart(text.slice(middle), limit, summarize, overhead);
  return `${left}\n${right}`;
}

export async function buildCheckpoint(
  entries: readonly Entry[], previous: Checkpoint | undefined, limit: number, summarize: Summarize,
): Promise<Checkpoint> {
  const newest = entries.slice(previous?.covers ?? 0);
  if (!newest.length && previous) return previous;
  const texts = newest.filter(({ pinned }) => !pinned).map(({ text }) => text);
  const input = [previous?.prose, ...texts].filter(Boolean).join('\n\n');
  const prose = texts.length
    ? await fitSummary(await summarizeEntries(texts, previous?.prose, limit, summarize), input, limit, summarize)
    : previous?.prose ?? '';
  const index = [
    previous?.index,
    ...newest.map(({ call, chars }) => `${call} (${chars} characters)`),
  ].filter(Boolean).join('\n');
  return { covers: entries.length, index, prose };
}

async function summarizeEntries(
  texts: string[], earlier: string | undefined, limit: number, summarize: Summarize,
): Promise<string> {
  const overhead = systemTokens() + estimateTokens(asData(earlier ?? ''));
  const size = partSize({
    cap: texts.length, out: 1, outLimit: Infinity, inLimit: limit - overhead,
    in: texts.reduce((total, value) => total + estimateTokens(value), 0) / Math.max(1, texts.length),
  });
  const summaries: string[] = [];
  for (let offset = 0; offset < texts.length; offset += size) {
    const part = texts.slice(offset, offset + size);
    const input = [offset === 0 ? earlier : undefined, ...part].filter(Boolean).join('\n\n');
    summaries.push(await summarizePart(input, limit, summarize));
  }
  return summaries.join('\n');
}

async function fitSummary(
  prose: string, input: string, limit: number, summarize: Summarize,
): Promise<string> {
  const fits = (text: string) => estimateTokens(asData(text)) + systemTokens() <= limit;
  if (fits(prose)) return prose;
  if (estimateTokens(prose) < estimateTokens(input)) {
    const revised = await summarizePart(prose, limit, summarize);
    if (fits(revised)) return revised;
  }
  throw new Error('The summary did not shrink enough to fit within the input limit.');
}

/** Keep the newest result and all pinned results when replacing the older prefix. */
export async function compactResearch(
  run: AgentRun,
  budget: number,
  fixed: number,
  inputLimit: number,
  mode: 'budget' | 'half' | 'all' = 'budget',
): Promise<Checkpoint> {
  const { ledger, kit, question } = run;
  const entries = ledger.entries;
  const start = ledger.checkpoint?.covers ?? 0;
  const limit = entries.length - 1;
  const required = requiredTokens(entries, fixed);
  if (required > inputLimit || start >= limit) {
    throw new Error(`The request and required research cannot fit within the input limit for ${question.model}.`);
  }
  const end = checkpointEnd(entries, start, required, budget, mode);
  const tier = await kit.summaryTier?.() ?? { model: question.model, limit: inputLimit };
  const shown = new Set([
    ...run.opened.map((doc) => run.idOf(doc)),
    ...run.gone.map(({ dealId, docId }) => run.idOf({ dealId, rec: { docId } })),
    ...run.questionsShown,
    ...run.keptListedHandles() ?? [],
  ]);
  const preparation = prepareSources([]);
  run.prepareTurn(preparation, (doc) => run.docLine(doc));
  const summarize = modelSummary(kit, tier.model, shown, preparation);
  return buildCheckpoint(entries.slice(0, end), ledger.checkpoint, tier.limit, summarize)
    .catch((error: unknown) => { throw chained(`Cannot compact research with ${tier.model}`, error); });
}

/** Count the newest result and every older pinned result once. */
function requiredTokens(entries: readonly Entry[], fixed: number): number {
  const reserve = estimateTokens(entries.at(-1)?.text ?? '');
  const pinned = entries.slice(0, -1).filter((entry) => entry.pinned);
  return fixed + reserve + pinned.reduce((total, entry) => total + estimateTokens(entry.text), 0);
}

function checkpointEnd(
  entries: readonly Entry[], start: number, required: number, budget: number, mode: 'budget' | 'half' | 'all',
): number {
  const limit = entries.length - 1;
  if (mode === 'all') return limit;
  if (mode === 'half') return Math.ceil((start + limit) / 2);
  let accounted = required;
  for (let index = limit - 1; index >= start; index--) {
    const entry = entries[index];
    if (!entry.pinned) accounted += estimateTokens(entry.text);
    if (accounted >= budget) return index + 1;
  }
  return start + 1;
}
