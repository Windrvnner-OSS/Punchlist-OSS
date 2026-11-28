import type { Sent } from './agentKit';
import { noun } from './agentPrompts';

/** The two existing presentations for one batch's verified evidence. */
export type FolderFinding = { full: string; short: string; cited: Sent[] };
type Listing = { before: ReadonlySet<Sent>; line(doc: Sent): string };
type FindingsFit = { lines: string[]; over: Sent[][]; shown: Set<Sent>; used: number };

const RETRY_HEADING = '\nUnavailable files:';
const LISTING_HEADING_CHARS = '\n\nDocuments opened so far (cite them by id):\n'.length;

/** Leave a usable path and evidence in view before fitting optional passages (#480, #1430). */
export function fitFolderPresentation(
  findings: FolderFinding[],
  unavailablePaths: string[],
  listing: Listing,
  room: number,
): { names: string; found: FindingsFit } {
  const paths = unavailablePaths.map((path) => `\n- ${path}`);
  const compact = fitFindings(findings, listing, Infinity, 0);
  const evidenceRoom = evidenceFloor(findings, listing, compact.used, room);
  const reserved = retryReserve(paths, room - evidenceRoom);
  const findingRoom = room - reserved;
  let found = boundedFindings(findings, listing, findingRoom, room);
  // Optional excerpts must not displace compact citations when those citations and the retry paths fit together.
  if (compact.used <= findingRoom && found.over.length && (reserved || !found.shown.size)) found = compact;
  const names = retryNames(paths, room - found.used);
  return { names, found };
}

/** Evidence fits as one line with the rest counted, or as all its compact lines. */
function evidenceFloor(findings: FolderFinding[], listing: Listing, compactCost: number, room: number): number {
  if (!findings.length) return 0;
  const overflow = findings.length > 1 ? moreCost(findings.length - 1) : 0;
  const fullLimit = (room - overflow) / 2;
  let smallest = Infinity;
  for (const finding of findings) {
    const docs = finding.cited.filter((doc) => !listing.before.has(doc));
    const prefix = 1 + listingCost(docs, listing, false);
    const full = prefix + finding.full.length;
    const short = prefix + finding.short.length;
    smallest = Math.min(smallest, short, full <= fullLimit ? full : Infinity);
  }
  const evidence = Math.min(smallest + overflow, compactCost);
  return evidence <= room ? evidence : moreCost(findings.length);
}

/** Reserve all names when they fit together, or prioritize the first path that fits. */
function retryReserve(paths: string[], room: number): number {
  if (!paths.length) return 0;
  const left = room - RETRY_HEADING.length;
  const all = paths.reduce((total, path) => total + path.length, 0);
  if (all <= left) return RETRY_HEADING.length + all;
  const first = paths.find((path) => path.length <= left);
  return first ? RETRY_HEADING.length + first.length : 0;
}

function retryNames(paths: string[], room: number): string {
  const lines: string[] = [];
  let left = room - RETRY_HEADING.length;
  for (const path of paths) {
    if (path.length <= left) {
      lines.push(path);
      left -= path.length;
    }
  }
  return lines.length ? RETRY_HEADING + lines.join('') : '';
}

/** Fit again with the space used by the count of undisplayed findings. */
function boundedFindings(findings: FolderFinding[], listing: Listing, room: number, resultRoom: number): FindingsFit {
  let reserve = 0;
  let fit = fitFindings(findings, listing, room, resultRoom / 2);
  while (fit.over.length && reserve < moreCost(fit.over.length)) {
    reserve = moreCost(fit.over.length);
    fit = fitFindings(findings, listing, room - reserve, (resultRoom - reserve) / 2);
  }
  if (fit.over.length) {
    fit.lines.push(moreLine(fit.over.length));
    fit.used += moreCost(fit.over.length);
  }
  return fit;
}

/** A newly cited file gets one listing line, and the first such file needs the listing heading. */
function listingCost(docs: Sent[], listing: Listing, hasHeading: boolean): number {
  const heading = !hasHeading && docs.length ? LISTING_HEADING_CHARS : 0;
  return docs.reduce((sum, doc) => sum + listing.line(doc).length + 1, heading);
}

/** Allow full evidence in the first half of the result, within the space left after reserving paths. */
function fitFindings(findings: FolderFinding[], listing: Listing, room: number, fullLimit: number): FindingsFit {
  let used = 0;
  let hasHeading = false;
  const lines: string[] = [];
  const over: Sent[][] = [];
  const shown = new Set<Sent>();
  for (const finding of findings) {
    const docs = finding.cited.filter((doc) => !listing.before.has(doc) && !shown.has(doc));
    const prefix = 1 + listingCost(docs, listing, hasHeading);
    const fullFits = used + prefix + finding.full.length <= Math.min(room, fullLimit);
    const line = fullFits ? finding.full : finding.short;
    if (used + prefix + line.length > room) {
      over.push(docs);
      continue;
    }
    lines.push(line);
    used += prefix + line.length;
    hasHeading ||= docs.length > 0;
    for (const doc of finding.cited) shown.add(doc);
  }
  return { lines, over, shown, used };
}

function moreCost(over: number): number {
  return 1 + moreLine(over).length;
}

function moreLine(over: number): string {
  return `${over} more ${noun(over, 'batch', 'batches')} found passages, past what fits here: search the folder for `
    + 'what they hold.';
}
