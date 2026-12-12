import type { KeyInformationResult } from '../ports';
import { ok, type Result } from '../domain/result';
import type { Cited, Sent, Unusable } from './agentKit';
import { DOCUMENT_CITATION_RULE, DOCUMENT_JSON_RULE } from './agentPrompts';
import { failure } from './aiFailure';
import { UNIT_RULE } from './citationUnits';
import { readJson } from './lenient';
import { notRead } from './aiFailure';
import type { confirming } from './quoteCheck';
import { isRangeReply, rangeOnly } from './rangeRequests';

export const KEY_INFORMATION = 'keyinfo';
const KEY_INFORMATION_RULES = `${DOCUMENT_JSON_RULE} ${DOCUMENT_CITATION_RULE}`;

// #1739: Key information cites each party separately and keeps the details as Markdown.
export function readSystem(kind: string, standard: string, advisorRule: string, unitField?: string): string {
  if (kind === KEY_INFORMATION) return `${KEY_INFORMATION_RULES}\n${advisorRule}`;
  return unitField || kind === 'search' ? `${UNIT_RULE}\n${standard}` : standard;
}

// #1739: Validate the reply shape here. Check each party's citations separately when fitting its sources.
export function readReplyCheck(kind: string, standard: Unusable, ranges?: boolean): Unusable {
  return kind === KEY_INFORMATION ? (text) => keyInformationUnusable(text, ranges) : standard;
}

const REQUEST = 'Find the sponsor, the buyer, the seller, the target, the lenders and advisers, and the deal details.';
const PROMPT = `Identify the deal's key information from these documents. ${REQUEST}
Name each party and its role as shown. Use Counterparty for the party on the other side of the deal and Target for
the entity or asset being acquired. For each party, cite the document by its listed handle and give a supporting
quote and page (or the sheet and cell for a spreadsheet). Do not invent parties or terms. Write the deal details
found in the documents as Markdown. Use an empty list or empty text if not found.`;
const SHAPE = '{"parties": [{"role": "…", "name": "…", "sources": '
  + '[{"doc": "…", "page": 1, "quote": "…"}]}], "details": "…"}';

type Proposal = { role: string; name: string; sources?: Cited[] };
type Reply = { parties: Proposal[]; details: string };
type Read = (
  kind: string, dealIds: string[], model: string, prompt: string, request: string,
  must: Record<string, string[]>, shape: string,
) => Promise<Result<{ reply: Record<string, unknown>; sent: Sent[] }>>;
type FitConfirmed = ReturnType<typeof confirming>;

function isParty(value: unknown): value is Proposal {
  if (!value || typeof value !== 'object') return false;
  const { role, name } = value as Partial<Proposal>;
  return typeof role === 'string' && !!role.trim() && typeof name === 'string' && !!name.trim();
}

function readable(reply: Record<string, unknown> | null): reply is Reply {
  return !!reply && Array.isArray(reply.parties) && reply.parties.every(isParty) && typeof reply.details === 'string';
}

/** An invalid citation only disqualifies its party. A missing or unreadable proposal needs a fresh reply. */
function keyInformationUnusable(text: string, ranges?: boolean): string | false {
  const keys = ranges ? ['parties', 'details', 'ranges'] : ['parties', 'details'];
  const reply = readJson(text, keys);
  const continuing = reply && rangeOnly(reply) && isRangeReply(reply, ranges);
  return continuing || readable(reply) ? false : 'Give both the parties list and the details text.';
}

async function proposedParty(party: Proposal, sent: Sent[], fit: FitConfirmed) {
  const cited = Array.isArray(party.sources) ? party.sources : [];
  const fitted = await fit('', cited, sent);
  const sources = fitted.sources.filter((source) => !source.quoteUnconfirmed);
  const { role, name } = party;
  return sources.length ? { role, name, sources } : { role, name, sources, reason: 'No verified source was found.' };
}

type KeyInformationService = {
  hasDocuments: (dealId: string) => boolean;
  models: () => Promise<{ standard: string }>;
  read: Read;
  fit: FitConfirmed;
};

/** The AI service's key-information read, ready to hand to the backend as it is built (#1739). */
export const keyInformationReader = (service: KeyInformationService) =>
  (dealId: string) => readKeyInformation(dealId, service);

export async function readKeyInformation(
  dealId: string, service: KeyInformationService,
): Promise<Result<KeyInformationResult>> {
  const empty = { sent: 0, parties: [], details: '' };
  if (!service.hasDocuments(dealId)) return ok(empty);
  try {
    const { standard } = await service.models();
    const result = await service.read(KEY_INFORMATION, [dealId], standard, PROMPT, REQUEST, {}, SHAPE);
    if (!result.ok) return result;
    const { reply, sent } = result.value;
    if (!sent.length) return ok(empty);
    if (!readable(reply)) return notRead('The reply did not have the parties and details that were asked for.');
    const parties = await Promise.all(reply.parties.map((party) => proposedParty(party, sent, service.fit)));
    return ok({ sent: sent.length, parties, details: reply.details });
  } catch (error) {
    return failure(error, 'Deal key information could not be read');
  }
}
