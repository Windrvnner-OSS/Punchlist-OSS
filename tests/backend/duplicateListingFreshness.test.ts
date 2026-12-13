// @vitest-environment node
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { indexAll, pc, put, room, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it('a duplicate check reads the folder as it is now, not as the New deal form last counted it', async () => {
  const { root, vdr } = room();
  const office = pc(root, 'office');
  await indexAll(office, vdr);
  const copy = path.join(root, 'copy');
  fs.cpSync(vdr, copy, { recursive: true });
  val(await office.docs.scanFolder(copy));
  const before = val(await office.docs.sameRoom!([copy], ['d1']));
  expect(before).toHaveLength(1);
  for (let index = 0; index < 40; index++) put(copy, `04 Added/Extra ${index}.pdf`, `extra ${index}`);
  const after = val(await office.docs.sameRoom!([copy], ['d1']));
  expect(after[0].files).toBe(before[0].files + 40);
  expect(after[0].matched).toBe(before[0].matched);
}, processTimeout);

it('counts a folder afresh on every scan', async () => {
  const { root, vdr } = room();
  const office = pc(root, 'office');
  const first = val(await office.docs.scanFolder(vdr));
  put(vdr, 'Late/Added.pdf', 'late');
  expect(val(await office.docs.scanFolder(vdr)).files).toBe(first.files + 1);
}, processTimeout);
