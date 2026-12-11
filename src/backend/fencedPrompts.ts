/** Model prompts that fence deal records apart from instructions. */
import { plainCited, type Cited as CitedValue } from '../domain/citedValue';
import { type Source, WORKSTREAMS } from '../domain/model';
import { foldWhitespace, oneLine } from '../domain/whitespace';
import { sharedLists } from './affectsText';
import { checkText, HEADINGS_NOTE } from './agentCheck';
import { UNIT_RULE, UNIT_SHAPE } from './citationUnits';
import type { ChangeList } from './convert';
import { asData, asRecords, asStableData, ID_ON_MARKERS } from './documentData';
import { AI_DRAFTED } from './qaRow';
import { checklistPlaces, type Seen } from './ownReads';

type Redo = Map<string, { why: string; said?: unknown }>;
/** a second look names each item whose first reply could not be used, with why and what was sent */
function secondLook(items: CheckPromptItem[], redo?: Redo) {
  if (!redo) return '';
  // each item under its own id again, what was wrong and what was sent inside, so no second code sits beside the id
  const fixes = asRecords(items.flatMap((it) => {
    const r = redo.get(it.id);
    if (!r) return [];
    const previous = r.said !== undefined ? ` You sent: ${JSON.stringify(r.said)}` : '';
    return [{ id: it.id, text: `${r.why}${previous}` }];
  }));
  return '\n\nThis is a second look. Your first replies on these items could not be used. '
    + `Put each right. ${ID_ON_MARKERS}\n${fixes}`;
}

export function earlierSourceListing(sources: Source[]): string {
  if (!sources.length) return '';
  const listed = sources.map((source, index) => {
    const quote = source.quote ? ` — ${source.quote}` : '';
    return `[^${index + 1}] ${source.docId}: ${source.doc}, ${source.loc}${quote}`;
  });
  return listed.join('\n');
}

/** #417: A later part revisits the earlier conclusion on the same item. */
function earlierCheck(items: CheckPromptItem[], earlier?: ReadonlyMap<string, Seen>): string {
  const conclusions = items.flatMap(({ id }) => {
    const reply = earlier?.get(id);
    if (!reply || reply.kind === 'weak') return [];
    const text = reply.kind === 'finding' ? [reply.title, ...reply.body].join('\n')
      : reply.kind === 'none' ? `Not settled. Needed: ${reply.need}`
      : 'Satisfied.';
    const sources = earlierSourceListing(checklistPlaces(reply));
    return [{ id, text: sources ? `${text}\nEarlier sources:\n${sources}` : text }];
  });
  return conclusions.length
    ? '\n\nReconsider these earlier conclusions in light of the additional evidence. '
      + `Cite earlier sources only for the item that lists them.\n${asRecords(conclusions)}`
    : '';
}

type CheckPromptItem = { id: string; text: string; heads?: string };

/** Deal parties are stable data in the shared model prefix (#1721, #1739). */
export function sharedParties(parties: string): string | undefined {
  return parties ? `Deal parties:\n${asStableData(parties)}\n\n` : undefined;
}

const LATEST_VERSION = 'Use the latest version of a document unless asked to look at an older one.';
/** what the model is told when it checks checklist items against documents; `redo` holds why its last replies failed */
export function checkPrompt(
  listing: string, items: CheckPromptItem[], quick: boolean, redo?: Redo, scope?: string,
  earlier?: ReadonlyMap<string, Seen>,
) {
  // party scoping: the quick look names the documents it relied on, each with the party it is about (#1739)
  const named = ' Name the documents it rests on in "where", each by its id with "about".';
  const places = ' Add "where": the places that show it, each naming a document you were given, '
    + 'by its id, and its page (or sheet and cell for a spreadsheet), with a short "quote" of the words there.';
  const where = quick ? (scope ? named : '') : places;
  const finding = '"finding" when they do not, or they differ between documents. Write it up: a one-line "title", '
    + `a "workstream" (one of ${WORKSTREAMS.join(' | ')}, or "" when unsure), `
    + `a "body" of one or two paragraphs as ${UNIT_SHAPE}, and "sources" citing each place that shows it `
    + `(one place is enough when it shows in only one). ${UNIT_RULE} Source numbers start at 1 for each item.`;
  const more = '"more" when these documents do not settle it: none of them deals with it. '
    + 'Add "need": a few words describing the documents that would settle it.';
  // party scoping: with the deal's scope rule, each place also says which party its document is about
  const scoped = scope && !quick;
  const about = scope ? ', "about": ["party names from the Deal parties list; [] if none"]' : '';
  const okShape = quick
    ? (scope ? `, "where": [{"doc": "its id"${about}}]` : '')
    : `, "where": [{"doc": "its id", "page": 12, "quote": "…"${about}}]`;
  const shape = `Reply as JSON: {"items": [{"id": "its id", "result": "ok"${okShape}}, `
    + '{"id": "its id", "result": "finding", "title": "…", "workstream": "…", "body": ["…"], "sources": [...]}, '
    + '{"id": "its id", "result": "more", "need": "…"}]}';
  const asked = asRecords(items.map((it) => ({ id: it.id, text: checkText(it) })));
  return `Documents:\n${listing}\n\nCheck each of these checklist items against the documents. ${ID_ON_MARKERS}\n`
    + `${asked}\n\n`
    + `${LATEST_VERSION} ${HEADINGS_NOTE}\n\n`
    + `Give each item one "result":\n"ok" when the documents satisfy it.${where}\n${finding}\n${more}\n${shape}`
    + (quick && scope ? `\n\n${scope}` : '')
    + (scoped ? `\n\n${scope} Each entry of a finding's "sources" also carries "about", as a "where" place does.` : '')
    + earlierCheck(items, earlier) + secondLook(items, redo);
}

