import type { LookedItem, RLine, RoundState, View } from './rounds';

/**
 * Of two lines that settle the same piece in the same round, the one that counts: the one whose effect was written (a
 * finding raised, a mark made), otherwise the one from the PC whose id sorts first. A look's pass never counts over
 * a line that settled the item after it. The same everywhere, so every PC
 * shows the same.
 */
export function counts<T extends RLine>(a: T, b: T, effect: (l: T) => boolean): T {
  if (!!a.pass !== !!b.pass) return a.pass ? b : a;
  const effectA = effect(a);
  const effectB = effect(b);
  if (effectA !== effectB) return effectA ? a : b;
  return (a.pc ?? '') <= (b.pc ?? '') ? a : b;
}

type Verdict = { stands: boolean | null; marked: boolean; pc?: string; reason?: string };
/** Everything the round's lines say about each piece, resolved. */
export interface PieceFacts {
  result?: RLine;
  look?: Omit<LookedItem, 'item'> & { pc?: string };
  sample?: RLine;
  skipped?: RLine;
  fast?: Verdict;
  standard?: Verdict;
}
/** whether PC id `a` sorts no later than `b` (a missing id sorts first) */
const sortsFirst = (a?: string, b?: string) => (a ?? '') <= (b ?? '');

export function factsOf(v: View, r: RoundState): Map<string, PieceFacts> {
  const out = new Map<string, PieceFacts>();
  const factsFor = (key: string) => {
    let facts = out.get(key);
    if (!facts) {
      facts = {};
      out.set(key, facts);
    }
    return facts;
  };
  for (const line of v.lines) readFacts(line, r, factsFor);
  return out;
}

/**
 * What one line of the round says about its pieces. A line says one thing: the first of these it has is the one read.
 */
function readFacts(line: RLine, r: RoundState, factsFor: (key: string) => PieceFacts) {
  if (line.item && line.result && line.round && line.round === r.def.id) {
    const facts = factsFor(`item:${line.item}`);
    facts.result = facts.result ? counts(facts.result, line, (y) => y.result === 'finding') : line;
  } else if (line.looked && line.looked.round === r.def.id) {
    readLooks(line, line.looked.items, factsFor);
  } else if (line.verified && line.verified.round === r.def.id) {
    readVerified(line, line.verified, factsFor);
  } else if (line.sample && line.sample.round === r.def.id) {
    const facts = factsFor(line.sample.key);
    facts.sample = facts.sample ? counts(facts.sample, line, () => false) : line;
  } else if (line.skipped && line.skipped.round === r.def.id) {
    const facts = factsFor(line.skipped.key);
    facts.skipped ??= line;
  }
}

function readLooks(line: RLine, looks: LookedItem[], factsFor: (key: string) => PieceFacts) {
  for (const { item, ...look } of looks) {
    const facts = factsFor(`item:${item}`);
    // of two PCs' looks, the one from the PC whose id sorts first counts, the same on every PC;
    // a PC that looks again (its pass was never written) replaces its own earlier look
    const replaces = !facts.look || facts.look.pc === line.pc || sortsFirst(line.pc, facts.look.pc);
    if (replaces) facts.look = { ...look, pc: line.pc };
  }
}

function readVerified(line: RLine, verified: NonNullable<RLine['verified']>, factsFor: (key: string) => PieceFacts) {
  for (const answer of verified.findings) {
    const facts = factsFor(`finding:${answer.finding}`);
    const { stands, marked, reason } = answer;
    const now: Verdict = { stands, marked, pc: line.pc };
    if (reason !== undefined) now.reason = reason;
    facts[verified.stage] = verdictThatCounts(facts[verified.stage], now);
  }
}

/**
 * Of two answers on the same finding at the same stage, the one that counts: the one that marked, else the first PC's.
 */
function verdictThatCounts(had: Verdict | undefined, now: Verdict): Verdict {
  if (!had) return now;
  if (had.marked !== now.marked) return had.marked ? had : now;
  return sortsFirst(had.pc, now.pc) ? had : now;
}
