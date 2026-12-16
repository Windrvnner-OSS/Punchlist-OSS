import { replyOriginal, type OriginalReply } from './aiTrace';
import { recordCallRejection, reviewedCall } from './callTrace';
/** Model stages of the deal memo, with the backend's model and shared log paths supplied by the caller. */
import { canonicalCited, plainCited, type Cited as CitedValue } from '../domain/citedValue';
import { canonical } from '../domain/versions';
import { sha256 } from '../domain/sha256';
import { ok, type Result } from '../domain/result';
import {
  RATINGS, riskGroups, keyRisksOf, unratedFindings, type Grouped, type Rating, type RiskGroup,
} from '../domain/memo';
import type { Source } from '../domain/model';
import { noted } from '../ports/errorNotes';
import { control, PROVIDER } from '../control';
import { failure, rejectedReply, unreachable, unreadBecause } from './aiFailure';
import { askInOrder } from './askInOrder';
import { withCallSubject } from './callTrace';
import type { ModelGate } from './modelGate';
import { findingLinksIn } from './findingLinks';
import { asRecord, asRecords } from './documentData';
import { memoRatingsPrompt, riskGroupsPrompt, highRiskInstructions } from './fencedPrompts';
import { json, list as listOf, readJson, unfinished } from './lenient';
import { isCutOff, isTooLong } from './limits';
import { inParts, partSize } from './parts';
import { idsNotGiven, unshownIdsReason } from './recordIds';
import type { ModelService } from './service';
import { groupingIds, memoGrouping, memoRatings, memoSummary, ratingIds, rejectedMemoRows } from './memoReplies';
import type { Unusable } from './agentKit';

export interface MemoFinding {
  id: string;
  title: string;
  workstream: string;
  status: string;
  body: CitedValue[];
  raisedAt?: string;
  sources: Source[];
  origin: string;
}
type MemoDeal = { name: string; counterparty?: string; product?: string; sector?: string; technology?: string };
type Tiers = { standard: string; thorough: string };
type Rated = { id: string; key: string; rating: Rating };
type Stored<Value> = { key: string; value: Value };
export interface MemoLine {
  rated?: Rated[];
  memoGroups?: Stored<RiskGroup[]>;
  memoRisk?: Stored<Pick<RiskGroup, 'body' | 'sources'>>;
  memoSummary?: Stored<string[]>;
}

/** the words of a text that an id could be: ids are letters, digits and underscores (f_ and a ULID) */
const ID_SHAPED_WORD = /\w+/g;

function memoKey(value: unknown): string {
  return sha256(JSON.stringify(value));
}

async function memoLog(deps: Stages): Promise<MemoLine[]> {
  try {
    return await deps.lines();
  } catch (error) {
    noted(error, 'reading the earlier memo stages');
    return [];
  }
}

type StoredStage = 'memoGroups' | 'memoRisk' | 'memoSummary';
function latestStage<Name extends StoredStage>(lines: MemoLine[], name: Name) {
  const values = new Map<string, NonNullable<MemoLine[Name]>['value']>();
  for (const line of lines) {
    const saved = line[name];
    if (saved) values.set(saved.key, saved.value as NonNullable<MemoLine[Name]>['value']);
  }
  return values;
}
type Ask = Parameters<ModelService['complete']>[0] & { kind: string; split?: boolean; unusable?: Unusable };
interface Stages {
  lines: () => Promise<MemoLine[]>;
  say: (line: MemoLine, unguarded: boolean) => Promise<string>;
  askJson: <T>(ask: Ask, keys: string[]) => Promise<T | null>;
  jsonOnly: string;
  summaryEvidence: () => unknown;
  outLimit: (model: string) => number;
  inLimit: (model: string) => number;
  tokensEach: (texts: readonly string[]) => number;
  gate?: ModelGate;
  keptFailure: (what: string, error: unknown) => void;
  withoutMemoMarks: (text: string) => string;
  rateable: (findings: MemoFinding[]) => Promise<MemoFinding[]>;
  readSummary: (
    prompt: string, facts: string, explicit: string[], parasOf: (reply: { paragraphs?: unknown } | null) => string[],
  ) => Promise<Result<string[]>>;
  writeUp: (group: Grouped, findings: MemoFinding[], ids: Set<string>) => Promise<RiskGroup>;
}
/**
 * A finding's id written into the words of a summary, outside a {words|id} link, is taken out: people never see a
 * finding named by an id. "(f_…)" goes whole; a bare id becomes "this finding".
 */
