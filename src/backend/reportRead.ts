/**
 * Step 3 of the third-party reports sweep (reports.ts): the standard model reads one report through for the issues it
 * raises, and each issue becomes a finding, unless a finding on the deal already covers it.
 */
import { knownUnusable, reportReadFamily, survivingReportHandles } from './reportsKit';
import { readUnits, renderUnits, UNIT_RULE, UNIT_SHAPE } from './citationUnits';
import { answerProblem } from './quoteCheck';
import type { DocRecord } from './documents';
import type { Cited, Sent } from './agentKit';
import { workbookCellKey } from './workbookReads';
import { keepsSourcePlaces } from '../domain/cite';
import type { Source } from '../domain/model';
import { noted } from '../ports/errorNotes';
import { asData, asRecords, ID_ON_MARKERS } from './documentData';
import { unusableTextLists } from './retryReason';
import { overlongText } from './overlongText';
import { list as listOf, modelStrings, tagDigits, PARAGRAPH_SEAM } from './lenient';
import { checkedIssues, type CheckedIssue } from './reportCheckedIssues';
import { readEveryWorkbookRange } from './workbookRangeRounds';
import { isCutOff, withFewerChanges } from './limits';
import {
  type ReportKit, type ReadLine, type ReadIssue, type Known, type Issue, type SentDoc,
  yes,
} from './reportTypes';

/** sentences of one paragraph, written out for the model */
const sentences = (...parts: string[]) => parts.join(' ');

/** the opening of the prompt: what to list, and what to leave out */
function issuesAsk(k: ReportKit, id: string) {
  const what = sentences(
    `${id} is a report by an outside advisor or consultant on this deal.`,
    'List every issue the advisor raises in it: anything they flag as a problem, risk, concern, shortfall,',
    'non-compliance, a missing, expired or doubtful permit, consent or license, or a point still open.',
    'Where it is unclear whether something is an issue, list it.',
    'Leave out notes on the limits of the advisor’s own work, such as what they could not verify because of their',
    'scope or method ("as this was desktop research we could not verify the soil quality"),',
    'and their plain description of the project.',
  );
  const how = sentences(
    'Write each issue up as a finding: a one-line "title",',
    `a "workstream" (one of ${k.workstreams.join(' | ')}, or "" when unsure),`,
    `a "body" of one or two paragraphs that names the advisor and says what they raised: ${UNIT_SHAPE}.`,
    `and "sources" citing the page of ${id} where it is raised.`,
    UNIT_RULE,
    'Give a verbatim quote for each source, including covered and still-raised issues.',
  );
  return `${what}\n${how}`;
}

/** the deal's findings, so an issue one already covers is named rather than raised again: each by its id (#1162) */
function knownAsk(id: string, known: Known[]) {
  if (!known.length) return '';
  const mark = (f: Known) => (f.deleted ? ' (deleted)' : f.closed ? ' (closed)' : '');
  const listed = asRecords(known.map((f) => ({ id: f.id, text: `${f.title}${mark(f)}` })));
  const rule = sentences(
    'An issue an open finding, or one marked (deleted), already covers is given as {"covered": "<finding id>"}',
    `with its "sources", the page of ${id} where it is raised, and nothing else.`,
    'An issue only a finding marked (closed) covers is written up in full like any other,',
    'with "earlier": "<finding id>".',
  );
  return `\n\nThese findings are already on the deal. ${ID_ON_MARKERS}\n${listed}\n${rule}`;
}

const earlierHandle = (digits: string | number) => `E${digits}`;

/** Which of the other drafts raised which listed issues, an empty read included (#1802). */
function draftResults(drafts: ReadLine[], before: ReadIssue[]) {
  const labels = (draft: ReadLine) => draft.issues.map((issue) => {
    const key = issue.finding ?? issue.covered;
    return before.findIndex((x) => x === issue || (key !== undefined && (x.finding ?? x.covered) === key)) + 1;
  }).filter((n) => n > 0).map(earlierHandle);
  return drafts.map((draft) => `${draft.doc}: ${labels(draft).join(', ') || 'no issues'}`).join('\n');
}

