import { expect, it, vi } from 'vitest';
import { publishedName } from '../../src/backend/sealedSave';
import { errorText } from '../../src/domain/result';
import { processDeadlines } from '../setup/processDeadlines';
import { fixture, holdSharedStage, save } from './sharedFolderAdapterKit';

const recoveryTargets = 2_001;

it('retains the same 2,001 frozen recovery targets under blocked poll and Check now', {
  // Windows CI passed this test in 174,515 ms. An earlier run reported 211,565 ms against a 60 s watchdog.
  // Allow about three times the measured passing time, rounded to nine minutes.
  timeout: 540_000,
}, ({ onTestFailed }) => {
  const phases: string[] = [];
  let phase = 'freeze';
  let started = performance.now();
  const timing = () => `${phase}: ${Math.round(performance.now() - started)} ms`;
  const advance = (next: string) => {
    phases.push(timing());
    phase = next;
    started = performance.now();
  };
  onTestFailed(() => console.error(`Frozen recovery phases: ${[...phases, timing()].join(', ')}`));
  const { adapter, pending, folder, shared } = fixture();
  const saves = Array.from({ length: recoveryTargets }, (_, index) => save(index + 1));
  const targets = saves.map((sealed) => {
    const { target } = pending.freeze(sealed);
    expect(target).toBe(publishedName(sealed));
    return target;
  });
  advance('blocked poll');
  const held = holdSharedStage(shared, 'EACCES');
  try {
    const polled = adapter.poll();
    expect(polled).toMatchObject({ records: [], incomplete: true });
    expect(polled.evidence.map(({ name }) => name).sort()).toEqual([...targets].sort());
    expect(polled.evidence.map(({ error }) => errorText(error))).toEqual(
      targets.map(() => expect.stringContaining('EACCES')),
    );
    advance('blocked Check now');
    for (const [index, sealed] of saves.entries()) {
      const retained = pending.get(sealed.saveId);
      expect(retained).toMatchObject({ target: targets[index], status: 'refused', sealed: { bytes: sealed.bytes } });
      const checked = adapter.checkNow(sealed.saveId);
      expect(checked).toMatchObject({ status: 'refused', save: retained });
    }
    expect(folder.list()).toEqual([]);
  } finally {
    held.mockRestore();
  }
  advance('unblocked Check now');
  for (const sealed of saves) expect(adapter.checkNow(sealed.saveId).status).toBe('committed');
  advance('recovered poll');
  const recovered = adapter.poll();
  expect(recovered).toMatchObject({ incomplete: false, evidence: [] });
  expect(new Map(recovered.records.map(({ saveId, bytes }) => [saveId, bytes]))).toEqual(
    new Map(saves.map(({ saveId, bytes }) => [saveId, bytes])),
  );
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