export function unid(text: string, ids: Set<string>): string {
  const known = new Set(Array.from(ids, (id) => id.toLowerCase()));
  const out: string[] = [];
  let last = 0;
  for (const match of findingLinksIn(text)) {
    out.push(scrub(text.slice(last, match.index)), match[0]);
    last = match.index! + match[0].length;
  }
  out.push(scrub(text.slice(last)));
  return out.join('');

  /** Only the ids the part names get a pattern: a deal-scale memo passes 2,000 ids through every write-up (#2064). */
  function scrub(part: string) {
    const spellings = (part.match(ID_SHAPED_WORD) ?? []).filter((word) => known.has(word.toLowerCase()));
    // every spelling's parenthesized form goes first, so a bare one's replacement cannot reach into it
    for (const named of new Set(spellings)) {
      part = part.replace(new RegExp(`\\s*\\((?:finding\\s+)?${named}\\)`, 'g'), '');
    }
    for (const named of new Set(spellings.map((word) => word.toLowerCase()))) {
      part = part.replace(new RegExp(`(?:the\\s+)?(?:finding\\s+)?${named}`, 'gi'), 'this finding');
    }
    return part;
  }
}

/** A memo reply naming a finding by any id but one it was shown, in its words or in `named`: asked again (#1162) */
export const memoUnusable = (shown: string[], named: (text: string) => unknown[]) => (text: string) =>
  unshownIdsReason(text, shown, named(text));
/** Send exact validation details only when the entire reply must be asked again (#1162). */
function stageUnusable(shown: string[], key: 'ratings' | 'risks', merge = false) {
  const ids = new Set(shown);
  return (text: string) => {
    const value = json(text, key)?.[key];
    const reason = unshownIdsReason(text, shown, key === 'ratings' ? ratingIds(value) : groupingIds(value));
    const titleReason = merge && mergeTitleReason(memoGrouping(value).kept, ids);
    if (!reason) return titleReason;
    const { rejected } = key === 'ratings' ? memoRatings(value, ids) : memoGrouping(value);
    const details = rejected.length ? `\n${rejectedMemoRows(rejected)}` : '';
    return reason + details + (titleReason || '');
  };
}

/** The first-page summary describes any known High risks and discloses unresolved ratings (#661). */
function memoSummaryPrompt(
  facts: string,
  openCount: number,
  unratedCount: number,
  risks: Grouped[],
  describeFinding: (id: string) => string,
): string {
  const highs = risks.filter((risk) => risk.rating === 'High');
  let riskInstructions = unratedCount ? 'state that there are open findings with unresolved ratings. ' : '';
  if (highs.length) {
    const lines = highs.map((risk) => `- ${risk.title}: ${risk.findings.map(describeFinding).join(' ')}`);
    const highInstructions = highRiskInstructions(lines);
    riskInstructions = riskInstructions ? `${riskInstructions}Summarize ${highInstructions}` : highInstructions;
  } else if (!riskInstructions) {
    riskInstructions = openCount ? 'that no open risk is rated High. ' : 'that it has no open findings. ';
  }
  const deal = facts ? ` (${facts})` : '';
  const ratingInstructions = unratedCount ? 'Describe the issues in facts. Leave rating labels to the counts. ' : '';
  return `Write the summary of a deal memo for a managing director at an investment bank, about this deal${deal}: `
    + `two paragraphs, at most ${control.memo.summaryWords} words in all. `
    + 'First what the transaction is and how it is structured, '
    + 'with the figures the documents give (the parties, material figures, key terms, location, timing). '
    + `Then ${riskInstructions}${ratingInstructions}`
    + 'Facts only: no advice, no recommendation, no next steps, and no judgment of how the deal or the work is going. '
    + 'Name no person. Never write an id.';
}