/** The issues seen so far in the family's other drafts, and what each draft raised. */
function earlierAsk(id: string, before: ReadIssue[] | undefined, drafts: ReadLine[]) {
  if (!drafts.length) return '';
  const results = `\n\nWhat each other draft raised:\n${asData(draftResults(drafts, before ?? []))}`;
  if (!before?.length) return results;
  // an earlier draft's issue is no saved record with an id of its own: it keeps its per-prompt label (#1162)
  const listed = before.map((x, i) => `${earlierHandle(i + 1)}: ${x.title}`).join('\n');
  const rule = sentences(
    'An issue another draft raised that this report also raises is given as {"still": "E2"}',
    `with its "sources", the page of ${id} where it is raised now, and nothing else.`,
    'Put in "dropped" the E numbers of those this report no longer raises only when this is the current draft.',
  );
  return `${results}\n\nOther drafts of this report raised these issues:\n${asData(listed)}\n${rule}`;
}

/** the reply's shape */
function replyAsk(id: string, before: ReadIssue[], family: boolean) {
  const source = (page: number) => `"sources": [{"doc": "${id}", "page": ${page}, "quote": "…"}]`;
  const pastOnly = family ? ', "pastOnly": false' : '';
  const full = `{"title": "…", "workstream": "…", "body": ["…"], ${source(12)}${pastOnly}}`;
  const still = before?.length ? `, {"still": "E1", ${source(8)}}` : '';
  const dropped = before?.length ? '"dropped": ["E1"], ' : '';
  const advisor = sentences(
    'Also give "advisor": who wrote the report, in a few words (such as "the independent engineer").',
    `If ${id} is not in fact a report by an outside advisor, reply {"report": false}.`,
  );
  const order = 'Give every issue, in the order the report raises them.';
  const issues = `[${full}, {"covered": "<finding id>", ${source(30)}${pastOnly}}${still}]`;
  const droppedPart = dropped ? `, ${dropped.replace(/, $/, '')}` : '';
  const current = family ? ', "current": "the current draft document id, or null when unclear"' : '';
  const shape = `Reply as JSON: {"advisor": "…", "issues": ${issues}${droppedPart}${current}}`;
  return `\n${advisor}\n${order}\n${shape}`;
}

/** Where a read has got to, as the prompt needs it. */
interface ReadAt { k: ReportKit; s: SentDoc; prior: ReadIssue[]; before: ReadLine[] }

/** The prompt that reads a report's issues. */
function readAsk(
  { k, s, prior, before }: ReadAt, known: Known[], family: ReturnType<NonNullable<ReportKit['family']>>,
) {
  const id = s.sent[0].rec.docId;
  const block = family && (family.prepared?.part.text ?? asData(family.text));
  const clues = block ? `${block}\nUse the chosen current draft when named. Otherwise decide which `
    + 'draft is current from the family clues. State its document id as "current", or null when unclear. '
    + 'When reading a different draft and prior results include the current draft, use "pastOnly": true on a '
    + 'new or covered issue only if the current draft no longer raises it.\n\n' : '';
  const body = issuesAsk(k, id) + knownAsk(id, known) + earlierAsk(id, prior, before);
  return `Documents:\n${s.listing}\n\n${clues}${body}${replyAsk(id, prior, !!family)}`;
}

/** A finding raised in more than one draft is listed once. */
function priorIssues(reads: ReadLine[]): ReadIssue[] {
  const found = new Set<string>();
  return reads.flatMap(({ issues }) => issues.filter((issue) => {
    const id = issue.finding ?? issue.covered;
    if (!id) return true;
    if (found.has(id)) return false;
    found.add(id);
    return true;
  }));
}

/** the title as the model wrote it; a blank one is none (#1215) */
const titleOf = (row: Record<string, unknown>) => (typeof row.title === 'string' && row.title.trim() ? row.title : '');

/** Issues and citations collected across one report. */
export class ReportRead {
  issues: ReadIssue[] = [];
  private readonly raisedOn = new Map<string, SentDoc>();
  advisor = '';
  /** findings of the earlier draft's issues this draft no longer raises */
  dropped = new Set<string>();
  current: string | null = null;
  /** issues given with no page that opens */
  unplaced = 0;
  /** pages that could not be added to a finding now: a later sweep adds them */
  owe = new Map<string, Source[]>();

  constructor(
    readonly k: ReportKit,
    readonly rec: DocRecord,
    public s: SentDoc,
    readonly before: ReadLine[],
  ) {
    this.prior = priorIssues(before);
    this.priorByHandle = new Map(this.prior.map((issue, index) => [earlierHandle(index + 1), issue]));
  }

