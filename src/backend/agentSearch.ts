/**
 * The chat agent's search tool (agent.ts), a page at a time (#1102):
 * a page of documents read by the search helper on the fast model, and the deal's findings and Q&A log, the records
 * the app holds, with no model call.
 */
import { readUnits, renderUnits } from './citationUnits';
import { plainCited } from '../domain/citedValue';
import { noted } from '../ports/errorNotes';
import { STOPPED_TOOL, stoppedBy } from './agentStop';
import { int } from './lenient';
import type { Source } from '../domain/model';
import type { Earlier } from './service';
import { asData, type ListedLine, listedEntries, mergedByHandle } from './documentData';
import { pageOfList, type Page } from '../domain/page';
import { failureParts, failureText, resultError, type Failure } from '../domain/result';
import { interleave } from './meaningRanking';
import { orderRecordMeaning, type RecordKind, type RecordScores } from './meaningRecords';
import { rankRecords } from './recordSearch';
import { findPage } from './agentBatches';
import { qaRow, qaText } from './qaRow';
import type { AgentRun } from './agentRun';
import { forgetKeyOnThrow } from './agentSearched';
import { foundAt, withEarlierCoverage, withPlaces } from './agentRun';
import type { ChatDocumentRanking, Cited, DealDoc } from './agentKit';
import { findAsk, noun, quoted, shorten } from './agentPrompts';
import { oneLine } from '../domain/whitespace';

/** what each kind of search is called in its step and in what the main session is told */
const LABEL = {
  documents: 'documents',
  findings: 'findings',
  qa: 'Q&A',
  chat: 'the earlier messages of this conversation',
  all: 'documents, findings and Q&A',
} as const;
export type What = keyof typeof LABEL;

/** what a search asks for: of what, which page of it, and the query's words as they are compared */
/** `shown`: how many of the kinds searched listed something, counted as their result is put together */
interface Asked { what: What; page: number; words: Set<string>; query: string; shown: number }
/** what one search found, as it is put together: for the main session, for the step's result, and for the step */
interface Report {
  out: string[];
  said: string[];
  found: { where: string; quote: string }[];
  questions: string[];
}

const emptyReport = (): Report => ({ out: [], said: [], found: [], questions: [] });
/** the records of each deal, with the deal's name when there are several; `missed` the deals that could not be read */
type DealRecord = { deal: string; dealId: string };
type Gathered<T> = { all: (T & DealRecord)[]; missed: string[] };

/** the page a search asks for: a whole number of 1 or more, given as a number or its digits; page 1 otherwise */
export const pageNumber = (v: unknown): number => Math.max(1, int(v) ?? 1);

/**
 * One search, page `page` of its results; what it found, for the main session's next prompt. Throws only when the
 * service cannot be reached.
 */
export async function search(run: AgentRun, what: What, query: string, page = 1): Promise<string> {
  const key = `${what}|${oneLine(query).toLowerCase()}|${page}`;
  const which = page > 1 ? `page ${page} of ` : '';
  if (run.searched.has(key)) {
    return `You searched ${LABEL[what]} for ${which}${quoted(query)} already: the results are above. `
      + 'Ask for another page, search in other words, read a document, or answer.';
  }
  run.searched.add(key);
  const onPage = page > 1 ? ` · page ${page}` : '';
  const step = run.step({ kind: 'search', text: `Searched ${LABEL[what]} for ${quoted(query)}${onPage}` });
  const report = emptyReport();
  const asked: Asked = { what, page, query, words: run.kit.words(query), shown: 0 };
  await forgetKeyOnThrow(run, key, () => searchKinds(run, asked, report).catch((error: unknown) => {
    if (!stoppedBy(run, error)) throw error;
    noted(error, 'stopping search research');
    report.out.push(STOPPED_TOOL);
    report.said.push(STOPPED_TOOL);
  }));
  for (const id of report.questions) run.questionsShown.add(id);
  const found = report.found.length ? { found: report.found } : {};
  const noSuchPage = page > 1 && asked.shown === 0;
  Object.assign(step, { result: report.said.join(' · '), done: !noSuchPage || !run.kit.gapSearch }, found);
  const searched = noSuchPage ? `\n${asData(query)}\n` : quoted(query);
  const result = `You searched ${LABEL[what]} for ${searched}.\n${report.out.join('\n')}`;
  if (!noSuchPage) {
    run.rerunResult = () => { run.searched.delete(key); };
    return result;
  }
  run.searched.delete(key);   // a declined call is not "made already": asked again, it is declined again
  return run.refuse(result);
}

