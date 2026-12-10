// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { processTimeout } from '../deadlines';
import { tmp, put, pc, folder, val, putQuarterlyReports, setSkew, freezeFolderClock } from './folderLookKit';

describe('looking at an indexed deal’s folders again', () => {
  it('a replacement supersedes older sightings and an unchanged copy restores its sighting (#33)', async () => {
    const root = tmp();
    const room = path.join(root, 'vdr');
    const copy = path.join(root, 'copy');
    const dayMs = 86_400_000;
    const clockDifference = 20 * 60_000;
    const rel = 'Finance/Facility 1/Liquidity Forecast - Q1 2022.csv';
    putQuarterlyReports(room);
    fs.cpSync(room, copy, { recursive: true });
    const office = pc(root, { id: 'office' });
    const laptop = pc(root, { id: 'laptop' });
    const versions = (computer: ReturnType<typeof pc>) =>
      computer.docs.records('d1').filter((record) => record.rel === rel).map((record) => record.docId);
    const officeLines = () => (office.shared.read('docs-office-d1.jsonl') ?? '').trimEnd().split('\n').length;
    // Use exact 24-hour intervals to exercise the folder-read heartbeat boundary.
    freezeFolderClock(true);
    try {
      val(await office.docs.index('d1', [folder(room)]));
      await office.docs.settled('d1');
      expect(office.docs.records('d1')).toHaveLength(2000);
      const [original] = versions(office);
      setSkew(clockDifference);
      val(await laptop.docs.mapFolder('d1', room, copy, true));
      val(await laptop.docs.index('d1', [folder(room)]));
      await laptop.docs.settled('d1');
      const indexed = officeLines();
      for (let day = 1; day <= 31; day++) {
        setSkew(day * dayMs);
        expect(await office.docs.freshen!('d1')).toEqual({ ok: true, value: 'same' });
      }
      expect(val(await office.docs.freshen!('d1'))).toBe('same');
      const afterLooks = officeLines();

      setSkew(31 * dayMs + clockDifference);
      put(copy, rel, 'Report,Period,Amount\nRevised liquidity forecast,Q1 2022,125000\n');
      expect(val(await laptop.docs.freshen!('d1'))).toBe('running');
      await laptop.docs.settled('d1');
      expect(versions(office)).not.toContain(original);
      expect(versions(laptop)).toEqual(versions(office));
      expect(versions(office)).toHaveLength(1);
      expect(afterLooks).toBe(indexed + 31);
      setSkew(31 * dayMs);
      expect(val(await office.docs.freshen!('d1'))).toBe('running');
      await office.docs.settled('d1');
      expect(versions(office)).toContain(original);
      expect(versions(office)).toHaveLength(2);
      const resighted = officeLines();
      expect(val(await office.docs.freshen!('d1'))).toBe('same');
      expect(officeLines()).toBe(resighted);

      // The laptop replaces a different revision and therefore does not retract the original again.
      setSkew(62 * dayMs + clockDifference);
      put(copy, rel, 'Report,Period,Amount\nFinal liquidity forecast with reserve,Q1 2022,140000\n');
      expect(val(await laptop.docs.freshen!('d1'))).toBe('running');
      await laptop.docs.settled('d1');
      expect(versions(laptop)).toHaveLength(2);
      expect(versions(laptop)).toContain(original);

      // Restarting the office PC leaves both standing sightings alone.
      setSkew(62 * dayMs);
      const reopened = pc(root, { id: 'office' });
      expect(val(await reopened.docs.freshen!('d1'))).toBe('same');
      expect(versions(reopened)).toEqual(versions(laptop));
    } finally {
      setSkew(0);
      freezeFolderClock(false);
    }
  }, processTimeout);

});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