  readonly prior: ReadIssue[];
  private readonly priorByHandle: ReadonlyMap<string, ReadIssue>;

  private priorIssue(tag: unknown): ReadIssue | undefined {
    const digits = tagDigits(tag, 'E');
    return digits === null ? undefined : this.priorByHandle.get(earlierHandle(digits));
  }

  /** the places in the report a row cites, kept only where they open */
  async placed(row: Record<string, unknown>) {
    return (await this.k.fit('', row.sources as Cited[], this.s.sent)).sources;
  }

  /** add the report's pages to a finding's sources; one that cannot be added now is owed */
  async cite(id: string, places: Source[]) {
    if (!places.length || (await this.k.cite(id, places))) return;
    this.owe.set(id, [...(this.owe.get(id) ?? []), ...places]);
  }

  /** One row of a reply. False when a finding could not be written: the read is not done, and is asked again. */
  async take(row: Record<string, unknown>, issue: CheckedIssue, known: Known[]): Promise<boolean> {
    switch (issue.kind) {
      case 'still':
        await this.cite(issue.id, await this.placed(row));
        this.issues.push(issue.raised);
        return true;
      case 'covered':
        await this.covered(row, issue.finding);
        return true;
      case 'unplaced':
        this.unplaced++;
        return true;
      case 'written':
        return this.raise(row, issue, known);
    }
  }

  /** Retain the model's wording for an issue that cannot be placed under a title. */
  private noteUntitled(row: Record<string, unknown>) {
    noted(new Error(`Issue has no text title: ${JSON.stringify(row)}`), `reading issues in ${this.rec.name}`);
  }

  /** Classify a reply row before fitting its sources or writing any changes. */
  issueOf(row: Record<string, unknown>, known: Known[]) {
    // an issue the earlier draft raised and this one still does: the report's page is added to its finding
    const was = this.priorIssue(row.still);
    const stillAt = was?.finding ?? was?.covered;
    if (was && stillAt) {
      return { kind: 'still', id: stillAt, raised: was } as const;
    }
    const covering = known.find((f) => f.id === row.covered);
    const title = titleOf(row);
    // one only a closed finding covers is raised again, so it must come written out: as covered only, it has no page
    if (covering?.closed && !covering.deleted && !title) return { kind: 'untitled' } as const;
    if (covering && !(covering.closed && title)) return { kind: 'covered', finding: covering } as const;
    if (!title) return { kind: 'untitled' } as const;
    const body = renderUnits(readUnits(row.body).units, PARAGRAPH_SEAM);
    if (!body) return { kind: 'unplaced' } as const;
    return { kind: 'written', title, body, covering } as const;
  }

  /** an issue a finding already covers raises none, whatever else the reply gives with it */
  async covered(row: Record<string, unknown>, f: Known) {
    // the report is a source of the finding that covers its issue, whoever raised it; a deleted one is left as it is
    if (!f.deleted) await this.cite(f.id, await this.placed(row));
    // a finding this read's report raised itself, in a read that did not finish, is its own: a later draft that drops
    // it marks it
    const own = f.report === this.rec.docId;
    this.issues.push(own ? { title: f.title, finding: f.id } : { title: f.title, covered: f.id });
    // an own finding from an earlier try of this read is older-only too, when the current draft does not raise it
    if (own) this.markPastOnly(row, f.id);
  }

  /** A written issue needs text and a page of the report a person can open. */
  async fitWritten(row: Record<string, unknown>, body: string) {
    const fitted = await this.k.fit(body, row.sources as Cited[], this.s.sent);
    return fitted.text && fitted.sources.length ? fitted : null;
  }

  /** a new issue: a finding of its own */
  async raise(
    row: Record<string, unknown>,
    { title, body, covering }: { title: string; body: string; covering?: Known },
    known: Known[],
  ): Promise<boolean> {
    const k = this.k;
    const fitted = await this.fitWritten(row, body);
    if (!fitted) {
      this.unplaced++;
      return true;
    }
    // #2248: Keep distinct issues at one place within a page, but never raise that place on another page.
    if (this.s.sent[0]?.workbook) {
      const cells = fitted.sources.map(({ loc }) => workbookCellKey(loc) ?? loc);
      const places = JSON.stringify([...new Set(cells)].sort());
      const page = this.raisedOn.get(places);
      if (page && page !== this.s) return true;
      this.raisedOn.set(places, this.s);
    }
    // every issue is its own finding, with a plain unique id: two of one title never meet
    const id = k.newId();
    const issue: Issue = {
      title,
      report: this.rec.docId,
      workstream: k.workstreamOf(row.workstream),
      body: fitted.text.split(PARAGRAPH_SEAM).filter((p) => p.trim()),
      sources: fitted.sources,
    };
    // a closed finding on the same issue is named, by its id: with none named, the one given as covering it
    const was = known.find((f) => f.id === row.earlier) ?? covering;
    if (was?.closed && !was.deleted) issue.earlier = was.id;
    if (!(await k.raise(id, issue))) return false;
    this.issues.push({ title, finding: id });
    this.markPastOnly(row, id);
    return true;
  }

