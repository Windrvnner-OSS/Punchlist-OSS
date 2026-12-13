// @vitest-environment node
// #2275: the chat loop and the check loop take their turns, width, search page and compaction limits from one place.
import { describe, expect, it } from 'vitest';
import { control } from '../../src/control';
import { agentLimits } from '../../src/backend/agentKit';

describe('agentLimits', () => {
  it('reads each limit from the control file when the caller gives none', () => {
    const limits = agentLimits({});
    expect([limits.turns, limits.width, limits.searchPage]).toEqual(
      [control.limits.chatTurns, control.limits.docsPerCall, control.limits.searchPage],
    );
    expect(limits.compactAt('standard')).toBe(control.limits.compactAt);
  });

  it('lets the caller override each limit, a number or a function for compaction', () => {
    const given = agentLimits({ turns: 4, width: 3, searchPage: 7, compactAt: 99 });
    expect([given.turns, given.width, given.searchPage, given.compactAt('x')]).toEqual([4, 3, 7, 99]);
    expect(agentLimits({ compactAt: (model) => model.length }).compactAt('four')).toBe(4);
  });

  it('never goes below one', () => {
    const limits = agentLimits({ turns: 0, width: -5, searchPage: 0 });
    expect([limits.turns, limits.width, limits.searchPage]).toEqual([1, 1, 1]);
  });
});
