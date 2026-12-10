import { z } from 'zod';
import { expected } from '../domain/errors';
import { Envelope } from '../domain/model';
import { sha256 } from '../domain/sha256';

const mutation = z.union([
  z.strictObject({ put: z.strictObject({ id: z.string(), env: Envelope.extend({ kind: z.literal('op') }) }) }),
  z.strictObject({ delete: z.string() }),
]);
const batch = z.array(mutation);
export type JournalMutation = { put: { id: string; env: Envelope } } | { delete: string };

type Span = { start: number; end: number };
export type JournalScan = {
  frames: (Span & { mutations: JournalMutation[] })[];
  damage: (Span & { reason: 'invalid frame' | 'torn tail' })[];
  tornTail: boolean;
};

const prefix = '\nJ1:';
const headerLength = prefix.length + 65;
const headerPattern = /^\nJ1:([a-f0-9]{64})\t$/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LF = 10;

export function encodeJournalFrame(mutations: readonly JournalMutation[]): string {
  const payload = JSON.stringify(mutations);
  return `${prefix}${sha256(payload)}\t${payload}\n`;
}

export function journalFrameSize(mutations: readonly JournalMutation[]): number {
  return headerLength + Buffer.byteLength(JSON.stringify(mutations)) + 1;
}

function header(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes.subarray(0, headerLength));
}

function decodedPayload(payload: Uint8Array): string | undefined {
  try {
    return utf8.decode(payload);
  } catch (error) {
    expected(error, TypeError);
  }
}

function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    expected(error, SyntaxError);
  }
}

function decode(bytes: Uint8Array): JournalMutation[] | undefined {
  const digest = headerPattern.exec(header(bytes))?.[1];
  if (!digest) {
    return;
  }
  const payload = bytes.subarray(headerLength);
  if (sha256(payload) !== digest) {
    return;
  }
  const text = decodedPayload(payload);
  if (text === undefined) {
    return;
  }
  const parsed = batch.safeParse(parsePayload(text));
  if (parsed.success) {
    return parsed.data;
  }
}

function isTorn(bytes: Uint8Array): boolean {
  const start = header(bytes);
  if (bytes.length < prefix.length) {
    return prefix.startsWith(start);
  }
  if (bytes.length < headerLength) {
    return /^\nJ1:[a-f0-9]{0,64}$/.test(start);
  }
  if (!headerPattern.test(start)) {
    return false;
  }
  if (decode(bytes)) {
    return true;
  }
  const text = decodedPayload(bytes.subarray(headerLength));
  return text === undefined || parsePayload(text) === undefined;
}

// When one separator was lost, leave the remaining LF to the later complete frame.
function opensFreshFrame(bytes: Uint8Array, start: number): boolean {
  if (!headerPattern.test(header(bytes.subarray(start)))) {
    return false;
  }
  const end = bytes.indexOf(LF, start + 1);
  return end !== -1 && !!decode(bytes.subarray(start, end));
}

export function scanJournalFrames(bytes: Uint8Array): JournalScan {
  const result: JournalScan = { frames: [], damage: [], tornTail: false };
  let covered = 0;
  let start = bytes.indexOf(LF);
  while (start !== -1) {
    const close = bytes.indexOf(LF, start + 1);
    if (close === -1) {
      break;
    }
    const mutations = opensFreshFrame(bytes, close) ? undefined : decode(bytes.subarray(start, close));
    if (mutations) {
      if (start > covered) {
        result.damage.push({ start: covered, end: start, reason: 'invalid frame' });
      }
      covered = close + 1;
      result.frames.push({ start, end: covered, mutations });
      start = bytes.indexOf(LF, covered);
    } else {
      start = close;
    }
  }
  if (covered < bytes.length) {
    result.tornTail = !result.damage.length && start === covered && isTorn(bytes.subarray(covered));
    const reason = result.tornTail ? 'torn tail' : 'invalid frame';
    result.damage.push({ start: covered, end: bytes.length, reason });
  }
  return result;
}
