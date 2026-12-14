/**
 * The opening of the prompt that reads an advisor's report (reportsKit.ts): which issues to list, which to leave out,
 * and the data room's paths, so what the room lacks is read from a list.
 */
import { UNIT_RULE, UNIT_SHAPE } from './citationUnits';
import type { ReportKit } from './reportTypes';

/** sentences of one paragraph, written out for the model */
export const sentences = (...parts: string[]) => parts.join(' ');

/** a term the advisor only records is a description, not an issue; one they say bites is still raised */
const RECORDED_TERMS = sentences(
  'A term, figure, date or condition the advisor only records, with no problem, risk, concern, consequence or',
  'action attached by the advisor, is a description, not an issue.',
  'If the advisor says it limits, ends or exposes the deal, or needs a response, it is an issue.',
);

/** a document the advisor relied on that the room lacks is raised once, worded as resting on the report */
const RELIED_DOCUMENT = sentences(
  'If the report relied on or reviewed a document that is not among the data room’s documents listed above,',
  'list one issue for it:',
  'say in its body that it rests on the named advisor’s report, that the document is not in the data room,',
  'and that it may not apply.',
);

/** the data room's documents by path, so what the room lacks is read from the list and not guessed */
export const roomAsk = (k: ReportKit) => {
  const heading = "The data room's documents, by path (to see what the room holds; not to cite):";
  return `${heading}\n${k.room.join('\n')}\n\n`;
};

/** the opening of the prompt: what to list, and what to leave out */
export function issuesAsk(k: ReportKit, id: string) {
  const what = sentences(
    `${id} is a report by an outside advisor or consultant on this deal.`,
    'List every issue the advisor raises in it: anything they flag as a problem, risk, concern, shortfall,',
    'non-compliance, a missing, expired or doubtful permit, consent or license, or a point still open.',
    'Where it is unclear whether something is an issue, list it.',
    'Leave out notes on the limits of the advisor’s own work, such as what they could not verify because of their',
    'scope or method ("as this was desktop research we could not verify the soil quality"),',
    'and their plain description of the deal.',
    RECORDED_TERMS,
    RELIED_DOCUMENT,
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
