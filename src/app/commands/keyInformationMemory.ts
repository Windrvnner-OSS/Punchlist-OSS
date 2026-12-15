import {
  appendMemoryLine, DETAILS_TOPIC, memoryLines, memoryText, parseParty, PARTIES_TOPIC, partyFormatProblem, partyRoles,
  withPartyRole,
} from '../../domain/dealMemory';
import type { Deal, Source } from '../../domain/model';
import { namesMatch } from '../../domain/names';
import type { KeyInformationResult } from '../../ports';
import { headerFill, partyLine, replaceTopic } from './dealMemory';

type Proposal = KeyInformationResult['parties'][number];

function sourceNote(source: Source): string {
  return source.loc ? `${source.doc}, ${source.loc}` : source.doc;
}

function notAdded(party: Proposal): string | undefined {
  if (!party.sources.length) return party.reason || 'no source opened';
  return partyFormatProblem(party);
}

/** The index of the bullet that lists this name, whatever its roles: a party is one line (#1739). */
function listedLine(text: string, name: string): number {
  return memoryLines(text).findIndex((line) => {
    const listed = parseParty(line);
    return listed !== undefined && namesMatch(listed.name, name);
  });
}

/** The roles the proposal holds that the listed line does not yet carry. */
function missingRoles(line: string, proposed: string): string[] {
  const held = partyRoles(parseParty(line)?.role ?? '');
  return partyRoles(proposed).filter((role) => !held.some((one) => namesMatch(one, role)));
}

/** A role the lookup finds for a listed party joins its line, with its citation; no text is removed (#1739). */
function addRole(text: string, index: number, party: Proposal): { text: string; added: string[] } {
  const parts = memoryLines(text);
  const roles = missingRoles(parts[index], party.role);
  if (!roles.length) return { text, added: [] };
  parts[index] = withPartyRole(parts[index], roles.join(' / '), party.sources.map(sourceNote).join('; '));
  return { text: parts.join(''), added: roles };
}

const refusal = (party: Proposal, reason: string) => `Not added: ${party.role}: ${party.name}: ${reason}`;

function addParties(deal: Deal, parties: Proposal[]) {
  const original = memoryText(deal, PARTIES_TOPIC);
  const skipped: string[] = [];
  let text = original;
  let next = deal;
  for (const party of parties) {
    const reason = notAdded(party);
    const index = listedLine(text, party.name);
    if (index >= 0) {
      if (reason) {
        if (missingRoles(memoryLines(text)[index], party.role).length) skipped.push(refusal(party, reason));
        continue;
      }
      const result = addRole(text, index, party);
      text = result.text;
      if (result.added.length) next = { ...next, ...headerFill(next, { ...party, role: result.added.join(' / ') }) };
      continue;
    }
    if (reason) {
      skipped.push(refusal(party, reason));
      continue;
    }
    next = { ...next, ...headerFill(next, party) };
    text = appendMemoryLine(text, partyLine({ ...party, note: party.sources.map(sourceNote).join('; ') }));
  }
  if (text !== original) next = { ...next, memory: replaceTopic(deal.memory, PARTIES_TOPIC, text) };
  return { next, skipped };
}

/**
 * Marks each lookup's text in the details topic without competing with the reply's own Markdown headings: the reply is
 * kept as it came, and a visible heading here would stand directly above its first one.
 */
const DETAILS_HEADING = '<!-- Key information lookup -->\n\n';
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
