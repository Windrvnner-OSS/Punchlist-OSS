// The refusal "changed elsewhere" is told by its cause on the failure, never by its words.
import { describe, it, expect } from 'vitest';
import { changedElsewhere } from '../../src/app/changedElsewhere';

describe('a field changed elsewhere', () => {
  it.each(['conflict', 'rejected'] as const)('keeps the cause and wording when refused as %s', (kind) => {
    expect(changedElsewhere(kind)).toMatchObject({ kind, message: 'Changed elsewhere', reason: 'changedElsewhere' });
  });
});