/** the words the two answer judgements share: whether an answer addresses a question, and which one (#1120) */
const answerFromDocs = (answer: string) => `This answer was written from the deal's documents:\n${asData(answer)}`;

export function replyCorrection(prompt: string, previous: string, said: string): string {
  const punctuation = /[.!?]$/.test(said) ? '' : '.';
  const wrong = `That cannot be used: ${said}${punctuation} Send the whole reply again, put right.`;
  return `${prompt}\n\nYou replied:\n${asData(previous)}\n\n${wrong}`;
}

/** what is asked of the model to group a deal's open findings into risks; `rows` list the findings */
export function riskGroupsPrompt(rows: { id: string; text: string }[], titleWords: number) {
  return 'These are the open findings on a deal, each with its workstream and risk rating. '
    + `${ID_ON_MARKERS}\n${asRecords(rows)}\n\n`
    + 'Group them into the deal\'s risks for a memo to a senior banker. A risk is one '
    + 'underlying problem for the deal; findings that are evidence of the same problem, or that bear on the '
    + 'same term, figure or approval, go together, even across workstreams. A finding unlike any other is a '
    + 'risk on its own. Put every finding in exactly one risk. Give each risk a short plain title of your own '
    + `(at most ${titleWords} words) that says what the problem is, as a fact, `
    + 'with no judging words.\n'
    + 'Reply as JSON: {"risks": [{"title": "…", "findings": ["id", "id"]}]}';
}

/** the memo's write-up of one risk: what is asked of the model, in the words of the control file's limits */
type RiskDefinitions = { high: string | null; medium: string | null; low: string | null };
type RiskFinding = {
  title: string; workstream?: string; body: CitedValue[];
};
export function riskWriteUpPrompt(
  rating: string | null, definitions: RiskDefinitions, findings: RiskFinding[], riskWords: number,
): string {
  const evidence = findings.map((f) => {
    return `- ${f.title} (${f.workstream || 'no workstream'}): ${f.body.map(plainCited).join(' ')}`;
  });
  const rated = rating === 'High' ? definitions.high : rating === 'Medium' ? definitions.medium : definitions.low;
  return 'Write up this risk on the deal for a deal memo read by a managing director at an investment bank. '
    + `It is rated ${rating} (${rated}) and brings together these findings:\n${asData(evidence.join('\n'))}\n\n`
    + `Write one or two paragraphs, at most ${riskWords} words in all, of plain banker's prose: `
    + 'what the issue is; the evidence, with the figures, terms and dates the documents give, '
    + 'each sentence cited; '
    + "and which figures, terms or dates elsewhere in the deal's documents it touches "
    + '(the base case, the financing terms, the timetable, or closing), '
    + 'named as the documents give them. Facts only: no advice, no recommendation, '
    + 'no next steps, no mitigants, '
    + 'no judging or comparative words (such as weak, loose, overstated or adequate), '
    + 'and no conclusions of your own beyond what the documents say. Do not say what is still open or which '
    + 'questions were asked: the memo adds the questions still unanswered after it. Name no person. '
    + 'Never write an id.';
}

export function highRiskInstructions(lines: string[]): string {
  return `each of these High risks in one sentence:\n${asData(lines.join('\n'))}\n`;
}

