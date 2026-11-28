/** Screen newly indexed documents against settled checklist items and findings. */
import { basename, extname } from 'node:path';
import { control } from '../control';
import type { DocRecord } from './documents';
import { draftTitle, roomPath, versionOf } from './families';
import { completeObjects, isObject, list, readJson, replyFields, strings } from './lenient';
import { isCutOff, isTooLong, tokensOf, UNREAD_REPLY } from './limits';
import { inParts, partSize, type PartReply, type PartsDone } from './parts';
import { namesOnlyShown, unknownInPairs } from './recordIds';

export const ARRIVAL_FILES_REFUSED = Symbol('Arrival files could not be sent together');
const ARRIVALS = 100; // arrivals listed by metadata in one question

export function siteLease(doc: DocRecord): boolean {
  const path = roomPath(doc).split(/[\\/]/);
  const file = path.pop() ?? '';
  const title = versionOf(file)?.base ?? draftTitle(basename(file, extname(file)));
  const prefix = /^(?:\d+ )*(?:(?:draft|executed|final|form) )?/;
  const suffix = / (?:draft|executed|final|form)$/;
  const lease = /^(?:site|ground|land|solar|wind) leases?(?: agreement)?(?:$| (?:for|parcel)\b)/;
  return [...path.map(draftTitle), title].some((part) => lease.test(part.replace(prefix, '').replace(suffix, '')));
}

type Finding = { id: string; title: string; closed?: boolean };
type Item = { id: string; text: string };
type Target = { id: string; line: string; finding?: Finding };
type Impact = PartReply<DocRecord[] | null>;
type ArrivalReply = { descriptions?: unknown; affected?: unknown };
export type ArrivalFiles = { files: string[]; listing: string; got: { rec: DocRecord }[] };

type Screening = {
  width: number;
  inputLimit: number;
  outputLimit: number;
  tokensEach: (texts: string[]) => number;
  shown: (doc: DocRecord) => string;
  describe: string;
  unreachable: (error: unknown) => boolean;
  current: (part: DocRecord[]) => DocRecord[];
  ask: (prompt: string, keys: string[], files?: string[], unusable?: (text: string) => boolean) =>
    Promise<ArrivalReply | null>;
  withFiles: (part: DocRecord[], oneTarget: boolean, ask: (files?: ArrivalFiles) => Promise<Impact>) => Promise<Impact>;
  saveDescription: (docId: string, value: object) => boolean;
};

const arrivalsListed = (docs: DocRecord[], shown: Screening['shown']) =>
  docs.map((r) => `${r.docId}: ${shown(r)}`).join('\n');

const readAffected = (text: string) => readJson(text, ['affected'])?.affected;
export const affectedIn = (text: string) => list(readAffected(text));

function affectsPrompt(part: DocRecord[], targets: Target[], kit: Screening, attached?: ArrivalFiles) {
  const found = targets.filter((target) => target.finding);
  const items = targets.filter((target) => !target.finding);
  const closed = found.some((target) => target.finding?.closed)
    ? ', and findings a person has closed, marked (closed), which new documents may bring into question' : '';
  const blocks = [
    `These documents have just arrived in the deal's data room:\n${arrivalsListed(part, kit.shown)}`,
    ...(found.length ? [`These are the deal's open findings${closed}:\n${found.map((t) => t.line).join('\n')}`] : []),
    ...(items.length ? [`These are the checklist items already settled:\n${items.map((t) => t.line).join('\n')}`] : []),
  ];
  const question = 'Which of them could the new documents change? Think of knock-on effects, not only of matching '
    + 'words: a contract that ends changes everything that rested on it. Name each by its id, with the id of the new '
    + 'document that could change it.';
  const affected = '"affected": ["<finding or item id> <document id>"]';
  if (!attached) return `${blocks.join('\n\n')}\n\n${question}\nReply as JSON: {${affected}}`;
  const descriptions = '"descriptions": [{"docId": "<document id>", "summary": "…", "keywords": ["…"]}]';
  return [
    ...blocks, `Attached documents in file order:\n${attached.listing}`,
    'Describe each attached document using its contents and exact document ID. Describe only the attached files.',
    kit.describe, question, 'Use an empty affected list if none could change.',
    `Reply as one JSON object in this order: {${descriptions}, ${affected}}`,
  ].join('\n\n');
}

