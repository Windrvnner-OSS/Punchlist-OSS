// @vitest-environment node
// The model's title for each issues-list point: every point needs one, a missing one is asked for again, and a point
// that never gets one fails the import with its own cause.
import { describe, it, expect } from 'vitest';
import { setup, val, Mem, type Call } from './reviewKit';
import { control } from '../../src/control';
import { failureLog } from '../../src/backend/failureLog';
import { ask, isSort, LIST, pointsAsked, read, rec, sorter, stand } from './issuesListKit';

describe('the title the model writes for each issues-list point', () => {
  it('re-asks only points with a missing, blank or non-string title, even when they name a match', async () => {
    const bad: [number, unknown][] = [[1, undefined], [2, undefined], [3, '  \t'], [4, 42], [61, undefined]];
    const invalid = new Map(bad);
    const sort = (call: Call) => {
      const { points } = sorter()(call);
      if (points.length !== LIST.length) return { points };
      return { points: points.map((row) => (invalid.has(row.p) ? { ...row, title: invalid.get(row.p) } : row)) };
    };
    const { r, s } = await read(stand(LIST, { sort }));
    expect(s.calls.filter(isSort).slice(1).map(pointsAsked)).toEqual([[1, 2, 3], [4, 61]]);
    const { points } = val(r);
    expect(points[0]).toMatchObject({ title: 'Point 1 title', same: { finding: 'f0' } });
    expect(points[60]).toMatchObject({ title: 'Point 61 title', same: { point: 25 } });
    expect(points.slice(1, 4).map(({ title }) => title)).toEqual(['Point 2 title', 'Point 3 title', 'Point 4 title']);
  });
  it('fails the whole list when a point never gets a title', async () => {
    const sort = (call: Call) => ({
      points: sorter()(call).points.map((row) => row.p === 9 ? { ...row, title: undefined } : row),
    });
    const { r, s } = await read(stand(LIST, { sort }));
    // the cause names the point with no title, apart from points left out, led by the provider and model as every
    // tagged failure is; the reply row itself goes to the failure log, never into the cause
    expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining('No title came back for point 9') } });
    const cause = (r as { error: { cause: string } }).error.cause;
    expect(cause).not.toContain('left out');
    expect(cause).toContain(`${control.models.service} (fast)`);
    expect(s.calls.filter(isSort).slice(1).map(pointsAsked)).toEqual([[9], [9], [9]]);
  });
  it('keeps the last reply row of a point with no title in the failure log', async () => {
    const log = failureLog(new Mem());
    const sort = (call: Call) => ({
      points: sorter()(call).points.map((row) => row.p === 9 ? { ...row, title: undefined } : row),
    });
    const s = setup(stand(LIST, { sort }), { d1: rec }, { shared: new Mem(), installId: 'pc', failures: log });
    await ask(s);
    const line = log.read().find(({ what }) => what === 'issues list title');
    expect(line).toMatchObject({ id: 'd1', cause: expect.stringContaining('No title came back for point 9') });
    expect(line?.reply).toContain('"p":9');
  });
  it('says points left out of the replies apart from points with no title', async () => {
    const { r } = await read(stand(LIST, { sort: sorter({ skip: 9 }) }));
    expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining('left out of the replies') } });
    expect((r as { error: { cause: string } }).error.cause).not.toContain('No title came back');
  });
});
