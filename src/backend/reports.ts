import { rangeDispatchPrompt } from './rangeDispatch';
import { workbookReply, withRangeCoverage } from './rangeRequests';
import { workbookRangeRounds, type RangeRevision } from './workbookRangeRounds';
import type { SentDoc } from './reportTypes';
import { preparedPresent } from './presentSources';
import { unreachable } from './aiFailure';
/**
 * Third-party reports: every issue an outside advisor raises in a report in the data room is a finding
 * (docs/decisions.md, Findings). A legal, insurance, tax, environmental, model audit, market or any other advisor:
 * anything they flag as an issue is raised, whether or not a checklist item
 * covers it. Where it is unclear whether something is an issue, it is raised; a note on the limits of the advisor's own
 * work is not, and neither is a term the advisor only records without attaching a problem, risk or action.
 *
 * The checklist's check raises at most one finding per item, and reads a report only when it is among the documents
 * chosen for an item, so it cannot promise this. This sweep does, in three steps, each written to the deal's check
 * log so that every PC knows what was done and nothing is paid for twice:
 *   1. Sort: the fast model is shown the paths of the deal's documents not sorted yet, a part at a time, and says
 *      which are third-party reports and which it cannot tell from the path (`sorted`).
 *   2. Look: a document it could not tell is sent to the fast model, which reads its first pages and says (`looked`).
 *   3. Read: each report is read through by the standard model for the issues it raises,
 *      and each issue becomes a finding, unless an open or deleted finding on the deal already covers it
 *      (matched by what it is about, unlike a checklist item's problem); one only a closed finding covers is
 *      raised again, naming the closed one, as a checklist item's is. A new draft of a report raises only its new
 *      issues; an issue it no longer raises marks its finding "May be out of date", which never closes it (`read`,
 *      in reportRead.ts).
 *
 * Every readable draft of a report is included, with its family's clues. Reports are read one at a time,
 * so a read is shown what the other drafts' reads have raised. A report is read once. A read that stops partway (the
 * service out of reach, a reply that cannot be used, an issue with no page that opens) is not written, and is done
 * again at the next sweep, where what it raised
 * already is covered by the findings it wrote; after `limits.describeTries` reads that could not finish, the last is
 * kept as it stands, or the document is left alone. Work is claimed first, so two PCs seldom pay for the same call; two
 * that start on one report before either claim arrives can both read it, and each raises its own findings.
 */
import { documentListingPart, prepareSources, sourceKey } from './presentSources';
import { control } from '../control';
import type { DocRecord } from './documents';
import { list as listOf, readJson, word } from './lenient';
import { unknownValuesReason } from './recordIds';
import { read } from './reportRead';
import { sectionRanges } from './pdfSections';
import { canReadInSections, readInSections, sectionKit } from './reportSections';
import { isCutOff, isTooLong, withFewerChanges, type ChangeShare } from './limits';
import { noted } from '../ports/errorNotes';
import {
  type ReportKit, type ReportLine, type ReadLine,
  yes,
} from './reportTypes';

export type { ReportKit, ReportLine, Known, Issue } from './reportTypes';

/** a sort's reply that names a file by an id it was not shown: a failed reply, asked again (#1162) */
const sortUnusable = (part: DocRecord[]) => (text: string) => {
  const reply = readJson(text, SORT_KEYS);
  const named = [...listOf(reply?.reports), ...listOf(reply?.unsure)];
  return unknownValuesReason(named, part.map((r) => r.docId));
};

/** a sort line's verdicts: true a report, false not, null not told by its path. A later sort may tell an unclear one */
function addSorted(verdict: Map<string, boolean | null>, sorted: NonNullable<ReportLine['sorted']>) {
  const reports = new Set(sorted.reports);
  const unsure = new Set(sorted.unsure);
  for (const doc of sorted.docs) {
    if (verdict.has(doc) && verdict.get(doc) !== null) continue;
    verdict.set(doc, reports.has(doc) ? true : unsure.has(doc) ? null : false);
  }
}

