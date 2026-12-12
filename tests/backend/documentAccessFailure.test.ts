// @vitest-environment node
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { withEvidenceDocs } from './evidenceDocsKit';
import type { AiDocs } from '../../src/backend/ai';
import { awayReason } from '../../src/backend/checkAway';
import { closedFolderReader, folderPlacement } from '../../src/backend/folderPlacement';
import { errorText } from '../../src/domain/result';
import { walk } from '../../src/backend/roomListing';
import { deal, doc, finding, Mem, setup, val } from './reviewKit';
import { FA, IM, LOCKUP_FLAG, MODEL, TS, TWELVE, twelve, setup as setupAi } from './aiKit';
import { recs, script, setupReports } from './reportsFixtures';

const diagnostic = 'The share returned an invalid directory handle';
const broken = () => new Error(diagnostic);
const noItems = () => ({ broad: [], product: [], sector: [] });
const checklist = () => ({ ...noItems(), broad: [{ id: 'c1', text: 'Agreement is signed' }] });

function ports(records: ReturnType<typeof doc>[], shut: NonNullable<AiDocs['shut']>): AiDocs {
  return withEvidenceDocs({
    attachedRoom: () => 'Attachments',
    records: () => records,
    wanted: async (_dealId, ids) => records.filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    shut,
  });
}

describe('document access reads', () => {
  it('fails the check with the actual error when closed folders cannot be determined', async () => {
    const records = [doc(1, 'Agreement.pdf', { summary: 'Agreement', words: ['agreement'] })];
    const fixture = setup(() => ({ items: [] }), { d1: records }, {
      docs: ports(records, () => { throw broken(); }),
      shared: new Mem(),
      checklist,
      now: Date.now,
      timing: { giveUp: 25, retryFirst: 5, retryMax: 5, watch: 5 },
    });
    try {
      await deal(fixture.repo);
      const result = await fixture.ai.checkAll({ dealId: 'd1', deep: true });
      expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining(diagnostic) } });
      expect(val(await fixture.ai.checked('d1')).at).toBeNull();
    } finally {
      await fixture.ai.close();
    }
  });

  it('retries the availability read when explaining why a missing source holds a check', () => {
    const away = vi.fn(() => ['agreement']);
    away.mockImplementationOnce(() => { throw broken(); });
    const docs = { records: () => [doc(1, 'Agreement.pdf', { docId: 'agreement' })], away };
    expect(awayReason(docs, 'd1', ['agreement'])).toContain('Agreement.pdf');
    expect(away).toHaveBeenCalledTimes(2);
  });

  it('does not finish a check when the unread-folder inventory fails', async () => {
    const unread = vi.fn(() => { throw broken(); });
    const records = [doc(1, 'Agreement.pdf', { summary: 'Agreement' })];
    const fixture = setup(() => ({}), { d1: records }, {
      docs: { ...ports(records, () => new Map()), unread },
      shared: new Mem(),
      checklist,
      now: Date.now,
      timing: { giveUp: 25, retryFirst: 5, retryMax: 5, watch: 5 },
    });
    try {
      await deal(fixture.repo);
      const result = await fixture.ai.checkAll({ dealId: 'd1', deep: true });
      expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining(diagnostic) } });
      expect(unread.mock.calls.length).toBeGreaterThan(1);
    } finally {
      await fixture.ai.close();
    }
  });

  it('retries the report sweep access read before examining candidates', async () => {
    const records = recs().filter(({ name }) => name === 'Legal Due Diligence Report.pdf');
    const shut = vi.fn<NonNullable<AiDocs['shut']>>(() => new Map([[records[0].docId, 'Legal']]));
    shut.mockImplementationOnce(() => { throw broken(); });
    const fixture = setupReports(script, { d1: records }, {
      docs: ports(records, shut),
      shared: new Mem(),
      checklist: noItems,
      reports: script,
    });
    try {
      await deal(fixture.repo);
      val(await fixture.ai.firstPass('d1'));
      await fixture.ai.settled();
      expect(fixture.reportCalls).toHaveLength(0);
      expect(shut).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.ai.close();
    }
  });

  it('does not analyze an arrival when its description candidate access read fails', async () => {
    const records = [FA, TS, IM, MODEL];
    const arrival = doc(30, 'Amendment.pdf', { summary: undefined });
    const fixture = setupAi(twelve(), { d1: records }, {
      flags: LOCKUP_FLAG,
      checklist: () => TWELVE,
      docs: { ...ports(records, (_dealId, ids) => {
        if (ids.includes(arrival.docId)) throw broken();
        return new Map();
      }), describe: vi.fn() },
      affects: () => ({ affected: [] }),
    });
    try {
      await deal(fixture.repo);
      val(await fixture.ai.firstPass('d1'));
      await finding(fixture.repo, 'f_access', 'Agreement is missing a signature');
      records.push(arrival);
      const result = await fixture.ai.firstPass('d1');
      expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining(diagnostic) } });
      expect(fixture.affectCalls).toHaveLength(0);
    } finally {
      await fixture.ai.close();
    }
  });

  it('surfaces failed room walks when the caller needs a complete listing', async () => {
    const listing = vi.spyOn(fs.promises, 'readdir').mockRejectedValue(broken());
    try {
      const result = await walk('/room').catch(errorText);
      expect(result).toEqual(expect.stringContaining(diagnostic));
      expect(listing.mock.calls.length).toBeGreaterThan(1);
    } finally {
      listing.mockRestore();
    }
  });

  it('does not fall back to an unmapped path when the saved placement cannot be read', () => {
    const read = vi.fn((file: string) => {
      if (file === 'folders.json') throw broken();
      return null;
    });
    const placement = folderPlacement({
      local: { read, write: vi.fn(), list: () => [] },
      folders: async () => [],
      here: () => false,
      same: () => false,
    });
    let failure: unknown;
    try {
      placement.localOf('d1', '/original');
    } catch (error) {
      failure = error;
    }
    expect(errorText(failure)).toContain(diagnostic);
    expect(read.mock.calls.filter(([file]) => file === 'folders.json').length).toBeGreaterThan(1);
  });

  it('does not treat a failed directory listing as an open parent', () => {
    const listing = vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw broken(); });
    try {
      let failure: unknown;
      try {
        closedFolderReader()('/room', 'Legal/Agreement.pdf');
      } catch (error) {
        failure = error;
      }
      expect(errorText(failure)).toContain(diagnostic);
    } finally {
      listing.mockRestore();
    }
  });
});