  /** #1802: A current draft may have been read before the draft reporting an older issue. */
  private markPastOnly(row: Record<string, unknown>, finding: string): void {
    if (row.pastOnly !== true || this.current === this.rec.docId) return;
    if (this.before.some((draft) => draft.doc === this.current)) this.dropped.add(finding);
  }

  /** each row of a reply, in order. False when a finding could not be written */
  async takeAll(rows: unknown[], known: Known[]) {
    for (const checked of checkedIssues(this, rows, known)) {
      if (checked.row) {
        if (!(await this.take(checked.row, checked.issue, known))) return false;
        continue;
      }
      noted(new Error(checked.problem), 'reading a report issue');
      if (checked.untitled) {
        this.noteUntitled(checked.untitled);
        this.unplaced++;
      }
    }
    return true;
  }

  /** what the reply says beside its issues: who wrote the report, and which of the earlier draft's it drops */
  heard(reply: Record<string, unknown>) {
    const said = reply.advisor;
    const advisor = typeof said === 'string' && said.trim() ? said : '';
    if (advisor && !this.advisor) this.advisor = advisor;
    const family = this.k.family?.(this.rec.docId);
    const accepted = survivingReportHandles(this.s, this.k.dealId, family?.handles ?? []);
    const current = [family?.selected, reply.current].find((id): id is string =>
      typeof id === 'string' && (id === this.rec.docId || accepted.includes(id)));
    this.current = current ?? null;
    if (family && this.current !== this.rec.docId) return;
    for (const tag of modelStrings(reply, 'dropped')) {
      const f = this.priorIssue(tag)?.finding;
      if (f) this.dropped.add(f);
    }
  }

  /** the line to write: only what this draft raises itself, so each draft's read says what that draft raised */
  line(): ReadLine {
    const owe = [...this.owe].map(([finding, sources]) => ({ finding, sources }));
    return {
      doc: this.rec.docId,
      ...(this.current ? { current: this.current } : {}),
      advisor: this.advisor,
      issues: this.issues,
      ...(this.before.length ? { compared: this.before.map(({ doc }) => doc), dropped: [...this.dropped] } : {}),
      ...(this.unplaced ? { unplaced: this.unplaced } : {}),
      ...(owe.length ? { owe } : {}),
    };
  }
}

type KeptIssue = { link?: string; title?: string; body?: string; sources: Source[] };

/**
 * The usable issues of a reply: a covered or still-raised one is named by its finding, a written one by its title and
 * body, and counts only if its sources open.
 */
async function usableIssues(r: ReportRead, known: Known[], reply: Record<string, unknown>) {
  const kept: KeptIssue[] = [];
  for (const checked of checkedIssues(r, listOf(reply.issues), known)) {
    if (!checked.row) continue;
    const { row, issue } = checked;
    if (issue.kind === 'still') kept.push({ link: `still:${issue.id}`, sources: await r.placed(row) });
    else if (issue.kind === 'covered') {
      kept.push({ link: `covered:${issue.finding.id}`, sources: await r.placed(row) });
    } else if (issue.kind === 'written') {
      const fitted = await r.fitWritten(row, issue.body);
      if (fitted) kept.push({ title: issue.title, body: issue.body, sources: fitted.sources });
    }
  }
  return kept;
}

/** a written issue is carried by one with its body, or with its title when no other original issue shares it */
function carriesWritten(was: KeptIssue, now: KeptIssue, titleIsUnique: boolean): boolean {
  const sameIssue = !now.link && (was.body === now.body || (titleIsUnique && was.title === now.title));
  return sameIssue && keepsSourcePlaces(was.sources, now.sources);
}

