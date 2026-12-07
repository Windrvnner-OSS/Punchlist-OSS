import {
  appendMemoryLine, DETAILS_TOPIC, memoryLines, memoryText, parseParty, PARTIES_TOPIC, partyFormatProblem,
} from '../../domain/dealMemory';
import type { Deal, Source } from '../../domain/model';
import { namesMatch } from '../../domain/names';
import type { KeyInformationResult } from '../../ports';
import { headerFill, partyLine, replaceTopic } from './dealMemory';

type Proposal = KeyInformationResult['parties'][number];
type PartyName = NonNullable<ReturnType<typeof parseParty>>;

function sourceNote(source: Source): string {
  return source.loc ? `${source.doc}, ${source.loc}` : source.doc;
}

function notAdded(party: Proposal): string | undefined {
  if (!party.sources.length) return party.reason || 'no source opened';
  return partyFormatProblem(party);
}

/** A party is identified by its name alone: the model words a role differently each read (#1739). */
function listedAs(party: Proposal, existing: PartyName[]): PartyName | undefined {
  return existing.find(({ name }) => namesMatch(name, party.name));
}

/** The lookup only adds lines, so a role the list does not carry goes to the details instead of being dropped. */
function otherRoleNote(party: Proposal, listed: PartyName): string | undefined {
  if (namesMatch(listed.role, party.role)) return undefined;
  return `Not added: ${party.role}: ${party.name}: already listed as ${listed.role.trim()}`;
}

function addParties(deal: Deal, parties: Proposal[]) {
  const original = memoryText(deal, PARTIES_TOPIC);
  const existing = memoryLines(original).map(parseParty).filter((party) => party !== undefined);
  const skipped: string[] = [];
  const savedDetails = memoryText(deal, DETAILS_TOPIC);
  let text = original;
  let next = deal;
  for (const party of parties) {
    const listed = listedAs(party, existing);
    if (listed) {
      const note = otherRoleNote(party, listed);
      // A note an earlier lookup already saved is not saved again, however the details are worded.
      if (note && !skipped.includes(note) && !savedDetails.includes(note)) skipped.push(note);
      continue;
    }
    const reason = notAdded(party);
    if (reason) {
      skipped.push(`Not added: ${party.role}: ${party.name}: ${reason}`);
      continue;
    }
    next = { ...next, ...headerFill(next, party) };
    text = appendMemoryLine(text, partyLine({ ...party, note: party.sources.map(sourceNote).join('; ') }));
    existing.push(party);
  }
  if (text !== original) next = { ...next, memory: replaceTopic(deal.memory, PARTIES_TOPIC, text) };
  return { next, skipped };
}

const DETAILS_HEADING = '## Key information lookup\n\n';
const SECTION_BREAK = `\n\n${DETAILS_HEADING}`;

function appendDetails(deal: Deal, details: string, skipped: string[]): Deal['memory'] {
  const body = [details.trim() ? details : '', skipped.join('\n')].filter(Boolean).join('\n\n');
  if (!body) return deal.memory;
  const original = memoryText(deal, DETAILS_TOPIC);
  const bounded = `\n\n${original}${SECTION_BREAK}`;
  if (bounded.includes(SECTION_BREAK + body + SECTION_BREAK)) return deal.memory;
  const text = original ? original + SECTION_BREAK + body : DETAILS_HEADING + body;
  return replaceTopic(deal.memory, DETAILS_TOPIC, text);
}

/** Append the lookup to current memory without taking over a person's notes or filled fields. */
export function keyInformationMemory(deal: Deal, reply: KeyInformationResult) {
  const { next, skipped } = addParties(deal, reply.parties);
  const memory = appendDetails(next, reply.details, skipped);
  return { memory, counterparty: next.counterparty, target: next.target };
}
