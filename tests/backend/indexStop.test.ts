// @vitest-environment node
// #2009: a host that is stopping ends an index run at the next file. Every file read before it stays indexed, the file
// being read finishes its read (no read is cut and kept as "no text"), nothing new starts, and the next host goes on
// from where the run stopped.
import { processDeadlines } from '../setup/processDeadlines';
import { afterAll, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import type { Converter } from '../../src/backend/convert';
import { folder, made, pc, put, standInConverter, tmp, val } from './docsKit';
import { processTimeout, processWait } from '../deadlines';

afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const FILES = 200;
const HELD_AT = 50;

/** The stand-in converter, held on its `HELD_AT`th file until the test lets it go. */
function heldConverter() {
  const { calls, convert } = standInConverter();
  const gate = { reached: false, release: () => {} };
  const held = Object.assign(async (...args: Parameters<Converter>) => {
    if (calls.length + 1 === HELD_AT) {
      gate.reached = true;
      await new Promise<void>((done) => { gate.release = done; });
    }
    return convert(...args);
  }, { id: convert.id, sheets: convert.sheets }) as Converter;
  return { calls, convert: held, gate };
}

it(`a stopping host ends an index run of ${FILES} files at a file boundary and keeps what it read`, async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 1; i <= FILES; i++) put(vdr, `Doc ${String(i).padStart(3, '0')}.doc`, `contract text ${i}`);
  const stopping = new AbortController();
  const held = heldConverter();
  const first = pc(root, 'office', undefined, { convert: held.convert, stopping: stopping.signal });
  val(await first.docs.index('d1', [folder(vdr)]));
  await vi.waitFor(() => expect(held.gate.reached).toBe(true), processWait);
  stopping.abort(new Error('The host is stopping'));
  held.gate.release();
  await first.docs.drainIndexing();
  expect(held.calls).toHaveLength(HELD_AT);
  const polled = val(await first.docs.poll('d1'));
  expect(polled).toMatchObject({ done: false, stopped: true });
  expect(polled.folders[0].indexed).toBe(HELD_AT);
  expect(first.docs.unread?.('d1') ?? []).toEqual([]);
  // nothing new starts while the host is stopping
  await first.docs.index('d1', [folder(vdr)]);
  await first.docs.drainIndexing();
  expect(held.calls).toHaveLength(HELD_AT);
  // the next host reads only the files the run did not get to
  const next = pc(root, 'office');
  val(await next.docs.index('d1', [folder(vdr)]));
  await next.docs.drainIndexing();
  expect(next.converted).toHaveLength(FILES - HELD_AT);
  expect(val(await next.docs.poll('d1'))).toMatchObject({ done: true });
}, processTimeout);

// LibreOffice conversions are time-bounded and not stoppable: the stop does not cut the conversion running, but every
// call a stopped command makes returns at once and never waits for it (#2009).
it('a stop returns the reads and starts of a command while a conversion is still running', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  for (let i = 1; i <= HELD_AT + 1; i++) put(vdr, `Doc ${String(i).padStart(3, '0')}.doc`, `contract text ${i}`);
  const stopping = new AbortController();
  const held = heldConverter();
  const first = pc(root, 'office', undefined, { convert: held.convert, stopping: stopping.signal });
  val(await first.docs.index('d1', [folder(vdr)]));
  await vi.waitFor(() => expect(held.gate.reached).toBe(true), processWait);
  stopping.abort(new Error('The host is stopping'));
  const never = Symbol('waited');
  const within = (work: Promise<unknown>) => Promise.race([work, new Promise((r) => setTimeout(() => r(never), 1000))]);
  expect(await within(first.docs.poll('d1'))).not.toBe(never);
  expect(await within(first.docs.index('d1', [folder(vdr)]))).not.toBe(never);
  // the conversion itself was not cut, and still finishes
  expect(held.calls).toHaveLength(HELD_AT - 1);
  held.gate.release();
  await first.docs.drainIndexing();
  expect(held.calls).toHaveLength(HELD_AT);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