export const memoSourceIds = (findings: Pick<MemoFinding, 'sources'>[]) =>
  findings.flatMap(({ sources }) => (sources ?? []).flatMap(({ docId }) => docId ? [docId] : []));

export const plain = (f: MemoFinding) => `${f.title}. ${f.body.map(plainCited).join(' ')}`;
function keyOf(finding: MemoFinding): string {
  const identity = [finding.title, finding.workstream, finding.body.map(canonicalCited), finding.sources];
  return sha256(JSON.stringify(canonical(identity)), 'hex', 16);
}
const rateLine = (finding: MemoFinding) => ({ id: finding.id, text: `(${finding.workstream}): ${plain(finding)}` });

async function askMemoRows(key: 'ratings' | 'risks', ask: Ask, deps: Stages) {
  try {
    const reply = await deps.askJson<Record<string, unknown> & { [replyOriginal]?: OriginalReply }>(ask, [key]);
    return { value: reply?.[key], cut: false, raw: reply?.[replyOriginal]?.raw };
  } catch (error) {
    if (!isCutOff(error)) throw error;
    const raw = (error as { text?: string }).text ?? '';
    const rows = listOf(readJson(raw, [key], { tailFirst: true })?.[key]);
    if (raw) recordCallRejection(error, raw);
    deps.keptFailure(`cut-off memo ${key}`, error);
    return { value: unfinished(raw) ? rows.slice(0, -1) : rows, cut: true, raw };
  }
}

const ratePart = reviewedCall(async (part: MemoFinding[], model: string, deps: Stages) => {
  const ids = part.map((finding) => finding.id);
  const prompt = memoRatingsPrompt(control.memo, part.map(rateLine));
  const input = { kind: 'memoRatings', split: true, model, system: deps.jsonOnly,
    unusable: stageUnusable(ids, 'ratings'), prompt };
  const { value: rows, cut, raw } = await askMemoRows('ratings', input, deps);
  const got = new Map<number, Rating>();
  const { kept, rejected, unshown } = memoRatings(rows, new Set(ids));
  if (rejected.length) deps.keptFailure('memo ratings', rejectedReply(model, raw ?? JSON.stringify(rows),
    rejectedMemoRows(rejected)));
  // A cut-off reply must still name only the findings in its part (#1162).
  if (unshown.length) {
    deps.keptFailure('memo ratings', rejectedReply(model, raw ?? JSON.stringify(rows), idsNotGiven(unshown) || true));
    return { got };
  }
  for (const row of kept) got.set(ids.indexOf(row.id), row.rating);
  return { got, ...(cut ? { cut: part.map((_, index) => index).filter((index) => !got.has(index)) } : {}) };
});

function ratingsFromLog(open: MemoFinding[], log: MemoLine[]) {
  const ratings: Record<string, Rating> = {};
  const saved = new Map<string, Rated>();
  for (const line of log) {
    for (const row of line.rated ?? []) saved.set(row.id, row);
  }
  for (const finding of open) {
    const row = saved.get(finding.id);
    if (row && row.key === keyOf(finding) && RATINGS.includes(row.rating)) ratings[finding.id] = row.rating;
  }
  return { ratings, saved };
}

