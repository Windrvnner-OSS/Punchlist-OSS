import {
  appendMemoryLine, DETAILS_TOPIC, memoryLines, memoryText, parseParty, PARTIES_TOPIC, partyFormatProblem, partyRoles,
  withPartyRole,
} from '../../domain/dealMemory';
import type { Deal, Source } from '../../domain/model';
import {
  addSection, removeSection, renameSection, replaceSection, splitSections, type SectionResult,
} from '../../domain/memorySections';
import { namesMatch } from '../../domain/names';
import type { KeyInformationResult, SectionOperation, ShownSection } from '../../ports';
import { LOOKUP_NOTES } from '../keyInformationStatus';
import { headerFill, partyLine, replaceTopic } from './dealMemory';
import { followHandles } from './keyInformationBatch';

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

/** The current details sections under neutral handles, for the lookup to name them in its reply (#1739). */
export function shownDetails(deal: Deal): ShownSection[] {
  return splitSections(memoryText(deal, DETAILS_TOPIC)).sections
    .map(({ heading, text }, index) => ({ handle: `s${index + 1}`, heading, text }));
}

function applyOne(text: string, operation: SectionOperation): SectionResult {
  switch (operation.action) {
    case 'add': return addSection(text, operation.heading, operation.text);
    case 'replace': return replaceSection(text, operation, operation.text);
    case 'rename': return renameSection(text, operation, operation.newHeading);
    case 'remove': return removeSection(text, operation);
  }
}

/**
 * Apply the operations in order. When any is refused, none is written and each refusal is named, as Open WebUI's
 * `apply_memory_operations` raises before committing a batch (#1739).
 */
function applySections(deal: Deal, operations: SectionOperation[]) {
  const original = memoryText(deal, DETAILS_TOPIC);
  const refused: string[] = [];
  let text = original;
  const batch = followHandles();
  for (const asked of operations) {
    const operation = batch.retarget(asked);
    if (typeof operation === 'string') {
      refused.push(`Not applied: ${asked.action} "${asked.heading}": ${operation}`);
      continue;
    }
    const done = applyOne(text, operation);
    if (done.ok) {
      text = done.text;
      batch.record(operation);
    } else {
      refused.push(`Not applied: ${operation.action} "${operation.heading}": ${done.reason}`);
    }
  }
  const unchanged = text === original || refused.length > 0;
  return { memory: unchanged ? deal.memory : replaceTopic(deal.memory, DETAILS_TOPIC, text), refused };
}

/** Update current memory in place without taking over a person's notes or filled fields. */
export function keyInformationMemory(deal: Deal, reply: KeyInformationResult) {
  const { next, skipped } = addParties(deal, reply.parties);
  const named = (reply.refused ?? []).map((reason) => `Not applied: ${reason}`);
  // A reply operation that named no shown section already fails the batch.
  const { memory, refused } = applySections(next, named.length ? [] : reply.operations);
  const notes = [...skipped, ...named, ...refused];
  const error = notes.length ? LOOKUP_NOTES + notes.join('; ') : '';
  // A refused details batch leaves the lookup undone: it is not marked as run (#1739).
  const detailsRefused = named.length > 0 || refused.length > 0;
  return { memory, counterparty: next.counterparty, target: next.target, error, detailsRefused };
}
