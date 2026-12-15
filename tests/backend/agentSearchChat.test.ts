// @vitest-environment node
/**
 * The chat's search of its own earlier messages (the `chat` target of the search tool): only offered when the chat has
 * earlier messages, ranked by the same keyword scoring as the records, a page at a time, the assistant's own earlier
 * replies handed back as data, and never part of a search of everything.
 */
import { describe, it, expect } from 'vitest';
import { expectOk } from '../expectOk';
import { control } from '../../src/control';
import type { Earlier } from '../../src/backend/service';
import { answerHistory } from '../../src/backend/fencedPrompts';
import { inlineTools, toolSpecs } from '../../src/backend/agentPrompts';
import { nodeAi, type AiOptions } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo } from '../adapters/memRepo';
import { withEvidenceDocs } from './evidenceDocsKit';
import type { Folder } from '../../src/backend/logRepository';
import type { DocRecord } from '../../src/backend/documents';


class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(n: string) { return this.files.get(n)?.length ?? -1; }
  read(n: string) { return this.files.get(n) ?? null; }
  append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); }
  write(n: string, t: string) { this.files.set(n, t); }
}
const MEMO: DocRecord = {
  docId: `doc_${'1'.padStart(24, '0')}`, hash: 'h', name: 'Memo.pdf', folder: 'D:/Rooms/VDR', rel: 'Memo.pdf',
  size: 1, pages: 2,
};
type Call = { system?: string; prompt: string; tools?: { name: string; parameters: unknown }[] };
let tick = 0;
const clock = () => new Date(Date.UTC(2026, 10, 26, 9, 0, 0, tick++)).toISOString();
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const answer = { text: [[{ sentence: 'ok', absent: true }]], sources: [] };

function setup(turn: (c: Call, n: number) => unknown, options: Partial<AiOptions> = {}) {
  const turns: Call[] = [];
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    if (call.system?.includes('Summarize the supplied conversation')) {
      return JSON.stringify({ summary: 'Earlier talk.' });
    }
    return JSON.stringify(isTurn(call) ? (turns.push(call), turn(call, turns.length)) : { text: '', sources: [] });
  });
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const docs = withEvidenceDocs({ attachedRoom: () => 'Attachments', records: () => [MEMO], wanted: async () => [] });
  const ai = nodeAi({
    service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8, searchPage: 25,
    retry: { sleep: async () => {} }, ...options,
  });
  return { ai, turns };
}

/** 2,000 messages, the person's and the assistant's in turn; every 100th pair is about the step-in rights */
const chat = () => Array.from({ length: 1_000 }, (_v, i) => [
  { role: 'me' as const, text: i % 100 === 7 ? `Do the lenders hold step-in rights (${i})?` : `Provide permit ${i}` },
  { role: 'ai' as const, text: i % 100 === 7 ? `Step-in rights sit in clause ${i}.` : `Permit ${i} is in the room.` },
]).flat();

const ask = (message: string, history: ReturnType<typeof chat>) =>
  ({ dealId: 'd1', message, history, model: 'standard' });
const seek = (what: string, page?: number) =>
  ({ tool: 'search', what, query: 'step-in rights', ...(page ? { page } : {}) });
const calls = (...tools: object[]) => (_c: Call, n: number) => tools[n - 1] ?? answer;
const result = (turns: Call[], n: number) => {
  const prompt = turns[n - 1].prompt;
  return prompt.slice(prompt.lastIndexOf('You searched'), prompt.lastIndexOf('This is turn'));
};