/** what the check log says so far: each document's verdict, each report read, the pages owed, and the tries */
export function stateOf(lines: ReportLine[]) {
  const verdict = new Map<string, boolean | null>();
  const read = new Map<string, ReadLine>();
  const tries = new Map<string, number>();
  const cited = new Set<string>();
  /** every read line written: two PCs that read one report at once each owe their own pages */
  const reads: ReadLine[] = [];
  const citeKey = (doc: string, finding: string) => `${doc}\u0000${finding}`;
  for (const l of lines) {
    if (l.sorted) addSorted(verdict, l.sorted);
    if (l.looked) verdict.set(l.looked.doc, l.looked.report);
    if (l.read) reads.push(l.read);
    if (l.read && !read.has(l.read.doc)) read.set(l.read.doc, l.read);   // the first read written counts, on every PC
    if (l.cited) cited.add(citeKey(l.cited.doc, l.cited.finding));
    if (l.tried) {
      const key = `${l.tried.step}:${l.tried.doc}`;
      tries.set(key, (tries.get(key) ?? 0) + 1);
    }
  }
  /** pages owed to findings by reads written, and not added yet */
  const owed = reads.flatMap((r) =>
    (r.owe ?? []).filter((o) => !cited.has(citeKey(r.doc, o.finding))).map((o) => ({ doc: r.doc, ...o })),
  );
  const triesOf = (step: 'look' | 'read', doc: string) => tries.get(`${step}:${doc}`) ?? 0;
  return { verdict, read, owed, tries: triesOf };
}

/** the fields a sort's reply is read for */
const SORT_KEYS = ['reports', 'unsure'];

/** what a report by an outside advisor is, as every prompt that names one words it */
export const ADVISOR_REPORTS = [
  'reports by an outside advisor or consultant: independent work prepared to advise on the transaction, such as a',
  'firm’s report, review, assessment, opinion or memo (legal, insurance, tax, environmental, a model audit, a market',
  'study or any other)',
].join(' ');
/** what is not one */
export const NOT_ADVISOR_REPORTS = [
  'Not the parties’ own records or the underlying deal documents (agreements, permits, models, board papers, the',
  'information memorandum).',
].join(' ');

const SORT_ASK = `Which of them are ${ADVISOR_REPORTS}? ${NOT_ADVISOR_REPORTS}`;

/** the prompt that sorts a part of the deal's paths */
function sortAsk(k: ReportKit, part: DocRecord[]) {
  const paths = part.map((r) => `${r.docId}: ${k.where(r)}`).join('\n');
  return [
    `These are files in the data room of a deal, each by its id and path:\n${paths}\n`,
    SORT_ASK,
    'List under "unsure" any whose path does not say either way.',
    'Reply as JSON: {"reports": ["an id", "another id"], "unsure": ["an id"]} with the ids of the files, or empty '
      + 'lists.',
  ].join('\n');
}

/** Step 1: the fast model sorts paths it has not seen. A part whose reply cannot be used is left for the next sweep. */
async function sort(k: ReportKit, todo: DocRecord[]) {
  const { sortPaths } = control.limits;
  for (let at = 0; at < todo.length; at += sortPaths) {
    const part = todo.slice(at, at + sortPaths);
    const prompt = sortAsk(k, part);
    const unusable = sortUnusable(part);
    const sources = part.map((rec) => ({ dealId: k.dealId, rec }));
    const lines = part.map((rec) => documentListingPart(k.dealId, rec.docId, `${rec.docId}: ${k.where(rec)}`));
    const preparation = prepareSources(sources, '', lines);
    const input = {
      kind: 'reportSort', operation: 'advisor-report' as const, split: true,
      model: k.models.fast, system: k.system, prompt, unusable, preparation,
    };
    let reply: Record<string, unknown> | null;
    try {
      reply = await k.ask(input, SORT_KEYS);
    } catch (e) {
      // A list to choose from cut off is no answer (decisions: Cut-off output).
      if (isCutOff(e)) continue;
      throw e;
    }
    if (!reply || (!('reports' in reply) && !('unsure' in reply))) continue;
    const pick = (x: unknown) => [...new Set(listOf(x))].filter((d): d is string => typeof d === 'string');
    const missing = preparation.missing;
    const docs = part.map((r) => r.docId).filter((id) => !missing.has(sourceKey(k.dealId, id)));
    const reports = pick(reply.reports).filter((id) => docs.includes(id));
    const unsure = pick(reply.unsure).filter((id) => docs.includes(id) && !reports.includes(id));
    if (docs.length) await k.say({ sorted: { docs, reports, unsure } });
  }
}

/**
 * Step 2: the fast model reads the first pages of a document its path left unclear. Null when it cannot say. Refused
 * as too long, it is asked again with fewer of its tracked changes listed, while any are (#1381).
 */
