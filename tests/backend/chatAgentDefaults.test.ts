// @vitest-environment node
// When the chat agent is given no limits, it reads `limits.searchPage` and `limits.compactAt` from the control file:
// how many rows of a search of the Q&A log make a page, and how much of the room a page may take.
import { expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask } from '../../src/backend/agentKit';

const setting = vi.hoisted(() => ({ searchPage: 25, compactAt: 125_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get searchPage() { return setting.searchPage; },
    get compactAt() { return setting.compactAt; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});

const ROWS = Array.from({ length: 60 }, (_, k) => ({
  id: `q_${String(k).padStart(24, '0')}`, dealId: 'd1', n: k, text: `Please confirm the lock-up ratio, item ${k}.`,
  response: `Response ${k}.`, status: 'answered',
}));

/** what the first search of the Q&A log hands back to the model on turn 2 */
async function firstPage(): Promise<string> {
  const prompts: string[] = [];
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      prompts.push(ask.prompt);
      return prompts.length === 1 ? { tool: 'search', what: 'qa', query: 'lock-up' } : { text: 'Done.', sources: [] };
    },
    records: () => [],
    where: () => '',
    send: async () => ({ files: [], listing: '', got: [] }),
    words: () => new Set(['lock']),
    questions: async () => ROWS,
    dealName: async () => 'Deal',
    rules: 'Rules.',
    now: () => 0,
  } as unknown as AgentKit;
  await chatAgent(kit).answer({
    deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '', must: {},
  });
  return prompts[1];
}
const rowsIn = (text: string) => (text.match(/^Question: Please confirm/gm) ?? []).length;

it.each([3, 10])('lists %i rows of a search to a page, as limits.searchPage says', async (page) => {
  setting.searchPage = page;
  expect(rowsIn(await firstPage())).toBe(page);
  setting.searchPage = 25;
});

it('keeps a page within half of what limits.compactAt lets a conversation hold', async () => {
  expect(rowsIn(await firstPage())).toBe(25);
  setting.compactAt = 300;
  const cut = rowsIn(await firstPage());
  setting.compactAt = 125_000;
  expect(cut).toBeGreaterThan(0);
  expect(cut).toBeLessThan(25);
});
