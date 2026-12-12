/**
 * Which question each spreadsheet row is, for the import, its preview and Update Q&A Log alike: by its text as the file
 * holds it and its sender, or because the person accepted the app's suggestion for a row that matched nothing. A
 * suggestion is only ever shown, never applied alone.
 */
import { nameCanon } from './names';
import { z } from 'zod';
import { QuestionId, type Question } from './model';
import { fileForms, type ImportRow } from './importExport';
import { fail, ok, rejected, type Result } from './result';

/** A preview-issued row and the permanent question id the person chose for it. */
export const AcceptedMatch = z.object({
  rowHandle: z.string().min(1).describe('The row handle issued by the import preview'),
  questionId: QuestionId,
}).strict();
export type AcceptedMatch = z.infer<typeof AcceptedMatch>;

/** A row that matched no question, and the question it could be. */
export interface Suggestion extends AcceptedMatch {
  line: number;
  text: string;
  n: number;
  questionText: string;
}

/** words only, with capitals, spacing and punctuation set aside: for suggesting where a row could slot in */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** the line a row stands for in the person's file, blank rows counted */
export const lineOf = (row: ImportRow, idx: number) => row.line ?? idx + 2;

/** A sender key distinguishes a blank from a written name whose marks all fold away (#262). */
export function senderFor(names: Iterable<string>): (name: string) => string {
  const canon = nameCanon(names);
  return (name) => name.trim() ? `=${canon(name)}` : '';
}

/** what the lookup reads of a row: its number (as its reader reads it), its question and who submitted it */
export type MatchRow = Pick<ImportRow, 'n' | 'text' | 'askedBy'>;
/**
 * What the lookup reads of a question: its id, number, text and sender. A row of another table can stand in for one
 * (a kept edit's rows, keptMerge.ts), with no number where its row has none.
 */
export type MatchQuestion = Pick<Question, 'id' | 'text' | 'askedBy'> & { n: number | null };
/** a name a question is known by in one sender tier */
type SenderOf<Q extends MatchQuestion = Question> = (q: Q) => string;
type SenderOfName = ReturnType<typeof senderFor>;
const OWN_SENDER: SenderOf<MatchQuestion>[] = [(q) => q.askedBy];

function lookupSender<Q extends MatchQuestion>(rows: MatchRow[], questions: Q[], senders: SenderOf<Q>[]) {
  return senderFor([
    ...rows.map((row) => row.askedBy),
    ...questions.flatMap((question) => [question.askedBy, ...senders.map((get) => get(question))]),
  ]);
}

/** a text's forms as the file holds it (`fileForms`), keyed by which form each is: the same text shares a key */
export const formKeys = (text: string) => fileForms(text).map((form, which) => `${which}:${form}`);
/** one pass of the lookup: a sender tier (-1: a row or question naming no one) and whether the number must match */
type RowPass = { tier: number; sameNumber: boolean };
type RowOf<Q> = (q: Q) => Pick<MatchRow, 'text' | 'n'> | undefined;
type Pass<Q> = RowPass & { rowOf: RowOf<Q> };
/** a place in an index: a text form, a sender, and the number when the pass needs it */
const placeKey = (form: string, name: string, n: number | null) => `${form}\u0000${name}\u0000${n ?? ''}`;

/**
 * The senders a question is filed under in a pass: its name in the tier (a later tier's blank name says nothing, so
 * none), or in the last tier "any", and "blank" too for a question naming no one.
 */
function questionNames<Q extends MatchQuestion>(q: Q, senders: SenderOf<Q>[], tier: number,
  sender: SenderOfName,
): string[] {
  if (tier < 0) return sender(q.askedBy) ? ['any'] : ['any', 'blank'];
  const name = sender(senders[tier](q));
  return tier > 0 && !name ? [] : [name];
}
/** the sender a row looks under in a pass: its own name; in the last tier, a blank question, or any for a blank row */
const rowName = (row: MatchRow, tier: number, sender: SenderOfName) => {
  const name = sender(row.askedBy);
  if (tier < 0) return name ? 'blank' : 'any';
  return name;
};

/**
 * Each question's place in the pools for one pass, by text form (keyed by which form it is, as `sameText` compares
 * them), sender and number, so that the first question not yet taken is the row's: thousands of rows match quickly.
 */
function indexForPass<Q extends MatchQuestion>(
  questions: Q[], senders: SenderOf<Q>[], pass: Pass<Q>, sender: SenderOfName,
): Map<string, number[]> {
  const index = new Map<string, number[]>();
  for (const [at, q] of questions.entries()) {
    const row = pass.rowOf(q);
    if (!row || (pass.sameNumber && row.n == null)) continue;
    for (const form of formKeys(row.text)) {
      for (const name of questionNames(q, senders, pass.tier, sender)) {
        const key = placeKey(form, name, pass.sameNumber ? row.n : null);
        addIndexedPlace(index, key, at);
      }
    }
  }
  return index;
}

function addIndexedPlace(index: Map<string, number[]>, key: string, position: number) {
  const places = index.get(key);
  if (places) places.push(position);
  else index.set(key, [position]);
}

type Candidates = { places: number[]; next: number };
/** a row's candidates in a pass: worked out once for all rows that look the same up */
function candidatesFor(
  index: Map<string, number[]>, cache: Map<string, Candidates>, row: MatchRow, pass: RowPass, sender: SenderOfName,
) {
  const name = rowName(row, pass.tier, sender);
  const keys = formKeys(row.text).map((form) => placeKey(form, name, pass.sameNumber ? row.n : null));
  const cacheKey = keys.join('\u0001');
  let found = cache.get(cacheKey);
  if (!found) {
    const places = [...new Set(keys.flatMap((key) => index.get(key) ?? []))].sort((x, y) => x - y);
    found = { places, next: 0 };
    cache.set(cacheKey, found);
  }
  return found;
}