async function rateFindings(
  open: MemoFinding[], log: MemoLine[], m: Tiers, deps: Stages,
): Promise<Record<string, Rating>> {
  const { ratings, saved } = ratingsFromLog(open, log);
  let room = Infinity;
  for (const model of [m.standard, m.standard, m.thorough]) {
    const findings = unratedFindings(open, ratings);
    if (!findings.length) break;
    const fit = partSize({
      cap: control.limits.memoRateBatch, out: control.limits.ratingReplyTokens, outLimit: deps.outLimit(model),
      in: deps.tokensEach(findings.map((finding) => asRecord(finding.id, rateLine(finding).text))),
      inLimit: deps.inLimit(model),
    });
    const size = Math.min(room, fit);
    const done = await inParts(findings, size, (part) =>
      withCallSubject(part.map(({ id }) => id), 'memo', () => ratePart(part, model, deps)));
    if (done.size < size) room = done.size;
    if (done.stopped !== undefined) {
      if (!isCutOff(done.stopped) && !isTooLong(done.stopped)) throw done.stopped;
      deps.keptFailure('memo ratings', done.stopped);
    }
    for (const [index, rating] of done.got) ratings[findings[index].id] = rating;
  }
  const rated = open.map((finding) => ({ id: finding.id, key: keyOf(finding), rating: ratings[finding.id] }))
    .filter((row) => row.rating && (saved.get(row.id)?.key !== row.key || saved.get(row.id)?.rating !== row.rating));
  if (rated.length) await deps.say({ rated }, true);
  return ratings;
}

type GroupInput = { id: string; text: string; findingIds: string[] };
type GroupPrompt = (part: GroupInput[], titleWords: number) => string;

// Merge handles identify members, never the risks named in the memo.
function mergeTitleReason(groups: RiskGroup[], shown: Set<string>): string | false {
  const echoed = new Set(groups.flatMap(({ title }) =>
    (title.match(/\brisk_\d+\b/g) ?? []).filter((handle) => shown.has(handle))));
  return echoed.size > 0 && `\n\nUse handles only in findings, not in titles. Remove ${[...echoed].join(', ')}.`;
}

const groupPart = reviewedCall(async (part: GroupInput[], model: string, deps: Stages, promptOf: GroupPrompt) => {
  const shown = part.map(({ id }) => id);
  const prompt = promptOf(part, control.memo.riskTitleWords);
  const merge = promptOf === mergeGroupsPrompt;
  const input = { kind: 'memoGroups', model, system: deps.jsonOnly, split: true,
    unusable: stageUnusable(shown, 'risks', merge), prompt };
  const { value, cut, raw } = await askMemoRows('risks', input, deps);
  if (value === undefined && !cut) throw unreadBecause('The reply did not group the findings.');
  const { kept, rejected } = memoGrouping(value);
  if (rejected.length) deps.keptFailure('summary groups', rejectedReply(model, raw ?? JSON.stringify(value),
    rejectedMemoRows(rejected)));
  const unusable = cut && (unshownIdsReason('', shown, groupingIds(value))
    || (merge && mergeTitleReason(kept, new Set(shown))));
  if (unusable) deps.keptFailure('summary groups', rejectedReply(model, raw ?? JSON.stringify(value), unusable));
  return { ...placeGroups(shown, unusable ? [] : kept, cut), accepted: !unusable && rejected.length === 0 };
});

function placeGroups(shown: string[], groups: RiskGroup[], cut: boolean) {
  const positions = new Map(shown.map((id, index) => [id, index]));
  const got = new Map<number, RiskGroup | null>();
  for (const group of groups) {
    for (const id of group.findings) {
      const index = positions.get(id);
      if (index !== undefined && !got.has(index)) got.set(index, group);
    }
  }
  const left = shown.flatMap((_, index) => got.has(index) ? [] : [index]);
  if (cut) return { got, cut: left };
  for (const index of left) got.set(index, null);
  return { got };
}

