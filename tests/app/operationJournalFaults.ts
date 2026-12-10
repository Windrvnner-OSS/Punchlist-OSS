import fs from 'node:fs';
import { vi } from 'vitest';
import { Operation } from '../../src/domain/model';
import { journalRecords } from '../adapters/journalFixtures';

export function diskOperation(file: string, opId: string) {
  return Operation.parse(journalRecords(fs.readFileSync(file))[opId].data);
}

export function refuseUndoReceipts(file: string, originalId: string, persistent: boolean) {
  const write = fs.writeSync;
  const open = fs.openSync;
  const close = fs.closeSync;
  const descriptors = new Set<number>();
  let refused = 0;
  const opening = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
    const fd = open(target, flags, mode);
    if (target === file && flags === 'a') {
      descriptors.add(fd);
    }
    return fd;
  });
  const closing = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    descriptors.delete(fd);
    close(fd);
  });
  const spy = vi.spyOn(fs, 'writeSync').mockImplementation((...args: unknown[]) => {
    const [fd, bytes] = args;
    if (typeof fd === 'number' && descriptors.has(fd) && Buffer.isBuffer(bytes) && (persistent || !refused)) {
      const records = journalRecords(bytes);
      const original = records[originalId]?.data as Operation | undefined;
      const settledUndo = Object.values(records).some(({ data }) => {
        const op = data as Operation;
        return op.command === 'Undo' && op.state === 'succeeded';
      });
      if (original?.undoneBy || settledUndo) {
        refused++;
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
    }
    return Reflect.apply(write, fs, args);
  });
  const restore = () => {
    opening.mockRestore();
    closing.mockRestore();
    spy.mockRestore();
  };
  return { refusals: () => refused, restore };
}
