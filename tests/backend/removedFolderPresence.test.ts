// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { folder, FA, idOf, pc, put, tmp, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

describe('#2263 presence never comes from a folder removed from the deal', () => {
  it('confirmation and the listing both say a copy kept only in a removed folder is not present', async () => {
    const root = tmp();
    const a = path.join(root, 'A');
    const b = path.join(root, 'B');
    put(a, 'Credit Agreement.pdf', FA);
    const fileB = put(b, 'Credit Agreement copy.pdf', FA);
    let now: string[] = [a, b];
    const office = pc(root, 'office', undefined, { folders: [a, b], foldersNow: () => now });
    val(await office.docs.index('d1', [folder(a), folder(b)]));
    await office.docs.settled('d1');
    const docId = idOf(FA);

    now = [b]; // A leaves the deal but its file is still readable
    fs.unlinkSync(fileB); // B, the only place left on the deal, is missing

    const confirmed = await office.docs.confirmPresent('d1', [docId]);
    const listed = val(await office.docs.list!('d1')).filter((d) => d.docId === docId);
    expect(confirmed.present).toEqual([]);
    expect(listed.map((d) => d.state?.present)).toEqual([false]);
  }, processTimeout);
});