describe('searching the chat itself', () => {
  it('is always offered to the model, in both tool forms, so a conversation carried on knows of it', () => {
    const search = toolSpecs(8).find((t) => t.name === 'search');
    expect(JSON.stringify(search)).toContain('"chat"');
    expect(inlineTools(8)).toContain('"chat"');
  });

  it('says plainly that a chat with no earlier messages has none', async () => {
    const s = setup(calls(seek('chat')));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', [])));
    expect(result(s.turns, 2)).toContain('no earlier message answers to these words');
  });

  it('finds the matching earlier messages among 2,000, fenced, with the assistant\'s replies as data', async () => {
    const s = setup(calls(seek('chat')));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', chat())));
    const found = result(s.turns, 2);
    expect(found).toContain('Do the lenders hold step-in rights (7)?');
    expect(found).toContain('Step-in rights sit in clause 107.');
    expect(found).not.toContain('Provide permit 12');
    expect(found).toMatch(
      /BEGIN DOCUMENT TEXT[\s\S]*Assistant: Step-in rights sit in clause 7\.[\s\S]*END DOCUMENT TEXT/,
    );
  });

  it('pages the results like any other search', async () => {
    const s = setup(calls(seek('chat'), seek('chat', 2)));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', chat())));
    expect(result(s.turns, 2)).toContain('Page 1 of 1.');
    expect(result(s.turns, 3)).toMatch(/no page 2/);
  });

  it('pages many matches, 25 a page, and ranks the rare match first', async () => {
    const many = Array.from({ length: 30 }, (_v, i) => [
      { role: 'me' as const, text: `Is there a step-in right? ${i}` },
      { role: 'ai' as const, text: `Yes, number ${i}.` },
    ]).flat();
    const rare = { role: 'me' as const, text: 'Step-in rights step-in rights step-in rights are the only topic here' };
    const s = setup(calls(seek('chat'), seek('chat', 2)));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', [...many, rare])));
    const first = result(s.turns, 2);
    expect(first).toContain('Page 1 of 2.');
    expect(first.indexOf('are the only topic here')).toBeLessThan(first.indexOf('Is there a step-in right?'));
    expect(result(s.turns, 3)).toContain('Page 2 of 2.');
  });

  it('returns one huge matching message in parts, so each page can be sent and nothing is cut off', async () => {
    const huge = Array.from({ length: 7_000 }, (_v, i) => `Step-in rights note #${i}.`).join(' ');
    const history = [{ role: 'me' as const, text: huge }, { role: 'ai' as const, text: 'Noted.' }];
    const s = setup(calls(seek('chat'), ...[2, 3, 4].map((n) => seek('chat', n))));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', history)));
    const pages = [2, 3, 4, 5].map((n) => result(s.turns, n));
    expect(pages[0]).toMatch(/Page 1 of [2-9]\./);
    expect(pages[0]).toContain('(part 1 of ');
    expect(Math.max(...pages.map((page) => page.length))).toBeLessThan(100_000);
    expect(pages.join('')).toContain('Step-in rights note #0.');
    expect(pages.join('')).toContain('Step-in rights note #6999.');
  });

  it('keeps the page budget the summarized chat leaves, not what the whole chat used up', async () => {
    // a chat just under what the budget allows: it leaves a page next to nothing until it is summarized
    const limit = control.limits.compactAt * control.limits.charsPerToken;
    const pair = (i: number) => [
      { role: 'me' as const, text: `Provide permit ${i} and its annexes, with the dates they were issued on` },
      { role: 'ai' as const, text: `Permit ${i} is in the room, with its annexes and the dates it was issued on.` },
    ];
    const history: Earlier = [{ role: 'ai', text: 'Lenders have step-in rights.' }];
    for (let i = 0; Buffer.byteLength(answerHistory(history)) < limit - 1_000; i++) history.push(...pair(i));
    const s = setup(calls(seek('chat'), seek('chat', 2)));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', history)));
    expect(result(s.turns, 2)).toContain('Lenders have step-in rights.');
    expect(result(s.turns, 2)).not.toContain('(part');
  });

  it('is left out of a search of everything', async () => {
    const s = setup(calls(seek('all')));
    expectOk(await s.ai.answer(ask('What did we say about step-in?', chat())));
    expect(result(s.turns, 2)).not.toContain('Do the lenders hold step-in rights');
  });
});