const searchKind = {
  documents: searchDocuments,
  findings: searchFindings,
  qa: searchQuestions,
  chat: searchChat,
};

async function searchKinds(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  if (asked.what !== 'all') return searchKind[asked.what](run, asked, report);   // "all" leaves out the chat
  await searchAll(run, asked, report);
}

/** Keep each kind's page intact so a deferred page can be requested by the same number. */
async function searchAll(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  const kinds = ['documents', 'findings', 'qa'] as const;
  const header = `You searched ${LABEL.all} for ${quoted(asked.query)}.`;
  const pages = kinds.map((kind) => `Ask for page ${asked.page} of "${kind}" to see its results.`);
  for (const [index, kind] of kinds.entries()) {
    const section = emptyReport();
    const page = { ...asked, shown: 0 };
    try {
      await searchKind[kind](run, page, section);
    } finally {
      const text = section.out.join('\n');
      const candidate = pages.map((previous, slot) => slot === index ? text : previous);
      if (Buffer.byteLength([header, ...candidate].join('\n')) <= run.pages.chars) {
        pages[index] = text;
        report.found.push(...section.found);
        report.questions.push(...section.questions);
      }
      asked.shown += page.shown;
      report.out.push(pages[index]);
      report.said.push(...section.said);
    }
  }
}

function unreachableRead(error: Extract<Failure, { kind: 'unreachable' }>): Error {
  return Object.assign(resultError(error), { stopCut: error.reason === 'stopped' });
}

function documentReadError(report: Report, error: Failure): void {
  if (error.kind === 'unreachable') throw unreachableRead(error);
  report.out.push(`Documents: ${error.message}.`);
  const { cause } = failureParts(error);
  if (cause) report.out.push(asData(cause));
  report.said.push(error.message);
}

function reportMeaning(report: Report, meaning: ChatDocumentRanking['meaning'], kind?: string): string {
  if (!meaning) return '';
  const counts = `Ranked by meaning: ${meaning.ranked} · Unranked: ${meaning.unembedded}`;
  const detail = kind
    ? `${kind} · ${counts}. Results combine keyword and meaning rankings.`
    : `${counts}. The unranked tail is in path/id order within each deal.`;
  report.said.push(kind ? `${kind} · ${counts}` : counts);
  report.out.push(detail);
  return detail;
}

function reportUnsighted(report: Report, count?: number) {
  if (!count) return;
  const note = `${count.toLocaleString('en-US')} candidates not sighted on this PC`;
  report.said.push(note);
  report.out.push(note);
}

function recordEmptyDocumentPage(
  report: Report, ranked: ChatDocumentRanking, asked: Asked, shown: Page<DealDoc>,
) {
  const none = ranked.meaning ? 'No eligible documents to search.' : 'Documents: none answers to these words.';
  const page = ranked.rows.length ? noPage('Documents', 'documents', asked, shown) : none;
  report.out.push(page);
  report.said.push(ranked.meaning ? '0 opened · 0 passages' : `${shown.total} listed · none opened`);
}

/**
 * The passages a helper's answer cites. A passage of a document the helper opened sits in that document's entry, with
 * its other passages, so the id is the code on the entry's lines and is shown once (#2020); one of a document no model
 * was given has no id and stays a plain line.
 */
function passageLines(run: AgentRun, sources: Source[], ids: string[]): ListedLine[] {
  return mergedByHandle(sources.map((source, index) => {
    const note = source.dealId ? run.familyNote({ dealId: source.dealId, rec: source }) : '';
    const quote = source.quote ? `: “${oneLine(source.quote)}”` : '';
    return { text: `${source.loc}${quote}${note}`, handle: ids[index] === '?' ? undefined : ids[index] };
  }));
}