class DescriptionWriteError extends Error {
  constructor(cause: unknown) { super('The description could not be saved.', { cause }); }
}

function saveDescriptions(
  attached: ArrivalFiles, descriptions: unknown, shownIds: string[], save: Screening['saveDescription'],
) {
  if (!Array.isArray(descriptions)) return;
  const ids = new Set(attached.got.map((s) => s.rec.docId));
  for (const value of descriptions.filter(isObject)) {
    if (typeof value.docId !== 'string' || !ids.has(value.docId)) continue;
    if (!namesOnlyShown(JSON.stringify(value), shownIds)) continue;
    try { if (save(value.docId, value)) ids.delete(value.docId); }
    catch (e) { throw new DescriptionWriteError(e); }
  }
}

/** Keep closed descriptions and recoverable impact pairs independently when a reply cuts off. */
function readCutoff(text: string, keys: string[], save: (descriptions: unknown) => void) {
  const fields = replyFields(text, keys);
  const descriptions = fields.get('descriptions');
  if (descriptions) {
    const values = descriptions.complete ? descriptions.value : completeObjects(descriptions.text);
    save(values);
  }
  const affected = fields.get('affected');
  return { affected: affected?.value, cut: !affected?.complete };
}

async function readReply(
  kit: Screening, prompt: string, unusable: (text: string) => boolean, shownIds: string[], attached?: ArrivalFiles,
) {
  const keys = attached ? ['descriptions', 'affected'] : ['affected'];
  const save = (descriptions: unknown) => {
    if (attached) saveDescriptions(attached, descriptions, shownIds, kit.saveDescription);
  };
  try {
    const reply = await kit.ask(prompt, keys, attached?.files, attached ? undefined : unusable);
    save(reply?.descriptions);
    return { affected: reply?.affected, cut: false };
  } catch (e) {
    if (!isCutOff(e)) throw e;
    const { partial, text = '' } = e as { partial?: ArrivalReply | null; text?: string };
    if (attached) return readCutoff(text, keys, save);
    return { affected: partial?.affected, cut: true };
  }
}

function impactPairs(affected: unknown, cut: boolean, ids: string[], docIds: string[]): string[] | null {
  if (!Array.isArray(affected) && (typeof affected !== 'string' || !affected.trim())) return null;
  const pairs = list(affected);
  const whole = cut ? pairs.slice(0, -1) : pairs;
  return unknownInPairs(whole, ids, docIds).length ? null : strings(whole);
}

function impactReply(part: DocRecord[], ids: string[], pairs: string[], cut: boolean): Impact {
  const got = new Map<number, DocRecord[] | null>(cut ? [] : ids.map((_, k) => [k, null]));
  for (const pair of pairs) {
    const [target, ...documents] = pair.split(' ');
    const slot = ids.indexOf(target);
    const old = got.get(slot) ?? [];
    const named = part.filter((r) => documents.includes(r.docId));
    got.delete(slot); // preserve the order of the targets in the reply
    got.set(slot, [...new Set([...old, ...named])]);
  }
  return { got, ...(cut ? { cut: ids.map((_, k) => k).filter((k) => !got.has(k)) } : {}) };
}

async function askAffected(
  kit: Screening, part: DocRecord[], targets: Target[], attached?: ArrivalFiles,
): Promise<Impact> {
  const ids = targets.map((t) => t.id);
  const docIds = part.map((r) => r.docId);
  const shownIds = [...ids, ...docIds];
  const unusable = (text: string) => {
    const affected = readAffected(text);
    return affected === null || !namesOnlyShown(text, shownIds)
      || unknownInPairs(list(affected), ids, docIds).length > 0;
  };
  const prompt = affectsPrompt(part, targets, kit, attached);
  const { affected, cut } = await readReply(kit, prompt, unusable, shownIds, attached);
  const pairs = impactPairs(affected, cut, ids, docIds);
  if (attached && (!pairs || (cut && !pairs.length))) return askAffected(kit, kit.current(part), targets);
  if (!pairs) throw Object.assign(new Error(UNREAD_REPLY), { code: 'unread' });
  return impactReply(part, ids, pairs, cut);
}