async function groupInParts(rows: GroupInput[], model: string, deps: Stages, prompt: GroupPrompt) {
  const titleWords = control.memo.riskTitleWords;
  // Budget for an id and its share of a title, even when every entry is a separate risk.
  const size = partSize({ cap: rows.length, out: control.limits.ratingReplyTokens + titleWords,
    outLimit: deps.outLimit(model), in: deps.tokensEach(rows.map(({ id, text }) => asRecord(id, text))),
    inLimit: deps.inLimit(model) });
  let accepted = true;
  const done = await inParts(rows, size, async (part) => {
    const grouped = await withCallSubject(part.flatMap(({ findingIds }) => findingIds), 'memo', () =>
      groupPart(part, model, deps, prompt));
    accepted &&= grouped.accepted;
    return grouped;
  });
  if (done.stopped !== undefined) {
    if (unreachable(done.stopped)) throw done.stopped;
    deps.keptFailure('summary groups', done.stopped);
  }
  const groups = [...new Set(done.got.values())].filter((group): group is RiskGroup => group !== null);
  // #660: singleton fallbacks are useful now, but an omitted finding must be asked about next time.
  const complete = accepted && done.stopped === undefined && done.got.size === rows.length
    && ![...done.got.values()].includes(null);
  return { groups, complete, split: done.size < rows.length };
}

function mergeGroupsPrompt(rows: GroupInput[], titleWords: number): string {
  return 'These are risk groups from parts of the same deal. Each title is between markers carrying its handle.\n'
    + `${asRecords(rows)}\n\n`
    + 'Merge only groups that describe the same underlying problem. Keep distinct problems separate. '
    + `Use each handle exactly once and give each risk a factual title of at most ${titleWords} words.\n`
    + 'Reply as JSON: {"risks": [{"title": "…", "findings": ["handle", "handle"]}]}';
}

async function mergeGroups(groups: Grouped[], model: string, deps: Stages) {
  let current: RiskGroup[] = groups;
  let complete = true;
  while (current.length > 1) {
    const rows = current.map((group, index) => ({
      id: `risk_${index + 1}`, text: group.title, findingIds: group.findings,
    }));
    const byHandle = new Map(rows.map(({ id }, index) => [id, current[index]]));
    const merged = await groupInParts(rows, model, deps, mergeGroupsPrompt);
    complete &&= merged.complete;
    const handles = riskGroups(rows.map(({ id, text }) => ({ id, title: text, raisedAt: '' })), {}, merged.groups);
    const expanded = handles.map(({ title, findings }) => ({
      title,
      findings: findings.flatMap((id) => byHandle.get(id)!.findings),
    }));
    if (!merged.split || expanded.length >= current.length) return { groups: expanded, complete };
    current = expanded;
  }
  return { groups: current, complete };
}

async function groupFindings(open: MemoFinding[], ratings: Record<string, Rating>, ids: Set<string>,
  m: Tiers, deps: Stages, log: MemoLine[]): Promise<RiskGroup[]> {
  if (open.length < 2) return [];
  const key = memoKey([control.memo.riskTitleWords,
    open.map((finding) => [finding.id, keyOf(finding), ratings[finding.id]])]);
  const saved = latestStage(log, 'memoGroups').get(key);
  if (saved) return saved;
  const rows = open.map((finding) => ({
    id: finding.id,
    findingIds: [finding.id],
    text: `(${finding.workstream || 'no workstream'}, ${ratings[finding.id] ?? 'unrated'}): ${finding.title}`,
  }));
  const part = await groupInParts(rows, m.standard, deps, riskGroupsPrompt);
  const clean = part.groups.map((group) => ({ ...group, title: unid(group.title, ids) }));
  const groups = part.split && clean.length
    ? await mergeGroups(riskGroups(open.map(({ id, title }) => ({ id, title, raisedAt: '' })), ratings, clean),
      m.standard, deps)
    : { groups: clean, complete: true };
  if (part.complete && groups.complete) {
    try {
      await deps.say({ memoGroups: { key, value: groups.groups } }, true);
    } catch (error) {
      deps.keptFailure('saving summary groups', error);
    }
  }
  return groups.groups;
}