/** A page of the shared document ranking, read by the search helper. */
async function searchDocuments(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  const { kit, question } = run;
  const { query } = asked;
  const ranked = await kit.ranking(question.deals, query);
  if (!ranked.ok) {
    documentReadError(report, ranked.error);
    return;
  }
  const { rows, meaning, filtered } = ranked.value;
  reportUnsighted(report, filtered);
  const coverage = reportMeaning(report, meaning);
  const shown = documentPage(run, rows, asked.page);
  if (!shown.items.length) {
    recordEmptyDocumentPage(report, ranked.value, asked, shown);
    return;
  }
  asked.shown++;
  const request = findAsk('these documents', query, question.message);
  const ask = coverage ? `${request}\n${coverage}` : request;
  const looked = await kit.readPage(question.deals, (await kit.models()).fast, ask, shown.items);
  if (!looked.ok) {
    documentReadError(report, looked.error);
    return;
  }
  const { reply, sent, comparisonNotices } = looked.value;
  if (comparisonNotices?.length) report.out.push(...comparisonNotices);
  const { text, sources } = await kit.fit(
    renderUnits(readUnits(reply.text).units, ' '), reply.sources as Cited[], sent,
    { withDeal: true, keepInvalid: true },
  );
  // what the helper opened was read by a model: it may be cited
  const openedDocs = sent.map(({ dealId, rec, workbook }) => {
    const opened = run.open(dealId, rec);
    opened.workbook = withEarlierCoverage(opened.workbook, workbook);
    return opened;
  });
  const ids = run.idsOf(sources);
  const lines = passageLines(run, sources, ids);
  for (const s of sources) report.found.push(foundAt(s));
  const opens = openedDocs.map((doc) => run.idOf(doc));
  const says = text ? ` It says:\n${asData(withPlaces(text, ids, sources))}` : ' They say nothing about it.';
  const passages = lines.length ? `\nPassages:\n${listedEntries(lines)}` : '';
  const page = pageLine('documents', asked, shown);
  const unread = notOpened(run, shown.items, sent);
  const families = run.familyBlocks(shown.items);
  report.out.push(`Documents: the helper opened ${opens.join(', ')}.${says}${passages}${unread}${families}\n${page}`);
  const passageCount = `${sources.length} ${noun(sources.length, 'passage')}`;
  const listed = meaning ? '' : `${shown.total} listed · `;
  report.said.push(`${listed}${sent.length} opened · ${passageCount}`);
}

/** page `page` of the documents' ranking: one call's batch of it, cut as a folder read's batches are */
const documentPage = (run: AgentRun, ranking: DealDoc[], page: number): Page<DealDoc> =>
  findPage(ranking, page, run.pages.width, run.kit.cleanDrafts);

/**
 * The documents of a page the helper did not open, because they could not be opened on this PC or the service took
 * them as too long to read with the rest (ai.ts `read`): named, so that the main session can read them (#1102)
 */
function notOpened(run: AgentRun, page: DealDoc[], sent: DealDoc[]): string {
  const left = page.filter((d) => !sent.some((s) => s.dealId === d.dealId && s.rec.docId === d.rec.docId));
  if (!left.length) return '';
  const paths = left.map((d) => run.retryPath(d)).join('; ');
  const why = 'could not be opened on this PC, or too long to read with the others';
  return `\nNot opened (${why}): ${paths}. Read them by id or path to see them.`;
}

