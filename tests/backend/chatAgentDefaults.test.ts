// @vitest-environment node
// When the chat agent is given no limits, it reads `limits.searchPage`, `limits.compactAt`, `limits.docsPerCall` and
// `limits.folderDocs` from the control file: how many rows of a search of the Q&A log make a page, how much of the room
// a page may take, how many documents go into one call, and how large a folder is read without asking.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask, TalkAsk } from '../../src/backend/agentKit';

const setting = vi.hoisted(() => ({ searchPage: 25, compactAt: 125_000, docsPerCall: 8, folderDocs: 200 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get searchPage() { return setting.searchPage; },
    get compactAt() { return setting.compactAt; },
    get docsPerCall() { return setting.docsPerCall; },
    get folderDocs() { return setting.folderDocs; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});

const ROWS = Array.from({ length: 60 }, (_, k) => ({
  id: `q_${String(k).padStart(24, '0')}`, dealId: 'd1', n: k, text: `Please confirm the lock-up ratio, item ${k}.`,
  response: `Response ${k}.`, status: 'answered',
}));

const DOCS = Array.from({ length: 12 }, (_, k) => ({
  docId: `doc_${String(k).padStart(24, '0')}`, hash: 'h', name: `Permit ${k}.pdf`, folder: 'D:/Room',
  rel: `Permits/Permit ${k}.pdf`, size: 1, pages: 2,
}));

function testKit(overrides: object): AgentKit {
  return {
    models: async () => ({ fast: 'fast' }),
    askJson: async () => ({ text: [[{ sentence: 'Done.', absent: true }]], sources: [] }),
    fit: async (text: string) => ({ text, sources: [] }),
    records: () => DOCS,
    explicitEvidence: async (_: string, ids: string[]) => ({
      available: DOCS.filter(({ docId }) => ids.includes(docId)), missing: [],
    }),
    folder: async () => ({ folders: ['Permits'], near: [], docs: DOCS.map((rec) => ({ dealId: 'd1', rec })) }),
    where: () => '',
    send: async () => ({ files: [], listing: '', got: [] }),
    words: () => new Set(['lock']),
    questions: async () => ROWS,
    dealName: async () => 'Deal',
    rules: 'Rules.',
    now: () => 0,
    ...overrides,
  } as unknown as AgentKit;
}

/** what the model is shown on turn 2 after its first turn, which `first` is: a search of the Q&A log by default */
async function firstPage(first: object = { tool: 'search', what: 'qa', query: 'lock-up' }, must: string[] = []) {
  const prompts: string[] = [];
  const kit = testKit({
    askJson: async (ask: Ask) => {
      prompts.push(ask.prompt);
      return prompts.length === 1 ? first : { text: [[{ sentence: 'Done.', absent: true }]], sources: [] };
    },
  });
  await chatAgent(kit).answer({
    deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '',
    must: { d1: must },
  });
  return prompts[1] ?? prompts[0];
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
  try {
    const cut = rowsIn(await firstPage());
    expect(cut).toBeGreaterThan(0);
    expect(cut).toBeLessThan(25);
  } finally {
    setting.compactAt = 125_000;
  }
});

it.each([2, 5])('attaches %i documents to a first turn, as limits.docsPerCall says', async (width) => {
  setting.docsPerCall = width;
  const shown = await firstPage({}, DOCS.map((d) => d.docId));
  setting.docsPerCall = 8;
  expect(shown).toContain(`${width} at most at a time`);
});

it.each([5, 10])('asks first about a folder of more than %i documents, as limits.folderDocs says', async (most) => {
  setting.folderDocs = most;
  const shown = await firstPage({ tool: 'folder', folder: 'permits', lookFor: 'expiry dates' });
  setting.folderDocs = 200;
  expect(shown).toContain(`more than the ${most} that are read without asking`);
});

it('restarts a kept conversation without summarizing when its fresh Q&A request fits', async () => {
  const requests: TalkAsk[] = [];
  const summaries: string[] = [];
  const kit = {
    talk: async (request: TalkAsk) => {
      requests.push(request);
      const searching = requests.length === 2;
      return {
        conversation: request.conversation ?? `thread-${requests.length}`,
        tokens: searching ? 38_000 : 1_000,
        reply: searching ? { tool: 'search', what: 'qa', query: 'lock-up' }
          : { text: [[{ sentence: 'Done.', absent: true }]], sources: [] },
      };
    },
    askJson: async ({ kind }: Ask) => { summaries.push(kind); return { summary: 'Research summary.' }; },
    questions: async () => Array.from({ length: 600 }, (_, index) => ({
      ...ROWS[index % ROWS.length], id: `q_${String(index).padStart(26, '0')}`, n: index,
      response: 'The response confirms the lock-up ratio. '.repeat(12),
    })),
  };
  const agent = chatAgent(testKit(kit), { compactAt: 40_000 });
  const input = { deals: ['d1'], withDeal: false, model: 'standard', about: '', history: '', must: {} };
  const first = await agent.answer({ ...input, message: 'What is open?' });
  expectOk(first);
  if (!first.ok) return;
  const answer = await agent.answer({ ...input, message: 'Check the Q&A.', thread: first.value.thread });
  expect(answer).toMatchObject({ ok: true, value: { text: 'Done. [^absent]' } });
  expect(requests[1].conversation).toBe(first.value.thread?.id);
  expect(requests[2]).not.toHaveProperty('conversation');
  expect(requests[2].prompt).toContain('The response confirms the lock-up ratio.');
  expect(summaries).toEqual([]);
});

it('reports the actual model limit when the fixed request cannot fit', async () => {
  const kit = testKit({ inputLimit: () => 1_000 });
  const answer = await chatAgent(kit, { compactAt: 500 }).answer({
    deals: ['d1'], withDeal: false, model: 'standard', about: '', history: 'a'.repeat(8_000),
    message: 'What is open?', must: {},
  });
  expect(answer).toMatchObject({ ok: false, error: { cause: expect.stringContaining('1,000 tokens') } });
});
