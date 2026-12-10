import fs from 'node:fs';
import path from 'node:path';
import type { AiOptions } from '../../src/backend/ai';
import { vi } from 'vitest';
import { doc, itemsIn, Mem, setup } from './reviewKit';

export const item = { id: 'model', text: 'The model has been audited' };
export const open = (shared?: AiOptions['shared'], local: AiOptions['local'] = new Mem(),
  checkInstall?: { id: string; owns: () => boolean }) => setup(
  (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
  { d1: [doc(1, 'Financial Model.pdf')] },
  {
    shared, local, ...(checkInstall ? { checkInstall } : {}),
    checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
  },
);

export function refuseCompletion(directory: string) {
  const write = fs.writeFileSync;
  return vi.spyOn(fs, 'writeFileSync').mockImplementation((file, bytes, options) => {
    if (typeof file === 'string' && path.dirname(file) === directory
      && Buffer.isBuffer(bytes) && bytes.includes(Buffer.from('"done":{"items"'))) {
      throw Object.assign(new Error('Team folder is full'), { code: 'ENOSPC' });
    }
    write(file, bytes, options);
  });
}
