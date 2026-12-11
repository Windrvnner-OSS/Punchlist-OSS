// @vitest-environment node
// Conversation frames keep the full UTF-8 message.
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { conversationLog } from '../../src/backend/conversationLog';
import type { KeptMessage } from '../../src/ports';
import { Tearing } from './reviewKit';

let t = 0;
const clock = () => new Date(Date.UTC(2026, 10, 13, 9, 0, 0, t++)).toISOString();
const msg = (id: string, role: 'me' | 'ai', text: string, at: string): KeptMessage =>
  ({ id, role, text, state: 'done', at });

describe('conversation frame bytes', () => {
  it('preserves a multilingual message exactly across a sealed save', async () => {
    const local = new Tearing();
    const shared = new Tearing();
    const log = conversationLog({ shared, local, binding: 'fixture', user: () => 'reader', clock });
    const first = msg('m1', 'me', 'first', clock());
    const second = msg('m2', 'ai', '界😀'.repeat(110), clock());
    expectOk(await log.save('all:c1', [first]));
    expectOk(await log.save('all:c1', [first, second]));
    expect(shared.list()).toHaveLength(2);
    expect(await log.load()).toMatchObject({ ok: true, value: { 'all:c1': [first, second] } });
  });
});