/** the deal's findings ranked by the query's words, a page of them, each whole */
async function searchFindings(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  const deals = run.question.deals;
  const { all, missed } = await gather(run, (dealId) => run.kit.findings(dealId));
  const text = (f: (typeof all)[number]) => [f.title, ...f.body].join('\n');
  const ranked = await rankFound(run, asked, report, 'findings', all, text, text);
  const line = (f: (typeof all)[number]) =>
    `Finding “${f.title}” (${f.status}${f.deal ? `, ${f.deal}` : ''}): ${oneLine(f.body.join(' '))}`;
  const shown = pageOfList(ranked, asked.page, run.pages.searchPage, run.pages.chars, line);
  const listing = ranked.length
    ? listed('Findings', 'findings', asked, shown, line)
    : noneFound('Findings', 'none answers to these words', missed.length, deals.length);
  report.out.push(listing + await unread(run, 'Findings', missed));
  for (const f of shown.items) {
    report.found.push({ where: `Finding · ${f.title}`, quote: shorten(oneLine(f.body.join(' ')), 160) });
  }
  const some = missed.length ? ' · some could not be read' : '';
  report.said.push(missed.length === deals.length
    ? 'findings could not be read'
    : `${shown.items.length} ${noun(shown.items.length, 'finding')}${some}`);
}

/**
 * The conversation's earlier messages ranked by the query's words, a page of them as the chat agent's records are; the
 * chat's own earlier replies are model text, so the listing is data. The whole chat is searched, whatever of it the
 * model was sent.
 */
async function searchChat(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  const earlier = run.question.earlier ?? [];
  const found = rankRecords(earlier, asked.words, (message) => message.text, run.kit.recordWords);
  // a message longer than a page comes in parts, in order, so that each page can be sent; none of its text is cut off
  const ranked = found.flatMap((message) => inParts(message, run.pages.chars));
  // as written, so that a pasted text can be recovered exactly
  const line = (m: ChatPart) => `${m.role === 'me' ? 'Person' : 'Assistant'}${m.label}: ${m.text}`;
  const shown = pageOfList(ranked, asked.page, run.pages.searchPage, run.pages.chars, line);
  report.out.push(ranked.length
    ? listed('Earlier messages', 'chat', asked, shown, line)
    : noneFound('Earlier messages', 'no earlier message answers to these words', 0, 1));
  report.said.push(`${shown.items.length} earlier ${noun(shown.items.length, 'message')}`);
}

type ChatPart = Earlier[number] & { label: string };

/** a message as one record, or as parts of at most `bytes` UTF-8 bytes each, cut between characters */
function inParts(message: Earlier[number], bytes: number): ChatPart[] {
  if (Buffer.byteLength(message.text) <= bytes) return [{ ...message, label: '' }];
  const texts: string[] = [];
  let part = '';
  let used = 0;
  for (const char of message.text) {
    const size = Buffer.byteLength(char);
    if (used + size > bytes) {
      texts.push(part);
      part = '';
      used = 0;
    }
    part += char;
    used += size;
  }
  texts.push(part);
  return texts.map((text, i) => ({ ...message, text, label: ` (part ${i + 1} of ${texts.length})` }));
}

/** the deal's questions ranked by the query's words over their full rows, a page of them, each row in full */
async function searchQuestions(run: AgentRun, asked: Asked, report: Report): Promise<void> {
  const deals = run.question.deals;
  const { all, missed } = await gather(run, async (dealId) => byNumber(await run.kit.questions(dealId)));
  const text = (q: (typeof all)[number]) => [q.text ?? '', plainCited(q.response)].join('\n');
  const ranked = await rankFound(run, asked, report, 'qa', all, run.kit.gapSearch ? text : qaText, text);
  const row = (x: (typeof all)[number]) => qaRow(x, x.deal);
  const shown = pageOfList(ranked, asked.page, run.pages.searchPage, run.pages.chars, row);
  const listing = ranked.length
    ? listed('Q&A', 'qa', asked, shown, row, true)
    : noneFound('Q&A', 'no question answers to these words', missed.length, deals.length);
  report.out.push(listing + await unread(run, 'Questions', missed));
  for (const x of shown.items) {
    report.questions.push(x.id);
    const where = `Q${x.n}${plainCited(x.response).trim() ? ' · response received' : ''}`;
    report.found.push({ where, quote: shorten(oneLine(plainCited(x.response).trim() || x.text || ''), 160) });
  }
  const got = shown.items;
  const more = got.length > 4 ? ` and ${got.length - 4} more` : '';
  const named = got.slice(0, 4).map((x) => `Q${x.n}`).join(', ') + more;
  const which = got.length ? named : missed.length === deals.length ? 'questions could not be read' : 'no questions';
  report.said.push(which + (missed.length && missed.length < deals.length ? ' · some could not be read' : ''));
}

