// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { disk, memRepo, type Disk } from '../adapters/memRepo';
import { claudeTestService } from './claudeTestService';
import { openAiService } from '../../src/backend/openai';
import type { StandInService } from '../../src/backend/service';
import { fakeApi } from './claudeStandIn';
import { fakeServer } from './openaiStandIn';
import {
  affectsShown, checkLines, clock, deal, finding, isAffectsAsk, itemsIn, recordsIn, Mem, OK, setup, val,
  type Call,
} from './reviewKit';
import {
  arrivals, assetAt, assets, base, evidence, findings, items, keywordArrival, keywords, risks, targetArrivals,
} from './arrivalEvidenceKit';

const findingTitle = (index: number) => `${assetAt(index)}: ${risks[Math.floor(index / assets.length) % risks.length]}`;

function firstPair(call: Call) {
  const targets = affectsShown({ prompt: call.shared ?? call.prompt });
  const [arrival] = affectsShown(call).docs;
  return `${[...targets.findings, ...targets.items][0]} ${arrival}`;
}

/** Send the scripted screening replies through each real connector's in-memory wire stand-in. */
function screeningWire(svc: StandInService, cached: boolean): string[] {
  const wire: string[] = [];
  const complete = svc.complete.bind(svc);
  svc.complete = async (input, report, recordPromptChars) => {
    if (!isAffectsAsk(input)) return complete(input, report, recordPromptChars);
    const index = wire.push('') - 1;
    const text = await complete(input);
    if (cached) {
      const api = fakeApi([{ text }]);
      const service = claudeTestService(api, { maxRetries: undefined });
      return service.complete(input, report, recordPromptChars);
    }
    const api = fakeServer({ replies: [{ text, knownUsage: true }] });
    const service = openAiService({ base: 'https://models.example/v1', key: 'test', fetch: api.fetch, models: {
      fast: 'small-model', standard: 'mid-model', thorough: 'large-model',
    } });
    const answer = await service.complete(input, report, recordPromptChars);
    wire[index] = api.sent[0].body.input[0].content.at(-1).text;
    return answer;
  };
  return wire;
}

type Folders = { shared: Mem; repoDisk: Disk };

/**
 * One app over the 2,000-item checklist. Without `from` it settles the checklist and saves the findings; with `from`
 * it starts again on a copy of those folders, so the 2,000-item first pass is not repeated.
 */
function start(affects: (call: Call, attempt: number) => unknown, from?: Folders) {
  const shared = from?.shared.copy() ?? new Mem();
  const repoDisk = from ? { shared: from.repoDisk.shared.copy(), local: from.repoDisk.local.copy() } : disk();
  const repo = memRepo(clock, repoDisk);
  const result = setup((call) => ({ items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })) }),
    { d1: [base] }, {
      shared, installId: 'pc', repo,
      checklist: () => ({ broad: items, product: [], sector: [] }),
      affects, verify: () => ({ stands: false }),
    });
  result.svc.inputLimit = () => 200_000;
  result.svc.outputLimit = () => 48_000;
  return { result, shared, repoDisk };
}

/** The deal after its first pass and its 105 findings: the starting point every affects test copies. */
async function settledDeal(): Promise<Folders> {
  const { result, shared, repoDisk } = start(() => ({ affected: [] }));
  await deal(result.repo);
  val(await result.ai.firstPass('d1'));
  for (const [index, id] of findings.entries()) {
    await finding(result.repo, id, findingTitle(index));
  }
  return { shared, repoDisk };
}

async function run(caches: boolean, count: number, affects = (call: Call, _attempt: number): unknown =>
  ({ affected: [firstPair(call)] })) {
  const { result } = start(affects, await settled);
  const wire = screeningWire(result.svc, caches);
  result.recs.d1.push(...arrivals.slice(0, count));
  const pass = val(await result.ai.firstPass('d1'));
  const calls = result.svc.calls.filter(isAffectsAsk);
  const usage = result.ai.usage().find((line) => line.kind === 'affects');
  return { calls, wire, pass, usage };
}

/** every checklist item the screening prompts of these calls list, so a test cannot quietly screen a shorter list */
const itemsScreened = (calls: { shared?: string }[]) => {
  const shown = calls.flatMap((call) => affectsShown({ prompt: call.shared ?? '' }).items);
  return [...new Set(shown)].sort();
};
const allItems = items.map((item) => item.id).sort();

let settled: Promise<Folders>;
let cached: Awaited<ReturnType<typeof run>>;
beforeAll(async () => {
  settled = settledDeal();
  await settled;
  cached = await run(true, 1_000);
});

it('puts 1,000 documents in 20 affects calls', () => {
  expect(cached.calls).toHaveLength(20);
});

