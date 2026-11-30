// The refusal "changed elsewhere" is told by its cause on the failure, never by its words.
import { describe, it, expect } from 'vitest';
import type { Failure } from '../../src/domain/result';
import { changedElsewhere, CHANGED_ELSEWHERE, isChangedElsewhere } from '../../src/app/changedElsewhere';

describe('a field changed elsewhere', () => {
  it('is the failure that says so, of either kind it is refused with', () => {
    expect(isChangedElsewhere(changedElsewhere('conflict'))).toBe(true);
    expect(isChangedElsewhere(changedElsewhere('rejected'))).toBe(true);
    expect(changedElsewhere('conflict')).toMatchObject({ kind: 'conflict', message: CHANGED_ELSEWHERE });
  });

  it('is not any other failure, whatever its words say', () => {
    const conflict: Failure = { kind: 'conflict', message: CHANGED_ELSEWHERE };
    const rejected: Failure = { kind: 'rejected', message: 'Changed elsewhere' };
    expect(isChangedElsewhere(conflict)).toBe(false);
    expect(isChangedElsewhere(rejected)).toBe(false);
    expect(isChangedElsewhere(undefined)).toBe(false);
  });
});
