import type { Sent } from './agentKit';
import { noun } from './agentPrompts';

/** The two existing presentations for one batch's verified evidence. */
export type FolderFinding = { full: string; short: string; cited: Sent[] };
type Listing = { before: ReadonlySet<Sent>; line(doc: Sent): string };
type FindingsFit = { lines: string[]; over: Sent[][]; shown: Set<Sent>; used: number };
type FamilyFit = { text: string; keep(): void };
type EvidenceFit = Omit<FindingsFit, 'lines'> & { selected: FolderFinding[] };

const RETRY_HEADING = '\nUnavailable files:';
/** Names left out for room are counted, never dropped silently. */
const retryNotice = (omitted: number) => `\n${omitted} more unavailable ${noun(omitted, 'file')} not shown.`;
const LISTING_HEADING_CHARS = '\n\nDocuments opened so far (cite them by id):\n'.length;

/** Leave a usable path and evidence in view before fitting optional passages (#480, #1430). */
export function fitFolderPresentation(
  findings: FolderFinding[],
  unavailablePaths: string[],
  listing: Listing,
  room: number,
  fitFamilies?: (docs: ReadonlySet<Sent>, room: number) => FamilyFit,
): { names: string; families: string; found: FindingsFit } {
  const paths = [...new Set(unavailablePaths)].map((path) => `\n- ${path}`);
  let familyRoom = 0;
  for (;;) {
    const { names, evidence } = fitCitationsAndPaths(findings, paths, listing, room - familyRoom);
    const spare = room - names.length - evidence.used;
    const fitted = fitFamilies?.(evidence.shown, spare);
    const families = fitted?.text ?? '';
    if (families.length && families.length > spare && families.length > familyRoom) {
      familyRoom = families.length;
      continue;
    }
    fitted?.keep();
    return { names, families, found: expandEvidence(evidence, room - names.length - families.length) };
  }
}

function fitCitationsAndPaths(findings: FolderFinding[], paths: string[], listing: Listing, room: number) {
  const reserved = paths.length ? retryReserve(paths, room - evidenceFloor(findings, listing, room)) : [];
  const evidence = boundedEvidence(findings, listing, room - retryCost(reserved, paths.length));
  const names = retryNames(paths, reserved, room - evidence.used);
  return { names, evidence };
}

/** Evidence fits as one line with the rest counted, or as all its compact lines. */
function evidenceFloor(findings: FolderFinding[], listing: Listing, room: number): number {
  if (!findings.length) return 0;
  const overflow = findings.length > 1 ? moreCost(findings.length - 1) : 0;
  let smallest = Infinity;
  for (const finding of findings) {
    const docs = finding.cited.filter((doc) => !listing.before.has(doc));
    smallest = Math.min(smallest, 1 + listingCost(docs, listing, false) + finding.short.length);
  }
  const compactCost = fitEvidence(findings, listing, Infinity).used;
  const evidence = Math.min(smallest + overflow, compactCost);
  return evidence <= room ? evidence : moreCost(findings.length);
}

/** Reserve all names when they fit together, or the first path that fits with room for the omission count. */
function retryReserve(paths: string[], room: number): string[] {
  if (retryCost(paths) <= room) return paths;
  const left = room - RETRY_HEADING.length - retryNotice(paths.length).length;
  const first = paths.find((path) => path.length <= left);
  return first ? [first] : [];
}

/** The room the shown names take, with their omission count when some of `total` are left out. */
function retryCost(paths: string[], total = paths.length): number {
  if (!paths.length) return 0;
  const omitted = paths.length < total ? retryNotice(total).length : 0;
  return paths.reduce((sum, path) => sum + path.length, RETRY_HEADING.length) + omitted;
}

function retryNames(paths: string[], reserved: string[], room: number): string {
  const selected = new Set(reserved);
  const noticeRoom = reserved.length ? 0 : retryNotice(paths.length).length;
  let left = room - Math.max(RETRY_HEADING.length, retryCost(reserved, paths.length)) - noticeRoom;
  for (const path of paths) {
    if (!selected.has(path) && path.length <= left) {
      selected.add(path);
      left -= path.length;
    }
  }
  const lines = paths.filter((path) => selected.has(path));
  const omitted = paths.length - lines.length;
  const notice = omitted ? retryNotice(omitted) : '';
  if (lines.length) return RETRY_HEADING + lines.join('') + notice;
  return notice.length <= room ? notice : '';
}

/** Fit again with the space used by the count of undisplayed findings. */
function boundedEvidence(findings: FolderFinding[], listing: Listing, room: number): EvidenceFit {
  let reserve = 0;
  let fit = fitEvidence(findings, listing, room);
  while (fit.over.length && reserve < moreCost(fit.over.length)) {
    reserve = moreCost(fit.over.length);
    fit = fitEvidence(findings, listing, room - reserve);
  }
  if (fit.over.length) fit.used += moreCost(fit.over.length);
  return fit;
}

/** Expand selected lines using spare room. Their verified locations and document listings stay the same. */
function expandEvidence({ selected, over, shown, used }: EvidenceFit, room: number): FindingsFit {
  let spare = room - used;
  const lines = selected.map((finding) => {
    const extra = finding.full.length - finding.short.length;
    if (extra > spare) return finding.short;
    spare -= extra;
    return finding.full;
  });
  if (over.length) lines.push(moreLine(over.length));
  return { lines, over, shown, used: room - spare };
}

/** A newly cited file gets one listing line, and the first such file needs the listing heading. */
function listingCost(docs: Sent[], listing: Listing, hasHeading: boolean): number {
  const heading = !hasHeading && docs.length ? LISTING_HEADING_CHARS : 0;
  return docs.reduce((sum, doc) => sum + listing.line(doc).length + 1, heading);
}

/** Choose compact citations in folder order using their real document listing costs. */
function fitEvidence(findings: FolderFinding[], listing: Listing, room: number): EvidenceFit {
  let used = 0;
  let hasHeading = false;
  const selected: FolderFinding[] = [];
  const over: Sent[][] = [];
  const shown = new Set<Sent>();
  for (const finding of findings) {
    const docs = finding.cited.filter((doc) => !listing.before.has(doc) && !shown.has(doc));
    const prefix = 1 + listingCost(docs, listing, hasHeading);
    if (used + prefix + finding.short.length > room) {
      over.push(docs);
      continue;
    }
    selected.push(finding);
    used += prefix + finding.short.length;
    hasHeading ||= docs.length > 0;
    for (const doc of finding.cited) shown.add(doc);
  }
  return { selected, over, shown, used };
}

function moreCost(over: number): number {
  return 1 + moreLine(over).length;
}

function moreLine(over: number): string {
  return `${over} more ${noun(over, 'batch', 'batches')} found passages, past what fits here: search the folder for `
    + 'what they hold.';
}