it('repeats the same two shared prefixes across the ten questions', () => {
  const prefixes = [...new Set(cached.calls.map((call) => call.shared))];
  expect(prefixes).toHaveLength(2);
  for (const prefix of prefixes) {
    expect(prefix).toBeTruthy();
    expect(cached.calls.filter((call) => call.shared === prefix)).toHaveLength(10);
  }
  const shown = prefixes.map((prefix) => affectsShown({ prompt: prefix ?? '' }));
  expect(shown.flatMap((part) => part.findings).sort()).toEqual([...findings].sort());
  expect(shown.flatMap((part) => part.items).sort()).toEqual(items.map((item) => item.id).sort());
});

it('lists the settled checklist items and the findings in each shared prefix, each under its own id', () => {
  const prefixes = new Set(cached.calls.map((call) => call.shared ?? ''));
  for (const prefix of prefixes) {
    const listed = recordsIn(prefix);
    const shown = affectsShown({ prompt: prefix });
    const itemIds = new Set(shown.items);
    const findingIds = new Set(shown.findings);
    expect(listed.filter((r) => itemIds.has(r.tag)).map((r) => r.text))
      .toEqual(items.filter((item) => itemIds.has(item.id)).map((item) => item.text));
    expect(listed.filter((r) => findingIds.has(r.tag)).map((r) => r.text))
      .toEqual(findings.flatMap((id, index) => (findingIds.has(id) ? [findingTitle(index)] : [])));
    expect(listed).toHaveLength(itemIds.size + findingIds.size);
  }
});

it('keeps the target lists separate from the 100 arrivals and counts both in usage', async () => {
  for (const call of cached.calls) {
    const shown = affectsShown(call);
    expect(shown.docs).toHaveLength(100);
    expect(shown.findings).toEqual([]);
    expect(shown.items).toEqual([]);
    expect(call.shared).not.toMatch(/^doc_/m);
  }
  const joined = await run(false, 1_000);
  // each run draws its own fence codes (#1709)
  const sameCode = (text: string) => text.replace(/DOCUMENT TEXT [0-9a-f-]{32,36}/g, 'DOCUMENT TEXT code');
  expect(joined.wire.map(sameCode)).toEqual(
    cached.calls.map((call) => sameCode(`${call.shared}\n\n${call.prompt}`)),
  );
  const sent = cached.calls.reduce((sum, call) => sum + call.shared!.length + call.prompt.length, 0);
  expect(cached.usage?.sent).toBe(sent);
  expect(joined.usage?.sent).toBe(sent + 2 * cached.calls.length);   // the joined text adds a blank line
  expect(joined.usage).toMatchObject({
    inputTokens: 20 * joined.calls.length, outputTokens: 10 * joined.calls.length,
    cacheReadTokens: 4 * joined.calls.length, unreported: 0,
  });
  expect(cached.pass).toEqual(joined.pass);
  expect(cached.pass.marked).toEqual([findings[0]]);
});

it('keeps the shared prefix intact when retrying an unknown id', async () => {
  const { calls, pass } = await run(true, 1, (call, attempt) =>
    ({ affected: [attempt === 1 ? `unknown ${arrivals[0].docId}` : firstPair(call)] }));
  expect(itemsScreened(calls)).toEqual(allItems);
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls[1].shared).toBe(calls[0].shared);
  expect(calls[1].prompt).toContain('unknown');
  expect(pass.marked).toEqual([findings[0]]);
});

it('keeps whole pairs from a cut-off reply and asks for the rest', async () => {
  const entry = (id: string) => JSON.stringify(`${id} ${arrivals[0].docId}`);
  const { calls, pass } = await run(true, 1, (call, attempt) => attempt === 1
    ? `{"affected": [${entry(findings[0])}, ${entry(findings[1])}, "f_`
    : { affected: call.shared?.includes(findings[2]) ? [`${findings[2]} ${arrivals[0].docId}`] : [] });
  expect(itemsScreened(calls)).toEqual(allItems);
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls.slice(1).some((call) => call.shared?.includes(findings[2]))).toBe(true);
  expect(pass.marked.sort()).toEqual(findings.slice(0, 3));
});

describe('arrival screening at deal scale', () => {
  let result: Awaited<ReturnType<typeof evidence>>;
  beforeAll(async () => { result = await evidence(); });

  it('saves each target’s ordered arrival IDs on its own round piece', () => {
    const pieces = checkLines(result.shared).flatMap((line) => line.plan?.pieces ?? []);
    for (const [target, named] of targetArrivals) {
      const key = target === findings[0] ? `finding:${target}` : `item:${target}`;
      expect(pieces.filter((piece) => piece.key === key).at(-1)?.also).toEqual(named.map((record) => record.docId));
    }
  });

  it('shows the last stored keyword in the arrival line', () => {
    const call = result.affectCalls.find((call) => affectsShown(call).docs.includes(keywordArrival.docId));
    const line = recordsIn(call?.prompt ?? '').find((r) => r.tag === keywordArrival.docId);
    expect(line?.text).toContain(keywords.at(-1));
  });
});
