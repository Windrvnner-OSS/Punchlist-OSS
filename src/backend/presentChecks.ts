import type { BatchResult } from './agentCheck';
import type { Seen } from './ownReads';
import type { ChecklistRow } from '../ports';
import type { Source } from '../domain/model';
import { placesNamed } from './quoteCheck';
import { control } from '../control';
import { modelStrings } from './lenient';
import { noted } from '../ports/errorNotes';
import { codeOf } from './agentKit';
import { SOURCE_GONE } from './presentSources';
import type { VerifyLook } from './verifyEvidence';
import { causeOf, unreachable } from './aiFailure';
import type { RLine } from './rounds';
import { inParts } from './parts';

export async function recordVerdict(
  say: (dealId: string, line: Pick<RLine, 'verified'>) => Promise<unknown>,
  dealId: string, round: string, verdict: {
    finding: string; stage: 'fast' | 'standard'; stands: boolean | null; marked: boolean;
    why: { error?: Error; notice?: string };
  },
) {
  const { stage, why, ...answer } = verdict;
  const reason = [why.notice, answer.stands === null && why.error ? causeOf(why.error) : undefined]
    .filter(Boolean).join(' ');
  await say(dealId, { verified: { round, stage, findings: [{ ...answer, ...(reason ? { reason } : {}) }] } });
}

/** An unavailable explicit source leaves the finding unchecked and names what withheld the verdict. */
export async function verifyOrNull(verify: (why: VerdictWhy) => Promise<VerifyLook | null>) {
  const why: VerdictWhy = {};
  try {
    const verdict = await verify(why);
    if (verdict) return { ...verdict, notice: why.notice };
    return why.withheld ? withheldVerdict(why) : null;
  } catch (error) {
    if (unreachable(error)) throw error;
    if (codeOf(error) === SOURCE_GONE) return withheldVerdict(why, error);
    noted(error, 'verifying a finding against responses');
    return null;
  }
}

type VerdictWhy = { error?: Error; notice?: string; withheld?: true };

function withheldVerdict(why: VerdictWhy, error?: unknown) {
  const reason = [why.notice, error ? causeOf(error) : undefined].filter(Boolean).join(' ');
  return reason ? { stands: null, reason } : null;
}

export interface Heard { question: string; said: string; findings: string[]; against?: string[] }
type History = { findings: Set<string>; against: Set<string> };
type Identified = { id: string };

export function earlierResponses(lines: Heard[]) {
  const past = new Map<string, History>();
  for (const line of lines) {
    const key = `${line.question}|${line.said}`;
    const heard = past.get(key) ?? { findings: new Set<string>(), against: new Set<string>() };
    for (const id of line.findings ?? []) heard.findings.add(id);
    for (const id of line.against ?? []) heard.against.add(id);
    past.set(key, heard);
  }
  return past;
}

export async function affectedResponses<Question extends Identified, Finding extends Identified>(
  fresh: Question[], findings: Finding[], todo: (response: Question) => Finding[],
  ask: (responses: Question[], findings: Finding[]) => Promise<{ affected?: unknown } | null>,
) {
  const bearsOn = new Map<string, Question[]>();
  const checked = new Map<Question, Set<Finding>>();
  const remaining = (response: Question) =>
    todo(response).filter((finding) => !checked.get(response)?.has(finding));
  const done = await inParts(fresh, control.limits.heardBatch, async (group) => {
    const pending = new Set(group.flatMap(remaining));
    const listed = findings.filter((finding) => pending.has(finding));
    const parts = await inParts(listed, listed.length, async (part) => {
      const shown = new Set(part);
      const responses = group.filter((response) => remaining(response).some((finding) => shown.has(finding)));
      const reply = await ask(responses, part);
      if (!reply || !('affected' in reply)) throw new Error('The responses could not be looked at');
      for (const row of modelStrings(reply, 'affected')) {
        const [id, ...asked] = row.split(' ');
        const finding = part.find((candidate) => candidate.id === id);
        if (finding) attachResponses(bearsOn, finding, responses, asked, remaining);
      }
      for (const response of responses) {
        const completed = checked.get(response) ?? new Set<Finding>();
        for (const finding of remaining(response)) {
          if (shown.has(finding)) completed.add(finding);
        }
        checked.set(response, completed);
      }
      return completedPart(part);
    });
    // If a single finding still does not fit, inParts can shrink the response group instead (#2282).
    if (parts.stopped !== undefined) throw parts.stopped;
    return completedPart(group);
  });
  return { bearsOn, checked, stopped: done.stopped };
}

