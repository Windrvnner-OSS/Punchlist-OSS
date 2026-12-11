// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { expectOk } from '../expectOk';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { newDeal, pcApp, pdf, put, StandInService, tmp } from './kit';
import type { UsageEntry, UsageLine } from '../../src/ports/usage';
import { isAgentAsk, itemsIn } from '../backend/reviewKit';

const ordered = (lines: UsageLine[]) => [...lines].sort((a, b) =>
  a.kind.localeCompare(b.kind) || a.model.localeCompare(b.model));

it('keeps the first pass tally on this PC and reports damaged lines after restart', async () => {
  const root = tmp();
  const room = path.join(root, 'room');
  put(room, 'Facility.pdf', pdf('Facility agreement'));
  const service = new StandInService((call) => JSON.stringify(isAgentAsk(call)
    ? { items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap', need: 'No evidence.' })) }
    : { summary: 'Facility agreement', keywords: ['facility'],
      text: [[{ sentence: 'Facility agreement', absent: true }]], sources: [] }));
  service.usageOf = () => ({ input: 10, output: 2 });
  const options = {
    service, settleMs: 1,
    checklist: () => ({ broad: [{ id: 'facility', text: 'Confirm the facility.' }], product: [], sector: [] }),
  };
  const pc = await pcApp(root, 'office', options);
  let dealId: string;
  let saved: UsageEntry[];
  try {
    dealId = await newDeal(pc, 'Facility', room);
    saved = await pc.backend.ai.usageLog();
    const firstPass = saved.find((entry) => 'run' in entry && entry.run === 'firstPass');
    expect(firstPass).toMatchObject({ dealId });
    expect(ordered(saved.flatMap((entry) => 'calls' in entry ? entry.calls : [])))
      .toEqual(ordered(pc.backend.ai.usage()));
    expect(fs.readdirSync(pc.dirs.shared).filter((name) => name.startsWith('usage.'))).toEqual([]);
  } finally {
    await pc.backend.close();
  }
  fs.appendFileSync(path.join(pc.dirs.local, 'usage.1.jsonl'), '{"broken":true}\n{"partial"');
  const restarted = await pcApp(root, 'office', options);
  try {
    const entries = await restarted.backend.ai.usageLog({ dealId });
    expect(entries.filter((entry) => 'run' in entry)).toEqual(saved);
    expect(entries.filter((entry) => 'line' in entry)).toEqual([
      expect.objectContaining({ line: expect.any(Number), raw: '{"broken":true}' }),
      expect.objectContaining({ line: expect.any(Number), raw: '{"partial"' }),
    ]);
    expect(await restarted.backend.ai.usageLog({ dealId: 'different', since: '2099-01-01' }))
      .toEqual(entries.filter((entry) => 'line' in entry));

    const question = { dealId, message: 'What is here?', history: [], model: 'standard' };
    const chat = await restarted.backend.ai.answer(question);
    expectOk(chat);
    await restarted.backend.idle();
    const after = await restarted.backend.ai.usageLog({ dealId });
    expect(after.slice(0, entries.length)).toEqual(entries);
    expect(after.slice(entries.length)).toContainEqual(expect.objectContaining({
      run: 'answer',
      dealId,
      calls: expect.arrayContaining([expect.objectContaining({ kind: 'answer', unreported: 0 })]),
    }));
  } finally {
    await restarted.backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