/** Preserve both rankings and page their union, with unembedded non-keyword matches at the end. */
async function rankFound<T extends DealRecord & { id: string }>(
  run: AgentRun, asked: Asked, report: Report, kind: 'qa' | 'findings', records: T[],
  keywords: (record: T) => string, passage: (record: T) => string,
): Promise<T[]> {
  const keyword = rankRecords(records, asked.words, keywords, run.kit.recordWords);
  const meaning = run.kit.recordMeaning;
  if (!meaning || !records.length) return keyword;
  const scope: RecordKind = run.kit.gapSearch ? 'asked' : kind;
  const scores = new Map<string, RecordScores>();
  for (const dealId of run.question.deals) {
    const inventory = records.filter((record) => record.dealId === dealId);
    if (!inventory.length) continue;
    const ranked = await meaning(dealId, scope, asked.query, inventory.map((record) => ({
      id: record.id, text: passage(record),
    })));
    if (ranked) scores.set(dealId, ranked);
  }
  if (!scores.size) return keyword;
  const combined = new Map(records.flatMap((record) => {
    const score = scores.get(record.dealId)?.get(record.id);
    return score === undefined ? [] : [[record.id, score]];
  }));
  const { scored, tail } = orderRecordMeaning(records, combined);
  reportMeaning(report, { ranked: scored.length, unembedded: tail.length }, LABEL[kind]);
  return [...new Set([...interleave([keyword, scored]), ...tail])];
}

/** a deal's questions in the order of their numbers, so that equal matches keep that order; null as it came */
function byNumber<T extends { n?: number }>(questions: T[] | null): T[] | null {
  return questions ? [...questions].sort((a, b) => (a.n ?? 0) - (b.n ?? 0)) : null;
}

/** "there is 1 page", "there are 3 pages" */
const pagesThere = (pages: number) => (pages === 1 ? 'there is 1 page' : `there are ${pages} pages`);

/**
 * A page of a kind of record, under its heading, with which page it is and how many there are; one past the last
 * says how many there are. Searching everything names the kind the next page is asked for by.
 */
function listed<T>(
  heading: string, kind: What, asked: Asked, shown: Page<T>, line: (x: T) => string, own = false,
): string {
  if (!shown.items.length) return noPage(heading, kind, asked, shown);
  asked.shown++;
  const lines = shown.items.map(line).join('\n');
  return `${heading}:\n${own ? lines : asData(lines)}\n${pageLine(kind, asked, shown)}`;
}

/** how a search of everything names a kind, so that the next page is asked for by it */
const kindOf = (kind: What, asked: Asked) => (asked.what === 'all' ? ` of "${kind}"` : '');

/** which page this is of how many, and the next page to ask for while there is one */
function pageLine<T>(kind: What, asked: Asked, shown: Page<T>): string {
  const next = shown.page < shown.pages ? ` Ask for page ${shown.page + 1}${kindOf(kind, asked)} for more.` : '';
  return `Page ${shown.page} of ${shown.pages}.${next}`;
}

/** a page past the last: how many pages there are */
function noPage<T>(heading: string, kind: What, asked: Asked, shown: Page<T>): string {
  return `${heading}: no page ${shown.page}${kindOf(kind, asked)}: ${pagesThere(shown.pages)}.`;
}

/**
 * The catch-up tool: each deal's brief on its open findings, named by deal when there are several, one deal at a time.
 * The brief is one model call, which is not made again while the deal's findings are unchanged (ai.ts dealBrief). A
 * deal whose findings cannot be read just now is named as such, as a search of findings does, never taken for empty.
 */