function completedPart(items: readonly unknown[]) {
  return { got: new Map(items.map((_, index) => [index, true])) };
}

function attachResponses<Question extends Identified, Finding extends Identified>(
  bearsOn: Map<string, Question[]>, finding: Finding, group: Question[], asked: string[],
  todo: (response: Question) => Finding[],
) {
  const named = group.filter((response) => asked.includes(response.id));
  const existing = bearsOn.get(finding.id) ?? [];
  // A finding named with no recognized question is looked at with every response in the call.
  for (const response of named.length ? named : group) {
    if (!existing.includes(response) && todo(response).includes(finding)) existing.push(response);
  }
  if (existing.length) bearsOn.set(finding.id, existing);
}

export function responseLook<Question extends Identified>(
  question: Question, said: string, was: History | undefined, bearsOn: Map<string, Question[]>,
  todo: Identified[], unsure: ReadonlySet<string>,
): Heard {
  const named = [...bearsOn].filter(([, responses]) => responses.includes(question)).map(([id]) => id);
  const against = todo.map(({ id }) => id).filter((id) => !(named.includes(id) && unsure.has(id)));
  return {
    question: question.id, said,
    findings: [...new Set([...(was?.findings ?? []), ...named])],
    against: [...new Set([...(was?.against ?? []), ...against])],
  };
}

export async function judgeAffectedResponses<Question extends Identified & { n?: number }>(
  bearsOn: Map<string, Question[]>, marked: string[],
  verify: (id: string, responses: Question[]) => ReturnType<typeof verifyOrNull>,
  mark: (id: string, reason: string, on: { questions: string[] }) => Promise<boolean>,
) {
  const withheld: Record<string, string> = {};
  const notices = new Set<string>();
  const unsure = new Set<string>();
  for (const [id, responses] of bearsOn) {
    const looked = await verify(id, responses);
    if (!looked) {
      unsure.add(id);
    } else if (looked.stands === null) {
      withheld[id] = looked.reason;
      unsure.add(id);
    } else {
      if (looked.notice) notices.add(looked.notice);
      if (!looked.stands && await mark(id, responseMarkReason(responses), {
        questions: responses.map(({ id }) => id),
      })) marked.push(id);
    }
  }
  return {
    unsure,
    ...(Object.keys(withheld).length ? { withheld } : {}),
    ...(notices.size ? { notices: [...notices] } : {}),
  };
}

function responseMarkReason(responses: { n?: number }[]) {
  const numbers = responses.map(({ n }) => `Q${n}`);
  const more = numbers.length > 3 ? ` and ${numbers.length - 3} more` : '';
  return `Response received on ${numbers.slice(0, 3).join(', ')}${more}`;
}

type ItemResult = 'ok' | 'finding' | 'gap' | 'unsettled';
type LoggedCheck = {
  result?: ItemResult; text?: string; where?: Omit<Source, 'doc'>[]; docs?: string[]; why?: string;
  finding?: string; need?: string; at: string; trail?: ChecklistRow['searched'];
};

/** A satisfied item needs a surviving cited place, or an opened document if it has no recorded places. */
export function unmoored(line: LoggedCheck | undefined, has: (docId: string) => boolean) {
  if (line?.result !== 'ok') return false;
  return line.where?.length ? !line.where.some(({ docId }) => has(docId)) : !line.docs?.some(has);
}

