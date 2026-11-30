// @vitest-environment node
// When the chat agent is given no limits, it reads `limits.searchPage`, `limits.compactAt`, `limits.docsPerCall` and
// `limits.folderDocs` from the control file: how many rows of a search of the Q&A log make a page, how much of the room
// a page may take, how many documents go into one call, and how large a folder is read without asking.
import { expect, it, vi } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, Ask } from '../../src/backend/agentKit';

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

/** what the model is shown on turn 2 after its first turn, which `first` is: a search of the Q&A log by default */
async function firstPage(first: object = { tool: 'search', what: 'qa', query: 'lock-up' }, must: string[] = []) {
  const prompts: string[] = [];
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      prompts.push(ask.prompt);
      return prompts.length === 1 ? first : { text: 'Done.', sources: [] };
    },
    records: () => DOCS,
    folder: async () => ({ folders: ['Permits'], near: [], docs: DOCS.map((rec) => ({ dealId: 'd1', rec })) }),
    where: () => '',
    send: async () => ({ files: [], listing: '', got: [] }),
    words: () => new Set(['lock']),
    questions: async () => ROWS,
    dealName: async () => 'Deal',
    rules: 'Rules.',
    now: () => 0,
  } as unknown as AgentKit;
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
  const cut = rowsIn(await firstPage());
  setting.compactAt = 125_000;
  expect(cut).toBeGreaterThan(0);
  expect(cut).toBeLessThan(25);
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