const look = (k: ReportKit, rec: DocRecord) => withFewerChanges((share) => lookOnce(k, rec, share));
async function lookOnce(k: ReportKit, rec: DocRecord, share: ChangeShare): Promise<boolean | null> {
  const s = await k.send(rec, share, 'fast');
  if (!s) return null;
  const answer = await workbookRangeRounds(await askReportType(k, rec, s), {
    prepare: k.prepareWorkbook,
    revise: async (prior) => {
      const target = prior.sent.find((doc) => doc.rec.docId === rec.docId);
      const page = prior.page ? withRangeCoverage(prior.page, prior.sent) : target;
      const next = await k.send(rec, share, 'fast', page);
      return next ? askReportType(k, rec, next, prior) : { sent: [], reply: null };
    },
  });
  const { reply } = answer;
  if (!reply || !('report' in reply)) return null;
  if (yes(reply.report)) return true;
  return reply.report === false || ['false', 'no'].includes(word(reply.report)) ? false : null;
}

async function askReportType(k: ReportKit, rec: DocRecord, s: SentDoc, prior?: RangeRevision) {
  const question = SORT_ASK.replace('Which of them are', 'Is it one of the');
  const shape = '{"report": true}';
  const contract = workbookReply({ shape, keys: ['report', 'ranges'] }, s.sent, !!k.prepareWorkbook);
  const body = [
    `Documents:\n${s.listing}\n`,
    `Read the first pages of ${rec.docId}. ${question}`,
    `Reply as JSON: ${contract.shape} or {"report": false}.`,
  ].join('\n');
  const prompt = rangeDispatchPrompt(body, s.sent, contract, prior);
  const input = {
    kind: 'reportLook', operation: 'advisor-report' as const, model: k.models.fast, system: k.system,
    files: s.files, preparation: s.preparation, prompt,
  };
  const reply = await k.ask(input, contract.keys, undefined, contract.shape).catch((error) => {
    if (isCutOff(error)) return null;
    throw error;
  });
  const sent = s.sent.filter(({ dealId, rec }) => preparedPresent(s.preparation, dealId, rec.docId));
  return { sent, reply };
}

/**
 * A read the service refused as too long (#49): a PDF of more pages than one section holds is read in sections
 * (docs/decisions.md); any other counts as the document's try, with the refusal kept in the notes.
 */
async function readTooLong(k: ReportKit, rec: DocRecord, before: ReadLine[], last: boolean, e: unknown) {
  if (!isTooLong(e)) throw e;
  if (canReadInSections(rec)) return readInSections(k, rec, before, last);
  noted(e, `reading ${rec.name}, which the service refused as too long`);
  return null;
}

/**
 * #49: A look the service refused as too long reads the report's first section, as it asks about its first pages.
 * Any other refusal counts as the document's try, with the refusal kept in the notes.
 */
async function lookTooLong(k: ReportKit, rec: DocRecord, e: unknown) {
  if (!isTooLong(e)) throw e;
  if (!canReadInSections(rec)) {
    noted(e, `looking at ${rec.name}, which the service refused as too long`);
    return null;
  }
  return look(sectionKit(k, sectionRanges(rec.pages ?? 0)[0]), rec).catch(tooLongIsNull);
}

/** a step's failure that is the document's own and counts as its try at once; any other is thrown */
function tooLongIsNull(e: unknown): null {
  if (isTooLong(e)) return null;
  throw e;
}

/** Step 1, under its claim: sort the paths not sorted yet */
async function sortFresh(k: ReportKit) {
  const st = stateOf(await k.lines());
  const fresh = k.docs.filter((r) => !st.verdict.has(r.docId));
  if (!fresh.length) return;
  const held = await k.claim(['reports:sort']);
  if (!held.length) return;
  try {
    await sort(k, fresh);
  } finally {
    await k.release(held);
  }
}

/** Step 2, each under its claim: look at each document its path left unclear */
async function lookUnclear(k: ReportKit) {
  const st = stateOf(await k.lines());
  const unclear = k.docs.filter((r) => st.verdict.has(r.docId) && st.verdict.get(r.docId) === null);
  for (const rec of unclear.filter((r) => st.tries('look', r.docId) < control.limits.describeTries)) {
    const held = await k.claim([`reports:look:${rec.docId}`]);
    if (!held.length) continue;
    try {
      const is = await look(k, rec).catch((e) => lookTooLong(k, rec, e));
      if (is === null) await k.say({ tried: { doc: rec.docId, step: 'look' } });
      else await k.say({ looked: { doc: rec.docId, report: is } });
    } finally {
      await k.release(held);
    }
  }
}

/** pages owed to findings by earlier reads: no call to the model; one still in two versions keeps waiting */
async function payOwed(k: ReportKit) {
  for (const o of stateOf(await k.lines()).owed) {
    if (await k.cite(o.finding, o.sources)) await k.say({ cited: { doc: o.doc, finding: o.finding } });
  }
}

/** a sweep's count: reports read, and findings raised by them */
interface Count { read: number; raised: number }