/** what one `phrase` call asks, each point named by its record id */
export const phrasePrompt = (points: { id: string; text: string }[]) => [
  'These are unresolved points in the due diligence of a project-finance deal: checklist items no document'
    + ` settles yet ("gap"), and open findings ("finding"). ${ID_ON_MARKERS}`,
  asRecords(points),
  '',
  'Write one question for the counterparty for each point, asking plainly for the document or confirmation that'
    + ' would settle it. One or two sentences each, polite and specific, in the deal team\'s voice; keep every name'
    + ' and figure; say nothing about how the point was found. Give every point a question, with that point\'s id.',
  'Reply as JSON: {"items": [{"id": "<the id of a point>", "text": "…"}]}',
].join('\n');

export function jsonRepairPrompt(raw: string, keys: string[], shape?: string): string {
  const fields = shape ? ` in this shape: ${shape}` : ` with these fields: ${keys.join(', ')}`;
  return `The reply below was meant to be one JSON object${fields}. It cannot be read as written. `
    + 'Send it again as valid JSON, changing nothing else. If it is not an answer at all, reply {}.\n\n'
    + asData(raw);
}

export function trackedChangesPrompt(
  id: string, passages: ChangeList['passages'], listed: number, complete: boolean,
): string {
  const shown = passages.slice(0, listed);
  const hasComments = shown.some((passage) => passage.changes.some((change) => change.kind === 'comment'));
  const hasChanges = !hasComments
    || shown.some((passage) => passage.changes.some((change) => change.kind !== 'comment'));
  const label = hasComments ? (hasChanges ? 'changes and comments' : 'comments') : 'changes';
  const out = [`  The ${label} in ${id}, read from the file itself (these are fact, not a reading):`];
  const lines: string[] = [];
  for (const passage of shown) {
    const who = passage.changes.map((change) => {
      const wording = change.kind === 'comment' ? change.text : oneLine(change.text);
      const text = wording ? ` "${wording}"` : '';
      const by = change.by ? ` by ${change.by}` : '';
      const date = change.at ? ` on ${change.at.slice(0, 10)}` : '';
      return `${change.kind}${text}${by}${date}`;
    }).join('; ');
    const was = oneLine(passage.before);
    const now = oneLine(passage.after);
    lines.push(`  - was: "${was}" / now: "${now}" (${who})`);
  }
  if (lines.length) out.push(asData(lines.join('\n')));
  const left = passages.length - listed;
  if (left) out.push(`  - and ${left} more changed passage${left === 1 ? '' : 's'}, not listed here.`);
  if (!complete) out.push('  Some changes are in parts of the file this list does not reach.');
  return out.join('\n');
}

export function remainingEvidencePrompt(lookFor: string, need: string[]): string {
  return `${lookFor}\nWhat has been read does not settle it. Still needed:\n${need.join('; ')}`;
}

type PriorResponse = { id: string; text: string; response: string; by: string; ai: boolean };
/** what a draft is told of earlier responses: each named only by its question's id, never its number (#286, #1105) */
export function priorResponses(earlier: PriorResponse[]): string {
  if (!earlier.length) return '';
  const shown = earlier.map((q) => {
    const by = q.by ? `submitted by ${q.by}: ` : '';
    const response = `Response${q.ai ? AI_DRAFTED : ''}: “${oneLine(q.response)}”`;
    return { id: q.id, text: `${by}“${oneLine(q.text)}”\n${response}` };
  });
  const use = 'If one of them answers this question as it is asked, name it in "reused": it is put in the draft '
    + 'word for word, credited to whoever asked it. Earlier responses are named only by their ids. Do not '
    + 'repeat or restate one in "text": write only what the documents add, as sentence units, or give an empty array. '
    + 'Use none that answers a different question, however alike the words.';
  return '\nResponses already given on this deal to questions that read like it:\n'
    + `${ID_ON_MARKERS}\n${asRecords(shown)}\n${use}`;
}

export function findingAbout(title: string, body: string): string {
  const details = `Title: ${title}\n${body}`;
  return `This is about the finding below.\n${asData(details)}`;
}

export function questionAbout(text: string): string {
  return `This is about the question below.\n${asData(text)}`;
}

export function answerHistory(list: { role: 'me' | 'ai'; text: string }[]): string {
  return list.map((message) =>
    message.role === 'me' ? `Person: ${message.text}` : `You:\n${asData(message.text)}`).join('\n');
}

export function reassessPrompt(title: string, body: string[], responses: string, sourceLines = ''): string {
  const details = `Title: ${title}\nAs written: ${body.join(' ')}`;
  const sources = sourceLines
    ? `\nSources for the text above (cite by document id):\n${asData(sourceLines)}`
    : '';
  return 'Reassess this finding against the documents as they stand now.\n'
    + `${asData(details)}${sources}${responses ? findingResponsesPrompt(responses) : ''}`;
}