/** The places of a finding's covered or still-raised rows together: a correction may merge or split such rows. */
function placesByLink(issues: KeptIssue[]): Map<string, Source[]> {
  const byLink = new Map<string, Source[]>();
  for (const issue of issues.filter(({ link }) => link)) {
    byLink.set(issue.link!, [...(byLink.get(issue.link!) ?? []), ...issue.sources]);
  }
  return byLink;
}

/** Each original finding row keeps its finding and places; each written issue is carried by its own entry. */
function allIssuesCarried(original: KeptIssue[], corrected: KeptIssue[]): boolean {
  const nowPlaces = placesByLink(corrected);
  const linkKept = [...placesByLink(original)].every(([link, places]) =>
    nowPlaces.has(link) && keepsSourcePlaces(places, nowPlaces.get(link)!));
  const spare = corrected.filter(({ link }) => !link);
  const written = original.filter(({ link }) => !link);
  return linkKept && written.every((issue) => {
    const unique = written.filter(({ title }) => title === issue.title).length === 1;
    const at = spare.findIndex((now) => carriesWritten(issue, now, unique));
    if (at < 0) return false;
    spare.splice(at, 1);
    return true;
  });
}

/**
 * A citation correction replaces the readable report reply only if each usable issue of that reply is carried by its
 * own entry of the correction. A correction may retitle or reword an issue to fix its citations, but never swaps one
 * issue for a copy of another.
 */
function completeIssues(r: ReportRead, known: Known[]) {
  return async (original: Record<string, unknown>, corrected: Record<string, unknown>): Promise<boolean> => {
    const was = await usableIssues(r, known, original);
    const now = await usableIssues(r, known, corrected);
    return allIssuesCarried(was, now);
  };
}

/** the report's issues from the model in one call; a reply cut off at the length limit comes back with `cut` */
async function ask(r: ReportRead, known: Known[]) {
  const k = r.k;
  const family = reportReadFamily(k, r.rec.docId, r.s.preparation);
  const range = r.s.sent[0]?.workbook?.range;
  const scope = range ? `\n\nList issues only from grid block ${JSON.stringify(range)}. The outline is context.` : '';
  const prompt = readAsk(r, known, family) + scope;
  const keys = ['issues', 'report'];
  // a reply citing a document other than the report, naming a finding it was not shown, or with a text over the
  // target for a cell, is asked again (#1162)
  // the family clues name the other drafts, so "current" may name one of them, though no citation may (#1802)
  const knownIds = knownUnusable(known, keys);
  const shown = known.map((finding) => finding.id);
  const unusable = async (text: string) => {
    const named = survivingReportHandles(r.s, k.dealId, family?.handles ?? []);
    return (await k.unusable(r.s.sent, keys, shown, named)(text)) || knownIds(text) || overlongText(text);
  };
  const input = {
    kind: 'report', operation: 'advisor-report' as const, split: true, model: k.models.standard,
    system: k.system, files: r.s.files, preparation: r.s.preparation, prompt, unusable,
  };
  // a reply with no issues list is sent back with what is wrong, once (#1212); "advisor" is a key too, so a reply with
  // only it is such a reply, not one that cannot be read
  const sentBack = {
    usable: hasIssuesOrIsNotReport,
    wrong: NO_ISSUES,
    complete: completeIssues(r, known),
    citations: (reply: Record<string, unknown>) => checkReportCitations(r, reply, known),
  };
  try {
    return {
      reply: await k.ask(input, [...keys, 'advisor'], sentBack), cut: false, rows: [] as unknown[], model: input.model,
      text: undefined as string | undefined, unusable,
    };
  } catch (e) {
    if (!isCutOff(e)) throw e;
    const partial = (e as { partial?: { issues?: unknown } | null }).partial;
    const text = (e as { text?: string }).text;
    return { reply: null, cut: true, rows: listOf(partial?.issues), model: input.model, text, unusable };
  }
}

function citableIssue(issue: ReturnType<ReportRead['issueOf']>, text: string): boolean {
  return issue.kind === 'written' ? !!text : issue.kind === 'still' || issue.kind === 'covered';
}

