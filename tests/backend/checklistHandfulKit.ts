import { readChecklistHandfuls, readRequiredChecklistHandful } from '../../src/backend/ownReads';

export function readHandfuls(
  rows: Parameters<typeof readChecklistHandfuls>[0],
  docs: Parameters<typeof readChecklistHandfuls>[1],
  { explicit, losses = new Map(), ...read }:
    Omit<Parameters<typeof readChecklistHandfuls>[2], 'losses'>
    & { explicit: boolean; losses?: Parameters<typeof readChecklistHandfuls>[2]['losses'] },
) {
  return explicit
    ? readRequiredChecklistHandful(rows, docs, { ...read, losses }, read.planned)
    : readChecklistHandfuls(rows, docs, { ...read, losses });
}
