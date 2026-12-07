// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { startupFailure } from '../../src/host/startupFailure';

describe('host startup failure', () => {
  it('keeps the error code and the whole chain of causes', () => {
    const inner = Object.assign(new Error('port in use'), { code: 'EADDRINUSE' });
    const outer = Object.assign(new Error('could not listen', { cause: inner }), { code: 'ELISTEN' });
    expect(startupFailure(outer)).toEqual({ code: 'ELISTEN', message: 'could not listen: port in use' });
  });

  it('names a thrown value that is not an error', () => {
    expect(startupFailure('plain text')).toEqual({ code: undefined, message: 'plain text' });
  });
});
