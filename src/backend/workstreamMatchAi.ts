/**
 * The model's match of checklist items to the firm's workstreams, as a checklist is brought in (ai.ts
 * `matchWorkstreams`). Each item is shown under its heading, numbered for this prompt only with a W handle, and the
 * model names one workstream from the firm's list for the items it can place. Code checks every name against the list.
 */
import { namesMatch } from '../domain/names';
import { foldWhitespace } from '../domain/whitespace';
import { asData } from './documentData';
import { isObject, list } from './lenient';
import { unreadBecause } from './aiFailure';
import { isCutOff } from './limits';
import { inParts } from './parts';

/** an item as the model is shown it: its wording and the headings it sits under */
export interface WorkstreamItem { text: string; section?: string; subsection?: string }

/** how many reply tokens one item's answer takes, for sizing a part: `"W123": "Environmental & Social"` */
export const WORKSTREAM_REPLY_TOKENS = 16;

const handleOf = (n: number): string => `W${n}`;
const headingOf = ({ section, subsection }: WorkstreamItem): string =>
  [section, subsection].map((name) => foldWhitespace(name ?? '')).filter(Boolean).join(' / ');

/** The items grouped as they come under their headings: a heading line each time it changes, then its items. */
function shownItems(part: WorkstreamItem[]): string {
  const lines: string[] = [];
  let heading = '';
  part.forEach((item, at) => {
    const own = headingOf(item);
    if (own !== heading) {
      heading = own;
      // an item with no heading after one with a heading is marked, so it is not read as under the earlier heading
      lines.push(own ? `Under "${own}":` : 'Under no heading:');
    }
    lines.push(`[${handleOf(at + 1)}] ${foldWhitespace(item.text)}`);
  });
  return lines.join('\n');
}

export function workstreamPrompt(part: WorkstreamItem[], workstreams: readonly string[]): string {
  return [
    'These are items of a due diligence checklist for project-finance deals, each under the heading it sits in.',
    'Each item starts with its handle in square brackets, such as [W12]; the handle is not part of the item.',
    asData(shownItems(part)),
    '',
    `Which workstream does each item belong to? The workstreams are: ${workstreams.join(' | ')}.`,
    'Name one workstream from that list for each item you can place, copied exactly as written; leave out an item',
    'that fits none of them. Reply as JSON: {"items": [{"n": "W3", "workstream": "…"}]}',
  ].join('\n');
}

/**
 * The answers as places in the part, in the list's own spelling. An unknown handle or a name off the list is dropped,
 * and a handle answered twice with different names is unresolved, so it is left out.
 */
export function workstreamReply(
  reply: { items?: unknown }, count: number, workstreams: readonly string[],
): Map<number, string> {
  const got = new Map<number, string>();
  const conflicting = new Set<number>();
  for (const row of list(reply.items)) {
    if (!isObject(row) || typeof row.n !== 'string' || typeof row.workstream !== 'string') continue;
    const at = /^W(\d+)$/.exec(row.n)?.[1];
    const place = at === undefined ? 0 : Number(at);
    const name = workstreams.find((workstream) => namesMatch(workstream, row.workstream as string));
    if (place < 1 || place > count || !name) continue;
    if (got.has(place - 1) && got.get(place - 1) !== name) conflicting.add(place - 1);
    got.set(place - 1, name);
  }
  for (const at of conflicting) got.delete(at);
  return got;
}

type Reply = { items?: unknown } | null;

/**
 * One part of the items asked and read, by place in the part: the workstream a whole reply names, and "" for an item it
 * does not name (judged, and unplaced). A reply cut off at the length limit gives only the entries that came whole, and
 * every item it did not answer is asked again. A reply that cannot be read fails the part.
 */
export async function matchPart(
  part: WorkstreamItem[], workstreams: readonly string[], ask: (prompt: string) => Promise<Reply>,
): Promise<{ got: Map<number, string>; cut?: number[] }> {
  let reply: Reply;
  let cut = false;
  try {
    reply = await ask(workstreamPrompt(part, workstreams));
  } catch (error) {
    if (!isCutOff(error)) throw error;
    cut = true;
    reply = (error as { partial?: Reply }).partial ?? null;
  }
  if (!cut && (!reply || !Array.isArray(reply.items))) {
    throw unreadBecause('The reply had no "items" list.');
  }
  // a cut-off reply's last entry may be half written
  const rows = cut ? list(reply?.items).slice(0, -1) : reply?.items;
  const got = workstreamReply({ items: rows }, part.length, workstreams);
  const places = Array.from({ length: part.length }, (_, at) => at);
  if (cut) return { got, cut: places.filter((at) => !got.has(at)) };
  return { got: new Map(places.map((at) => [at, got.get(at) ?? ''])) };
}

/** What `matchWorkstreams` needs from its service: the model's limits and its JSON reply for a prompt. */
export interface MatchService {
  size: (items: WorkstreamItem[]) => number;
  ask: (prompt: string) => Promise<Reply>;
}

/**
 * All the items in parts of `size`: the matches from the parts that answered, and the places of the items no part
 * answered (`missed`), with the error that stopped the run when there is one.
 */
export async function matchItems(items: WorkstreamItem[], workstreams: readonly string[], service: MatchService) {
  const done = await inParts(items, service.size(items), (part) => matchPart(part, workstreams, service.ask));
  const found = [...done.got]
    .filter(([, workstream]) => workstream)
    .sort((a, b) => a[0] - b[0])
    .map(([at, workstream]) => ({ at, workstream }));
  const missed = items.flatMap((_, at) => (done.got.has(at) ? [] : [at]));
  return { found, missed, answered: done.got.size > 0, stopped: done.stopped };
}