/** Write what a read came to. True when the model answered, which shows the service is taking calls. */
async function readDone(
  k: ReportKit, rec: DocRecord, got: ReadLine | 'not' | null, before: ReadLine[], count: Count, last: boolean,
) {
  if (got === 'not') {
    await k.say({ looked: { doc: rec.docId, report: false } });
    return true;
  }
  if (!got) {
    await k.say({ tried: { doc: rec.docId, step: 'read' } });
    // what it raised stands, so the next read lists it as covered and asks for the rest, while tries remain (#1212)
    if (!last) k.again?.();
    return true;
  }
  const current = got.current && k.docs.find((draft) => draft.docId === got.current);
  const currentName = current ? current.name : rec.name;
  const currentRenditions = k.family?.(rec.docId)?.currentRenditions ?? [];
  const pendingSibling = currentRenditions.some((id) => id !== rec.docId && !before.some(({ doc }) => doc === id));
  if (!pendingSibling) {
    for (const finding of got.dropped ?? []) await k.mark(finding, `No longer raised in ${currentName}`);
  }
  await k.say({ read: got });
  const isNew = (finding?: string) =>
    finding && !before.some((draft) => draft.issues.some((issue) => issue.finding === finding));
  count.read++;
  count.raised += got.issues.filter((x) => isNew(x.finding)).length;
  return true;
}

/** Read one report, under its claim. True when the model was asked and answered. */
async function readOne(k: ReportKit, rec: DocRecord, count: Count): Promise<boolean> {
  const version = k.family?.(rec.docId)?.versions?.find(({ renditions }) => renditions.includes(rec.docId));
  const claimId = version ? `version:${version.id}` : rec.docId;
  const held = await k.claim([`reports:read:${claimId}`]);
  if (!held.length) return false;
  // a read can outlast the claim's lease, so it is renewed while the read runs, as other long work renews its claim
  // one renewal at a time; it is waited for when the read ends, so it cannot land after the release and hold the
  // claim, or clear the claim of the read that follows
  let inFlight: Promise<unknown> | undefined;
  const renewing = setInterval(() => {
    inFlight ??= k.claim(held).catch((error) => noted(error, 'claiming reports')).finally(() => {
      inFlight = undefined;
    });
  }, control.timings.describeRenew);
  (renewing as { unref?: () => void }).unref?.();
  try {
    const now = stateOf(await k.lines());
    if (now.read.has(rec.docId)) return false;                       // another PC read it meanwhile
    const before = (k.earlier.get(rec.docId) ?? []).map((id) => now.read.get(id))
      .filter((draft): draft is ReadLine => draft !== undefined);
    const last = now.tries('read', rec.docId) >= control.limits.describeTries - 1;
    const got = await read(k, rec, before, last).catch((e) => readTooLong(k, rec, before, last, e));
    if (got === 'lost') return false;          // another PC took the read over, or this PC cannot send it
    return await readDone(k, rec, got, before, count, last);
  } finally {
    clearInterval(renewing);
    await inFlight;
    await k.release(held);
  }
}

/**
 * Step 3: every report not read yet, one at a time. Each read is shown the findings the reads before it raised, so two
 * reports that raise the same issue make one finding. The service out of reach stops the sweep. Any other failure may
 * be the document's (a file the service will not take) or the deal's (a usage limit, a bad key), so the sweep goes on
 * to the next report, and one that failed is the document's only if a later report is read: then it counts as that
 * document's try. Failures with none read after them stop the sweep with no try counted, to be tried again; a failing
 * report never holds up the rest.
 */
async function readAll(k: ReportKit, count: Count) {
  const st = stateOf(await k.lines());
  const due = (r: DocRecord) => st.verdict.get(r.docId) === true && !st.read.has(r.docId);
  const todo = k.docs.filter((r) => due(r) && st.tries('read', r.docId) < control.limits.describeTries);
  const failed: { doc: string; e: unknown }[] = [];
  for (const rec of todo) {
    try {
      if (!(await readOne(k, rec, count))) continue;
      for (const f of failed.splice(0)) await k.say({ tried: { doc: f.doc, step: 'read' } });
    } catch (e) {
      if (unreachable(e)) throw e;
      failed.push({ doc: rec.docId, e });
    }
  }
  if (failed.length) throw failed[0].e;
}

/**
 * One sweep over a deal: sort what has not been sorted, look at what could not be told, add the pages owed, and read
 * every report not read yet. Throws when the service fails; whatever was written by then stands.
 */
export async function sweep(k: ReportKit): Promise<Count> {
  await sortFresh(k);
  await lookUnclear(k);
  await payOwed(k);
  const count: Count = { read: 0, raised: 0 };
  await readAll(k, count);
  return count;
}