/**
 * The order the lookup tries: every sender tier with the row's number, then every sender tier without it, and only then
 * a row or question naming no one, with the number and then without. A known sender comes first, so a row naming no
 * one never takes a question from its own sender's row; within that, the number comes first, so a renumbered question
 * keeps its row (docs/decisions.md). An exact match on the recorded workbook number and wording comes before an
 * app-number match. With no matching number, prefer current wording (#1932).
 */
function passesFor<Q extends MatchQuestion>(senders: SenderOf<Q>[], lastRow?: RowOf<Q>): Pass<Q>[] {
  const current: RowOf<Q> = (q) => q;
  const numbered = lastRow ? [lastRow, current] : [current];
  const unnumbered = lastRow ? [current, lastRow] : [current];
  return [[...senders.keys()], [-1]].flatMap((tiers) => [
    ...numbered.flatMap((rowOf) => tiers.map((tier) => ({ tier, sameNumber: true, rowOf }))),
    ...unnumbered.flatMap((rowOf) => tiers.map((tier) => ({ tier, sameNumber: false, rowOf }))),
  ]);
}

/**
 * Which question each row is, by row index: the XLOOKUP of the merge (docs/decisions.md). Rows look up questions in
 * file order, in the order of `passesFor`; a question is taken by one row only. The sender tiers are `senders` (the
 * question's own sender by default). The text is the same when it is the same as the file holds it (`sameText`). The
 * pools are searched in order (live, then deleted). Used by the import, its preview and Update Q&A Log alike (#1080),
 * and to line up a kept edit's rows (#1111).
 */
export function matchQuestions<Q extends MatchQuestion>(
  rows: MatchRow[], pools: Q[][], senders: SenderOf<Q>[] = OWN_SENDER,
  lastRow?: RowOf<Q>,
): Map<number, string> {
  const questions = pools.flat();
  const sender = lookupSender(rows, questions, senders);
  const matched = new Map<number, string>();
  const taken = new Set<string>();
  for (const pass of passesFor(senders, lastRow)) {
    const index = indexForPass(questions, senders, pass, sender);
    const cache = new Map<string, Candidates>();
    for (const [idx, row] of rows.entries()) {
      if (matched.has(idx) || (pass.sameNumber && row.n == null)) continue;
      const found = candidatesFor(index, cache, row, pass, sender);
      while (found.next < found.places.length && taken.has(questions[found.places[found.next]].id)) found.next++;
      if (found.next === found.places.length) continue;
      const hit = questions[found.places[found.next]];
      matched.set(idx, hit.id);
      taken.add(hit.id);
    }
  }
  return matched;
}

/** Apply only the exact pairs the preview offered, without reusing a row. */
export function withAccepted(
  matched: Map<number, string>, suggestions: ReadonlyMap<number, Suggestion>, accepted: AcceptedMatch[],
): Result<Map<number, string>> {
  const byHandle = new Map([...suggestions].map(([index, choice]) => [choice.rowHandle, { index, choice }]));
  const result = new Map(matched);
  for (const { rowHandle, questionId } of accepted) {
    const offered = byHandle.get(rowHandle);
    if (!offered || offered.choice.questionId !== questionId || result.has(offered.index)) {
      return fail(rejected('An accepted match no longer matches the import preview. Preview it again'));
    }
    result.set(offered.index, questionId);
  }
  return ok(result);
}

function suggestionIndex(live: Question[], sender: SenderOfName, taken: Set<string>) {
  const index = new Map<string, number[]>();
  for (const [position, question] of live.entries()) {
    if (taken.has(question.id)) continue;
    const words = plain(question.text);
    addIndexedPlace(index, placeKey(words, 'any', null), position);
    addIndexedPlace(index, placeKey(words, sender(question.askedBy), null), position);
  }
  return new Map([...index].map(([key, places]) => [key, { places, next: 0 }]));
}

function firstAvailable(candidates: Candidates | undefined, live: Question[], taken: Set<string>) {
  if (!candidates) return Infinity;
  const { places } = candidates;
  while (candidates.next < places.length && taken.has(live[places[candidates.next]].id)) candidates.next++;
  return places[candidates.next] ?? Infinity;
}

/**
 * For each row that matched nothing, a live question with the same words but for capitals, spacing and punctuation,
 * from the same sender or none, that no row took: where the row could slot in. At most one row per question.
 */
export function suggestMatches(
  rows: ImportRow[], live: Question[], matched: ReadonlyMap<number, string>, digest: string,
): Map<number, Suggestion> {
  const taken = new Set(matched.values());
  const out = new Map<number, Suggestion>();
  const sender = lookupSender(rows, live, OWN_SENDER);
  const index = suggestionIndex(live, sender, taken);
  for (const [idx, row] of rows.entries()) {
    if (matched.has(idx)) continue;
    const wording = plain(row.text);
    const name = sender(row.askedBy);
    const first = firstAvailable(index.get(placeKey(wording, name || 'any', null)), live, taken);
    const blank = name ? firstAvailable(index.get(placeKey(wording, '', null)), live, taken) : Infinity;
    const hit = live[Math.min(first, blank)];
    if (!hit) continue;
    taken.add(hit.id);
    out.set(idx, {
      rowHandle: `${digest}:${idx}`, line: lineOf(row, idx), text: row.text,
      questionId: hit.id, n: hit.n, questionText: hit.text,
    });
  }
  return out;
}