/** Covered and still-raised issues supply places only; new issues also supply a cited body. */
async function checkReportCitations(r: ReportRead, reply: Record<string, unknown>, known: Known[]) {
  const problems: string[] = [];
  let supported = false;
  for (const checked of checkedIssues(r, listOf(reply.issues), known)) {
    if (!checked.row) {
      problems.push(checked.problem);
      continue;
    }
    const { row, issue, index } = checked;
    const written = issue.kind === 'written';
    const text = written ? issue.body : '';
    const fitted = await r.k.fit(text, row.sources as Cited[], r.s.sent);
    if (fitted.sources.length && citableIssue(issue, fitted.text)) supported = true;
    const problem = answerProblem(['written', 'unplaced'].includes(issue.kind) ? row : null, 'body', fitted);
    if (problem) problems.push(`Issue ${index + 1}: ${problem}`);
  }
  const noIssues = Array.isArray(reply.issues) && reply.issues.length === 0;
  return { problem: problems.join(' ') || null, usable: supported || noIssues || notReport(reply) };
}
/** a reply that says the document is not a report by an outside advisor, and gives no issues */
const notReport = (reply: Record<string, unknown>) => 'report' in reply && !yes(reply.report) && !('issues' in reply);

const NO_ISSUES = 'the reply has no "issues" list; give "issues": [] when the report raises none';
/** a reply is a read when its issues are a list (an empty one says there are none) or it says the file is no report */
const hasIssuesOrIsNotReport = (reply: Record<string, unknown> | null) =>
  reply === null || Array.isArray(reply.issues) || notReport(reply);

/**
 * A reply cut off keeps its entries before the last, which may be cut in two (#1162). One naming a finding it was not
 * shown or a document it was not given fails the whole prefix. The read is not finished either way: one try is counted.
 */
async function raiseBeforeCut(r: ReportRead, got: Awaited<ReturnType<typeof ask>>, known: Known[]) {
  const kept = got.rows.slice(0, -1);
  if (!kept.length) return;
  const prefix = JSON.stringify({ issues: kept });
  const said = unusableTextLists({ issues: kept }) || await got.unusable(prefix);
  if (said) return r.k.kept(got.text ?? prefix, said, got.model);
  await r.takeAll(kept, known);
}

/**
 * Read one report. Returns the line to write; `'not'` when the model says it is not a report; `'lost'` when this PC
 * cannot send it; or null when the read could not finish (a reply that cannot be read, or one cut off at the length
 * limit, or a finding that could not be written): nothing is written then, and the next sweep reads it again. Throws
 * when the service fails.
 */
export async function read(
  k: ReportKit, rec: DocRecord, before: ReadLine[], last: boolean,
): Promise<ReadLine | 'not' | 'lost' | null> {
  const known = await k.findings();
  return withFewerChanges(async (share) => {
    const s = await k.send(rec, share, 'standard');
    if (!s) return 'lost';
    return readReportRanges(new ReportRead(k, rec, s, before), known,
      (page) => k.send(rec, share, 'standard', page), last);
  });
}

async function readReportRanges(
  r: ReportRead, known: Known[], send: (page: Sent) => Promise<SentDoc | null>, last: boolean,
): Promise<ReadLine | 'not' | null> {
  const rounds: { sent: SentDoc; got: Awaited<ReturnType<typeof ask>> }[] = [];
  await readEveryWorkbookRange(r.s, r.k.prepareWorkbook, send, async (sent) => {
    r.s = sent;
    const got = await ask(r, known);
    rounds.push({ sent, got });
    return got.reply;
  });
  let report = false;
  for (const { sent, got } of rounds) {
    r.s = sent;
    if (got.cut) await raiseBeforeCut(r, got, known);
    if (!got.reply || !hasIssuesOrIsNotReport(got.reply)) return null;
    if (notReport(got.reply)) continue;
    report = true;
    r.heard(got.reply);
    if (!(await r.takeAll(listOf(got.reply.issues), known))) return null;
  }
  if (!report) return 'not';
  if (rounds.length > 1) retainRaisedIssues(r);
  return finish(r, last);
}

// #2248: A prior issue still raised in another grid block cannot be dropped by this draft.
function retainRaisedIssues(r: ReportRead) {
  const raised = new Set(r.issues.map((issue) => issue.finding ?? issue.covered));
  for (const { finding } of r.prior) {
    if (finding && raised.has(finding)) r.dropped.delete(finding);
  }
}

/**
 * An issue that came back with no page that opens is not dropped quietly: the read is done again, and what it raised
 * already comes back covered. Only the last try is written as it stands.
 */
function finish(r: ReportRead, last: boolean) {
  if (r.unplaced && !last) return null;
  return r.line();
}