export function checklistRow(
  item: { id: string; text?: string }, saved: LoggedCheck | undefined,
  names: ReadonlyMap<string, string>, unreadable: ReadonlySet<string>,
): ChecklistRow {
  const gone = unmoored(saved, (id) => names.has(id));
  const result = gone ? 'unsettled' : saved?.result ?? 'unchecked';
  const settled = result !== 'unsettled' && result !== 'unchecked';
  const given = settled ? saved?.docs?.filter((id) => names.has(id)) ?? [] : [];
  const unread = result === 'gap' ? given.filter((id) => unreadable.has(id)) : [];
  const label = (docId: string) => ({ docId, name: names.get(docId)! });
  return {
    id: item.id, text: saved?.text ?? item.text ?? '', result: result === 'ok' ? 'satisfied' : result,
    docs: given.filter((id) => !unread.includes(id)).map(label),
    ...(unread.length ? { unread: unread.map(label) } : {}),
    ...checklistDetails(result, saved, names),
    ...checklistReason(gone, saved),
  };
}

function checklistReason(gone: boolean, saved: LoggedCheck | undefined) {
  const why = gone ? 'The documents it was settled on are no longer in this deal.' : saved?.why;
  return { ...(why ? { why } : {}), ...(saved?.result && saved.at ? { at: saved.at } : {}) };
}

function checklistDetails(
  result: ItemResult | 'unchecked', saved: LoggedCheck | undefined, names: ReadonlyMap<string, string>,
) {
  if (result === 'ok' && saved?.where?.some(({ docId }) => names.has(docId))) {
    return { sources: placesNamed(saved.where, names) };
  }
  if (result === 'finding' && saved?.finding) return { findingId: saved.finding };
  if (result !== 'gap') return {};
  return {
    ...(saved?.need ? { need: saved.need } : {}),
    ...(saved?.trail?.length ? { searched: saved.trail } : {}),
  };
}

export function agentGlanceOutcome(reply: BatchResult, scoped?: Seen) {
  if (reply.kind === 'gap') {
    return { result: scoped?.kind ?? (reply.closed || reply.unread ? 'held' : 'none'), docs: reply.read };
  }
  const where = reply.kind === 'ok' || reply.kind === 'finding' ? reply.where : undefined;
  return { result: scoped?.kind ?? reply.kind, docs: where?.map(({ docId }) => docId) ?? [], where };
}

function learnedFindingState(status: string | undefined, conflicts: number | undefined) {
  return (status ?? 'open') === 'open' || conflicts ? 'open' : 'closed';
}

function deletedFindingItem(data: unknown) {
  const { kind, snapshot } = data as { kind?: string; snapshot?: { itemId?: unknown } };
  if ((kind ?? 'finding') !== 'finding') return undefined;
  return typeof snapshot?.itemId === 'string' ? snapshot.itemId : undefined;
}

type FindingHistoryRow = { envelope: { data: unknown }; conflict?: readonly unknown[] };

/** Match findings to their checklist item, never their title. Open or conflicted findings take precedence. */
export function checklistFindingHistory(findings: FindingHistoryRow[], tombstones: FindingHistoryRow[]) {
  const taken = new Map<string, { id: string; state: 'open' | 'closed' }>();
  const deleted = new Set<string>();
  const rank = { open: 2, closed: 1 } as const;
  const know = (item: unknown, id: string, state: 'open' | 'closed') => {
    if (typeof item !== 'string' || !item) return;
    const had = taken.get(item);
    if (!had || rank[state] > rank[had.state]) taken.set(item, { id, state });
  };
  const learn = (findings: FindingHistoryRow[], tombstones: FindingHistoryRow[]) => {
    for (const { envelope, conflict } of findings) {
      const data = envelope.data as { id: string; itemId?: string; status?: string };
      know(data.itemId, data.id, learnedFindingState(data.status, conflict?.length));
    }
    for (const { envelope } of tombstones) {
      const item = deletedFindingItem(envelope.data);
      if (item !== undefined) deleted.add(item);
    }
  };
  learn(findings, tombstones);
  return { taken, deleted, know, learn };
}