/** Store only fitted prose and sources; group membership and title always come from the current grouping. */
async function writeRisks(grouped: Grouped[], byId: Map<string, MemoFinding>, log: MemoLine[], deps: Stages) {
  const saved = latestStage(log, 'memoRisk');
  const keyFor = (group: Grouped) => memoKey([
    group.findings.map((id) => {
      const finding = byId.get(id)!;
      return [id, keyOf(finding), finding.sources] as const;
    }).sort(([left], [right]) => left.localeCompare(right)),
    // a write-up searches every document of the deal, so any changed or added document writes it up again
    deps.summaryEvidence(),
    group.rating, control.memo.high, control.memo.medium, control.memo.low, control.memo.riskWords,
  ]);
  const { key } = keyRisksOf(grouped, control.memo.keyRisks);
  const written = new Map<Grouped, Pick<RiskGroup, 'body' | 'sources'>>();
  const ids = new Set(byId.keys());
  try {
    await askInOrder(key, async (group) => {
      const hash = keyFor(group);
      const earlier = saved.get(hash);
      if (earlier) return { hash, earlier, written: earlier };
      const findings = group.findings.map((id) => byId.get(id)!);
      const { body, sources } = await withCallSubject(group.findings, 'memo', () => deps.writeUp(group, findings, ids));
      return { hash, earlier, written: { body, sources } };
    }, async (group, result) => {
      if (!result.written.body?.length) return;
      written.set(group, result.written);
      if (result.earlier) return;
      try {
        await deps.say({ memoRisk: { key: result.hash, value: result.written } }, true);
      } catch (error) {
        deps.keptFailure('saving summary write-up', error);
      }
    }, deps.gate);
  } catch (error) {
    if (unreachable(error)) throw error;
    deps.keptFailure('summary write-ups', error);
  }
  return grouped.map((group) => ({ title: group.title, findings: group.findings, ...written.get(group) }));
}

export async function memoStages(open: MemoFinding[], deal: MemoDeal | undefined, m: Tiers, deps: Stages) {
  const log = await memoLog(deps);
  let ratings: Record<string, Rating>;
  try {
    ratings = await rateFindings(await deps.rateable(open), log, m, deps);
  } catch (error) {
    return failure(error, 'The ratings could not be worked out');
  }
  const byId = new Map(open.map((finding) => [finding.id, finding]));
  const ids = new Set(byId.keys());
  let grouped: Grouped[];
  let risks: RiskGroup[];
  try {
    const groups = await groupFindings(open, ratings, ids, m, deps, log);
    const findings = open.map(({ id, title, raisedAt }) => ({ id, title, raisedAt: raisedAt ?? '' }));
    grouped = riskGroups(findings, ratings, groups);
    risks = await writeRisks(grouped, byId, log, deps);
  } catch (error) {
    return failure(error, `${PROVIDER} did not answer`);
  }

  const facts = deal ? [deal.name, deal.counterparty, deal.product, deal.sector, deal.technology]
    .filter(Boolean).join('; ') : '';
  const unrated = unratedFindings(open, ratings).length;
  const prompt = memoSummaryPrompt(facts, open.length, unrated, grouped, (id) => {
    const finding = byId.get(id)!;
    return `(${finding.workstream || 'no workstream'}) ${plain(finding)}`;
  });
  const explicit = memoSourceIds(grouped.filter(({ rating }) => rating === 'High')
    .flatMap(({ findings }) => findings.map((id) => byId.get(id)!)));
  const key = memoKey([facts, open.map((finding) => [finding.id, keyOf(finding), ratings[finding.id]]),
    grouped, explicit, control.memo.summaryWords, deps.summaryEvidence()]);
  const saved = latestStage(log, 'memoSummary').get(key);
  if (saved) return ok({ summary: saved, ratings, risks });
  const parasOf = (reply: { paragraphs?: unknown } | null) => memoSummary(reply)
    .map((paragraph) => unid(deps.withoutMemoMarks(paragraph), ids)).filter((paragraph) => paragraph.trim());
  const summary = await deps.readSummary(prompt, facts, explicit, parasOf);
  if (!summary.ok) return summary;
  try {
    await deps.say({ memoSummary: { key, value: summary.value } }, true);
  } catch (error) {
    deps.keptFailure('saving memo summary', error);
  }
  return ok({ summary: summary.value, ratings, risks });
}