function affectsSize(part: DocRecord[], targets: Target[], kit: Screening): number {
  const share = control.limits.partShare / 100;
  const room = Math.max(1, kit.inputLimit - Math.ceil(tokensOf(arrivalsListed(part, kit.shown)) / share));
  return partSize({
    cap: targets.length, out: kit.tokensEach(targets.map((t) => `"${t.id} ${part[0].docId}", `)),
    outLimit: kit.outputLimit, in: kit.tokensEach(targets.map((t) => t.line)), inLimit: room,
  });
}

function screenBatch(kit: Screening, part: DocRecord[], targets: Target[], describe: Set<string>) {
  const candidates = part.filter((r) => describe.has(r.docId));
  let current = part;
  let first = true;
  return inParts(targets, affectsSize(part, targets, kit), async (these) => {
    if (!first || !candidates.length) return askAffected(kit, current, these);
    const answer = await kit.withFiles(candidates, these.length === 1, (files) => askAffected(kit, part, these, files));
    first = false; // a refused request keeps the files attached when retried with fewer targets
    current = kit.current(part);
    return answer;
  });
}

type Affected = { findings: Map<string, DocRecord[]>; items: Set<string>; unsaid: Set<string> };
function takeAffected(named: DocRecord[] | null, target: Target, out: Affected) {
  if (!named) return;
  if (target.finding) {
    out.findings.set(target.id, [...new Set([...(out.findings.get(target.id) ?? []), ...named])]);
  } else {
    out.items.add(target.id);
  }
}

function keepBatch(done: PartsDone<DocRecord[] | null>, targets: Target[], out: Affected) {
  for (const k of [...done.left, ...done.unasked]) out.unsaid.add(targets[k].id);
  for (const [k, named] of done.got) takeAffected(named, targets[k], out);
}

const stoppedEarly = (error: unknown) => error !== undefined && !isCutOff(error) && !isTooLong(error);

function nextBatch(remaining: DocRecord[], size: number, describing: Set<string>, width: number): DocRecord[] {
  const batch = remaining.slice(0, size);
  const extra = batch.filter((r) => describing.has(r.docId))[Math.max(1, width)];
  return extra ? batch.slice(0, batch.indexOf(extra)) : batch;
}

export async function screenArrivals(
  kit: Screening, arrived: DocRecord[], findings: Finding[], items: Item[], describing: Set<string>,
): Promise<Affected> {
  const targets: Target[] = [
    ...findings.map((f) => ({ id: f.id, line: `${f.id}: ${f.title}${f.closed ? ' (closed)' : ''}`, finding: f })),
    ...items.map((it) => ({ id: it.id, line: `${it.id}: ${it.text}` })),
  ];
  const out: Affected = { findings: new Map(), items: new Set(), unsaid: new Set() };
  let remaining = arrived;
  let size = ARRIVALS;
  while (remaining.length) {
    const part = nextBatch(remaining, size, describing, kit.width);
    const done = await screenBatch(kit, part, targets, describing);
    if (done.stopped === ARRIVAL_FILES_REFUSED) {
      if (part.length === 1) describing.delete(part[0].docId);
      size = Math.ceil(part.length / 2);
      continue;
    }
    // Keep the arrival pending if its description could not be written.
    if (kit.unreachable(done.stopped) || done.stopped instanceof DescriptionWriteError) throw done.stopped;
    keepBatch(done, targets, out);
    remaining = remaining.slice(part.length);
    if (stoppedEarly(done.stopped)) {
      if (remaining.length) out.unsaid = new Set(targets.map((t) => t.id));
      break;
    }
    size = ARRIVALS;
  }
  return out;
}
