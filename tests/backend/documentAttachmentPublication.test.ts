// @vitest-environment node
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Folder } from '../../src/backend/logRepository';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { ATTACHED } from '../../src/backend/roomPath';
import { StandInService } from '../../src/backend/service';
import { idOf, keepLines, olderLine, pc, pdf, put, tmp, val } from './docsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it('Attachment refuses different unregistered occupant', async () => {
  const root = tmp();
  const sharedPath = path.join(root, 'shared');
  const attachmentFolder = path.join(sharedPath, 'attachments');
  const saved = Array.from({ length: 500 }, (_, index) => pdf(`Saved ${index}`));
  const rel = (bytes: Uint8Array) => `d1/office/${idOf(bytes)}.pdf`;
  for (const bytes of saved) put(attachmentFolder, rel(bytes), bytes);
  keepLines(root, saved.map((bytes) => olderLine(ATTACHED, bytes, rel(bytes), [], 1)));
  const real = nodeFolder(sharedPath);
  let refuseJournal = false;
  const shared: Folder = {
    ...real,
    append(name, bytes) {
      if (refuseJournal) throw Object.assign(new Error('Journal write refused'), { code: 'ENOSPC' });
      real.append(name, bytes);
    },
  };
  const office = pc(root, 'office', new StandInService(), { shared });
  const bytes = pdf('Submitted');
  const occupied = pdf('Existing');
  const destination = path.join(attachmentFolder, rel(bytes));
  const submitted = path.join(root, 'Submitted.pdf');
  fs.writeFileSync(submitted, bytes);
  put(attachmentFolder, rel(bytes), occupied);
  const attach = () => office.docs.attach('d1', { name: 'Submitted.pdf', bytes: fs.readFileSync(submitted) });

  const collision = await attach();
  expect.soft(collision).toMatchObject({
    ok: false, error: { kind: 'conflict', message: expect.stringContaining(destination) },
  });
  expect.soft(fs.readFileSync(destination)).toEqual(Buffer.from(occupied));
  expect.soft(fs.readFileSync(submitted)).toEqual(Buffer.from(bytes));
  expect.soft(office.docs.records('d1')).toHaveLength(500);

  const retryBytes = pdf('Retry after journal refusal');
  const retryPath = path.join(attachmentFolder, rel(retryBytes));
  const retry = () => office.docs.attach('d1', { name: 'Retry.pdf', bytes: retryBytes });
  refuseJournal = true;
  expect(await retry()).toMatchObject({
    ok: false, error: { kind: 'storageFull', message: expect.stringContaining('Journal write refused') },
  });
  expect.soft(fs.existsSync(retryPath) && fs.readFileSync(retryPath)).toEqual(Buffer.from(retryBytes));
  expect(office.docs.records('d1')).toHaveLength(500);
  refuseJournal = false;
  const id = idOf(retryBytes);
  expect(val(await retry()).docId).toBe(id);
  expect(office.docs.records('d1').filter(({ docId }) => docId === id)).toEqual([
    expect.objectContaining({ docId: id, name: 'Retry.pdf', rel: rel(retryBytes) }),
  ]);
  expect(office.docs.records('d1')).toHaveLength(501);
  expect(fs.readFileSync(retryPath)).toEqual(Buffer.from(retryBytes));
}, processTimeout);
