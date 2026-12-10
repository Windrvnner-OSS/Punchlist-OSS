// @vitest-environment node
// The conversation log's segment size counts UTF-8 bytes, not characters.
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import type { KeptMessage } from '../../src/ports';
import { Tearing } from './reviewKit';

let t = 0;
const clock = () => new Date(Date.UTC(2026, 10, 13, 9, 0, 0, t++)).toISOString();
const msg = (id: string, role: 'me' | 'ai', text: string, at: string): KeptMessage =>
  ({ id, role, text, state: 'done', at });

describe('conversation log segment size', () => {
  it('rotates before a multilingual message would exceed the UTF-8 segment size', async () => {
    const local = new Tearing();
    const shared = new Tearing();
    const log = conversationLog({ shared, local, installId: 'pc', user: () => 'reader', clock, segmentBytes: 1_000 });
    const first = msg('m1', 'me', 'first', clock());
    const second = msg('m2', 'ai', '界😀'.repeat(110), clock());
    expectOk(await log.save('all:c1', [first]));
    expectOk(await log.save('all:c1', [first, second]));
    expect(shared.list()).toEqual(['talk-pc-0.jsonl', 'talk-pc-1.jsonl']);
    for (const file of shared.list()) expect(shared.size(file)).toBeLessThanOrEqual(1_000);
  });
});