export async function catchUp(run: AgentRun, page = 1): Promise<string> {
  const { kit, question } = run;
  const step = run.step({ kind: 'search', text: 'Caught up on the open findings' });
  const multi = question.deals.length > 1;
  const parts: string[] = [];
  const said: string[] = [];
  for (const dealId of question.deals) {
    const heading = multi ? `${await kit.dealName(dealId)}:` : '';
    const { paragraphs, result, fence } = await catchUpDeal(run, dealId);
    const chunk = paragraphs.join('\n');
    const texts = Buffer.byteLength(chunk) <= run.pages.chars ? [chunk] : paragraphs;
    for (const text of texts) {
      const excerpt = fence ? asData(text) : text;
      parts.push(heading ? `${heading}\n${excerpt}` : excerpt);
    }
    said.push(heading ? `${heading} ${result}` : result);
  }
  Object.assign(step, { result: said.join(' · '), done: true });
  const shown = pageOfList(parts, page, run.pages.searchPage, run.pages.chars, (text) => `${text}\n`);
  const heading = 'The catch-up on the open findings:';
  if (!shown.items.length) return run.refuse(`${heading} There is no page ${page}.`);
  const pages = shown.pages > 1 ? ` Page ${page} of ${shown.pages}.` : '';
  return `${heading}${pages}\n${shown.items.join('\n\n')}`;
}

type Brief = { paragraphs: string[]; result: string; fence?: true };

async function catchUpDeal(run: AgentRun, dealId: string): Promise<Brief> {
  if (run.progress.stopped) {
    return { paragraphs: ['not briefed, since the person stopped the research.'], result: 'stopped' };
  }
  try {
    return await briefOf(run, dealId);
  } catch (error) {
    if (!stoppedBy(run, error)) throw error;
    noted(error, 'stopping a brief');
    return { paragraphs: [STOPPED_TOOL], result: 'stopped' };
  }
}

/** one deal's brief, for the main session (`text`) and for the step (`result`); throws when the service is down */
async function briefOf(run: AgentRun, dealId: string): Promise<Brief> {
  if (!await run.kit.findings(dealId)) {
    return { paragraphs: ['its findings could not be read just now.'], result: 'findings could not be read' };
  }
  const brief = await run.kit.brief(dealId);
  if (brief.ok) {
    const count = brief.value.length;
    const result = count ? `${count} ${noun(count, 'paragraph')}` : 'no open findings';
    return count ? { paragraphs: brief.value, result, fence: true }
      : { paragraphs: ['no open findings.'], result };
  }
  if (brief.error.kind === 'unreachable') throw unreachableRead(brief.error);
  const why = failureText(brief.error);
  return { paragraphs: [`the catch-up could not be written: ${why}.`], result: 'could not be written' };
}

/**
 * Every deal's records, each with its deal's name when the question is about several deals. A deal whose records
 * cannot be read just now is `missed`, in the order the reads failed.
 */
async function gather<T>(run: AgentRun, read: (dealId: string) => Promise<T[] | null>): Promise<Gathered<T>> {
  const { kit, question } = run;
  const multi = question.deals.length > 1;
  const missed: string[] = [];
  const perDeal = await Promise.all(question.deals.map(async (dealId) => {
    const deal = multi ? await kit.dealName(dealId) : '';
    const records = await read(dealId);
    if (!records) missed.push(dealId);
    return (records ?? []).map((x) => ({ ...x, deal, dealId }));
  }));
  return { all: perDeal.flat(), missed };
}

/**
 * What a search of records says when none answers: only the heading when no deal's records could be read (the deals
 * are named after it), and otherwise that none answers, in the deals that could be read when some could not.
 */
function noneFound(heading: string, none: string, missed: number, deals: number): string {
  if (missed === deals) return `${heading}:`;
  return missed ? `${heading}: ${none} in the deals that could be read.` : `${heading}: ${none}.`;
}

/** the deals whose records could not be read just now, named, so that the answer does not take them for empty */
async function unread(run: AgentRun, what: string, missed: string[]): Promise<string> {
  if (!missed.length) return '';
  const names = await Promise.all(missed.map((dealId) => run.kit.dealName(dealId)));
  return `\n${what} in ${names.join(', ')} could not be read just now.`;
}