export function highlightsPrompt(open: (RiskFinding & { id: string; workstream: string })[]): string {
  const evidence = open.map((f) => ({
    id: f.id, text: `(${f.workstream}): ${f.title}. ${f.body.map(plainCited).join(' ')}`,
  }));
  return `These are the open findings on a deal. ${ID_ON_MARKERS}\n${asRecords(evidence)}\n\n`
    + 'Write two short paragraphs for someone opening the deal: what matters most and why. '
    + 'To point at a finding, write {a few of your own words|its id}. Never write an id anywhere else.\n'
    + 'Reply as JSON: {"paragraphs": ["…", "…"]}';
}

export function memoRatingsPrompt(d: RiskDefinitions, findings: { id: string; text: string }[]): string {
  return 'Rate each of these open findings on a deal as High, Medium or Low '
    + `risk, by these definitions and nothing else:\nHigh: ${d.high}.\nMedium: ${d.medium}.\nLow: ${d.low}.\n\n`
    + `${ID_ON_MARKERS}\n${asRecords(findings)}\n\n`
    + 'Reply as JSON, with every finding above once: '
    + '{"ratings": [{"id": "its id", "rating": "High" | "Medium" | "Low"}]}';
}

export function addressesPrompt(question: string, answer: string, whyWords: number): string {
  return [
    `This question was asked on a project-finance deal:\n${asData(question)}\n\n`,
    `${answerFromDocs(answer)}\n\n`,
    `Does the answer address the question: ${GIVES_WHAT_ASKED} `,
    'Say "yes" if it does, "partly" if it gives some of it, "no" if it does not. ',
    `Add "why": one short sentence, under ${whyWords} words, saying what it gives or leaves out.\n`,
    'Reply as JSON: {"verdict": "yes" | "partly" | "no", "why": "…"}',
  ].join('');
}

const GIVES_WHAT_ASKED = 'does it give what the question asks for?';
/** the prompt showing open questions by their permanent ids, never their numbers, to match an answer to one (#1120) */
export function suggestPrompt(answer: string, questions: { id: string; text: string }[]) {
  const listed = asRecords(questions.map((q) => ({ id: q.id, text: foldWhitespace(q.text) })));
  // an id's block is the same from call to call, so the list's prefix stays identical (#1721)
  return [
    `These open questions were asked on a project-finance deal. ${ID_ON_MARKERS}\n${listed}\n`,
    `${answerFromDocs(answer)}\n`,
    `Which one of these open questions does the answer address: for which ${GIVES_WHAT_ASKED} Name the one it`
      + ' addresses most fully by its id, or "none" if it addresses none of them.',
    'Reply as JSON: {"question": "<an id above>" | "none"}',
  ].join('\n');
}

export function issuesListPrompt(
  findingsHead: string, shown: { id: string; text: string }[], pointsHead: string, pointLines: string[], asked: string,
  workstreams: readonly string[],
): string {
  return `${findingsHead}. ${ID_ON_MARKERS}\n${shown.length ? asRecords(shown) : '(none)'}\n\n`
    + `${pointsHead}:\n${asData(pointLines.join('\n'))}\n\n`
    + `For each of ${asked}: "workstream": one of ${workstreams.join(', ')}; `
    + '"same": the id of the finding, or the earlier point (P2), that raises the same issue, so that settling '
    + 'one settles the other, or "" when none does. Be strict: only when you are sure. Two points on the same '
    + 'clause that ask for different things are not the same.\n'
    + 'Reply as JSON: {"points": [{"p": 1, "workstream": "Legal", "same": ""}]}';
}

export function issuesListPairsPrompt(part: { a: string; b: string }[]): string {
  const shownPairs = part.map((pair, index) => `Pair ${index + 1}\nA: ${pair.a}\nB: ${pair.b}`);
  return 'Each pair below is a point of an issues list brought in on a deal (A), and a finding '
    + 'already raised on the deal or an earlier point of the same list (B), each in full.\n\n'
    + `${asData(shownPairs.join('\n\n'))}\n\n`
    + 'Which pairs raise the same issue, so that settling one settles the other? Be strict: only when you '
    + 'are sure. Two points on the same clause that ask for different things are not the same.\n'
    + 'Reply as JSON: {"same": [1, 3]}';
}

