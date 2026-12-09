import { describe, expect, it } from 'vitest';
import { nodeSession } from '../../src/backend/session';
import { UnreadCheckRecords } from '../../src/backend/aiRepositoryReads';
import type { ModelService } from '../../src/backend/service';
import { Mem } from '../adapters/memRepo';

describe('the model-work errors keep the real cause', () => {
  it('a models() failure that is not a sign-out says why the service was not reached', async () => {
    const service = {
      models: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9'); },
      whoami: async () => ({ name: 'x' }),
    } as unknown as ModelService;
    const loaded = await nodeSession({ service, local: new Mem(), signedOut: () => false }).load();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error.message).toContain('ECONNREFUSED');
  });

  it('an unread check record keeps the error it came from', () => {
    const cause = new Error('disk');
    const error = new UnreadCheckRecords({ kind: 'failed', message: 'x' }, { cause });
    expect(error.cause).toBe(cause);
  });
});
