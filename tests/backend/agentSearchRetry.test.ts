// @vitest-environment node
/** A search or listing that throws is not "made already": the retry runs it again (a call's own error is recovered). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCalls } from '../../src/backend/agentCalls';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { AgentRun } from '../../src/backend/agentRun';
import { search } from '../../src/backend/agentSearch';
import { findTool, openFolderTool } from '../../src/backend/agentCheckTools';
import type { AgentKit, Run } from '../../src/backend/agentKit';
import type { TreeKit } from '../../src/backend/agentTreeKit';

function runWith(kit: Partial<AgentKit>): AgentRun {
  const progress: Run = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  const full = { records: () => [], where: (rec: { name: string }) => rec.name, words: () => [], ...kit };
  return new AgentRun(full as unknown as AgentKit, { deals: ['deal'] } as never, progress, {
    width: 8, searchPage: 25, chars: 375_000, limit: 750_000,
  });
}

const failure = Object.assign(new Error('said 500: internal'), { provider: 'claude' });
/** a function that throws `failure` on its first call and returns `value` after */
const failsOnce = <T>(value: T) => vi.fn().mockImplementationOnce(() => { throw failure; }).mockReturnValue(value);
const treeWith = (parts: Partial<TreeKit>) => ({
  dealId: 'deal', docs: [], docsById: new Map(), records: [], clueRecords: new Map(), closed: () => [], ...parts,
}) as unknown as TreeKit;

describe('a call that throws can be made again', () => {
  beforeEach(() => installErrorNotes(() => undefined));
  afterEach(() => installErrorNotes(undefined));

  it('runs the documents search again after the call failed', async () => {
    const ranking = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({
      ok: true, value: { rows: [], meaning: undefined, filtered: [] },
    });
    const run = runWith({ ranking } as never);
    const [first, again] = await runCalls(run, [{ tool: 'search' }, { tool: 'search' }], () => search(
      run, 'documents', 'lock-up',
    ), new Set(['search']));
    expect(first.text).toContain('said 500: internal');
    expect(again.text).not.toContain('already');
    expect(ranking).toHaveBeenCalledTimes(2);
  });

  it('runs the check agent find again', async () => {
    const find = failsOnce([]);
    const run = runWith({});
    const tree = treeWith({ find });
    expect(() => findTool(run, tree, 'lock-up', 1)).toThrow(failure);
    expect(findTool(run, tree, 'lock-up', 1)).not.toContain('already');
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('lists the check agent folder again', () => {
    const describeFamilies = failsOnce(undefined);
    const run = runWith({});
    const tree = treeWith({ describeFamilies });
    expect(() => openFolderTool(run, tree, '', 1)).toThrow(failure);
    expect(openFolderTool(run, tree, '', 1)).not.toContain('already');
    expect(describeFamilies).toHaveBeenCalledTimes(2);
  });
});