export function spreadsheetLayoutPrompt(
  fileName: string, sheets: { name: string; first: number; rows: string[][] }[], fields: string[],
): string {
  const shown = sheets.map((sheet) => {
    const rows = sheet.rows.map((row, index) =>
      `${sheet.first + index}: ${row.map(foldWhitespace).join(' | ')}`);
    return `Sheet "${sheet.name}":\n${rows.join('\n')}`;
  });
  return `A spreadsheet called ${fileName} holds a table of questions and answers somewhere. `
    + 'These are the rows of each sheet, with their row numbers:\n'
    + `${asData(shown.join('\n\n'))}\n\n`
    + 'Say which sheet, which row holds the headings, and which heading is which of these fields: '
    + `${fields.join(', ')}. `
    + 'Use a heading\'s own text exactly, and leave out a field that has no heading. "received" is the date the '
    + 'question was sent or raised and "responded" the date its response was given; a heading that says only '
    + '"Date" does not say which, so decide it from the cells under it and the other headings.\n'
    + 'Reply as JSON: {"sheet": "…", "headerRow": 6, "fields": {"text": "Question", …}}';
}

export function findingResponsesPrompt(lines: string): string {
  const heading = '\n\nResponses received on the questions asked about this finding:';
  const named = 'A response is not a document: refer to it as "response <id>", with the id its question is shown '
    + 'by, and give it no source number.';
  return `${heading} ${ID_ON_MARKERS}\n${lines}\nTake these into account. ${named}`;
}

export function fencedArrivals(documents: { id: string; text: string }[]): string {
  return asRecords(documents);
}

/** Reply fields shared by the individual and batched description reads (#1799). */
export const DESCRIPTION_SHAPE = '"summary": "…", "keywords": ["…"], "version": null, "date": null';

/** the affects question: the lists every call of it repeats as `shared`, then the arrivals and the question */
export function documentImpactPrompt(
  arrivals: string, findings: { id: string; text: string }[], hasClosed: boolean, items: { id: string; text: string }[],
  attached: { listing: string; descriptionFields: string } | undefined,
): { shared: string; prompt: string } {
  const shared = sharedLists(findings, items, hasClosed);
  const documents = 'These documents have just arrived in the data room of a project-finance deal. '
    + `${ID_ON_MARKERS}\n${arrivals}`;
  const question = 'Which of them could the new documents change? Think of knock-on effects, not only of matching '
    + `words: a contract that ends changes everything that rested on it. ${HEADINGS_NOTE} Name each by its id, `
    + 'with the id of the new document that could change it.';
  const impact = '"affected": ["<finding or item id> <document id>"]';
  if (!attached) return { shared, prompt: `${documents}\n\n${question}\nReply as JSON: {${impact}}` };
  const describe = 'Describe each attached document, by its document id, in the same reply.\n'
    + attached.descriptionFields;
  const row = `{"docId": "<document id>", ${DESCRIPTION_SHAPE}}`;
  const prompt = [
    documents, `Attached documents:\n${attached.listing}`, describe, question,
    `Reply as JSON, the impact first: {${impact}, "descriptions": [${row}]}`,
  ].join('\n\n');
  return { shared, prompt };
}

export function responseImpactPrompt(responses: string, open: string): string {
  const intro = 'These responses have been received to questions asked on a project-finance deal. '
    + 'None of the questions is tied to a finding.';
  const question = 'Which findings could a response change? Think of knock-on effects, not only of matching words. '
    + 'Pair each finding with the question whose response bears on it; if no finding is touched, give an empty list.';
  return `${intro} ${ID_ON_MARKERS}\n${responses}\n\n`
    + `These are open findings on the deal:\n${open}\n\n${question}\n`
    + 'Reply as JSON: {"affected": ["<finding id> <question id>"]}';
}

export function relationPrompt(subject: string, candidates: readonly string[]): string {
  return 'Judge document relations. Identify drafts of the very same document, not just related documents. '
    + 'Separate instruments and documents for different parties stay separate even when they share a template. '
    + 'Revisions within one reporting period may be drafts, but reports for different periods are separate. '
    + 'An attachment or amendment is not a draft just because it relates to another document. '
    + 'Consider the folder path, file name, dates, description and similar documents together. '
    + 'Use all evidence, giving the document itself priority if evidence conflicts. '
    + 'Distinguish a marked comparison from a clean draft. For a marked comparison, identify the clean '
    + 'revised and original documents from these candidates, both when supported, using null for unknown sides. '
    + 'Otherwise set comparison to null. Return only candidate IDs, never the subject ID. Give a short reason. '
    + 'Reply as JSON with "same" (an array of IDs), "comparison" (null or an object with "revised" and '
    + `"original"), and "reason" (a string). ${ID_ON_MARKERS}\n\n`
    + `Subject:\n${subject}\n\nCandidates:\n${candidates.join('\n')}`;
}
