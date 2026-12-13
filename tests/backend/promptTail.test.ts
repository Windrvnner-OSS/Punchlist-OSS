// @vitest-environment node
// #2275: the chat prompt and the check prompt end the same way, from one `promptTail`; neither prompt changed.
import { describe, expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import { promptTail } from '../../src/backend/agentPrompts';
import type { AgentKit, Ask, Sent } from '../../src/backend/agentKit';
import { ITEM, agent, answerOf, find, folder, kitWith, question } from './agentCheckToolsKit';

const unfenced = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<fence>');

/** a stand-in for the part of an answer's run that the prompt tail reads */
const runWith = (opened: string[], whole: boolean, notes = '') => ({
  question: { deals: ['d1'] },
  kit: { rejectedJournalLines: () => 2 },
  notes,
  shown: () => opened.map((id) => ({ rec: { docId: id } }) as unknown as Sent),
  readHeading: () => (whole ? 'Given to you whole with this message:\n' : ''),
});

describe('promptTail', () => {
  it('ends a prompt with the journal notice, the documents opened, the listing, the research and the turn', () => {
    const tail = promptTail(runWith(['doc_1'], true) as never, {
      docLine: (sent) => `- ${sent.rec.docId}`, listing: 'Listing.', showListing: true,
      research: '1. Searched.\n', turnLine: 'This is turn 2 of at most 6.',
    });
    expect(tail).toBe(
      '2 document journal lines could not be read.\n\n'
      + 'Documents opened so far (cite them by id):\n- doc_1\n\n'
      + 'Given to you whole with this message:\nListing.\n\n'
      + 'What you have done so far:\n1. Searched.\n'
      + '\n\nThis is turn 2 of at most 6.',
    );
  });

  it('puts the run\'s notes, fenced as data, before the turn', () => {
    const tail = promptTail(runWith([], false, 'A note.') as never, {
      docLine: () => '', listing: '', showListing: false, research: '', turnLine: 'Turn.',
    });
    expect(unfenced(tail)).toContain('\n\nYour notes so far:\n');
    expect(tail).toContain('A note.');
    expect(tail.endsWith('\n\nTurn.')).toBe(true);
  });

  it('leaves out what a run has none of, and shows the listing only when its loop says to', () => {
    const none = promptTail(runWith([], false) as never, {
      docLine: () => '', listing: 'Listing.', showListing: false, research: '', turnLine: 'Turn.',
    });
    expect(none).toBe('2 document journal lines could not be read.\n\n\n\nTurn.');
    const heading = promptTail(runWith([], true) as never, {
      docLine: () => '', listing: '', showListing: true, research: '', turnLine: 'Turn.',
    });
    expect(heading).toBe('2 document journal lines could not be read.\n\nGiven to you whole with this message:\n\n\n\n\nTurn.');
  });
});

describe('the chat and check prompts are what they were', () => {
  const CHECK = ["Items:\ni_aaaaaaaaaaaaaaaaaaaaaaaa: Credit agreement\n\n\n\nThis is turn 1 of at most 6.", "Items:\ni_aaaaaaaaaaaaaaaaaaaaaaaa: Credit agreement\n\nWhat you have done so far:\n1. You searched for “lock-up”: 0 documents.\nNo document answers to these words.\n\nThis is turn 2 of at most 6.", "Items:\ni_aaaaaaaaaaaaaaaaaaaaaaaa: Credit agreement\n\nWhat you have done so far:\n1. You searched for “lock-up”: 0 documents.\nNo document answers to these words.\n\n2. Folder “Finance”.\nSubfolders:\n  Finance/Facilities — 2 documents\nFiles:\nBEGIN DOCUMENT TEXT <fence>\n  Finance/Credit Agreement.pdf — Senior facility, lock-up ratio 1.25x\nEND DOCUMENT TEXT <fence>\n\nThis is turn 3 of at most 6."];
  const CHAT = ["About the deal.\nEarlier in this conversation:\nEarlier talk.\n\nQuestion: What is open?\n\n\n\nThis is turn 1 of at most 6.", "About the deal.\nEarlier in this conversation:\nEarlier talk.\n\nQuestion: What is open?\n\nWhat you have done so far:\n1. There is no tool:\nBEGIN DOCUMENT TEXT <fence>\nfind\nEND DOCUMENT TEXT <fence>\nUse \"search\", \"read\", \"folder\" or \"brief\", or answer.\n\nThis is turn 2 of at most 6.", "About the deal.\nEarlier in this conversation:\nEarlier talk.\n\nQuestion: What is open?\n\nWhat you have done so far:\n1. There is no tool:\nBEGIN DOCUMENT TEXT <fence>\nfind\nEND DOCUMENT TEXT <fence>\nUse \"search\", \"read\", \"folder\" or \"brief\", or answer.\n\n2. There is no tool:\nBEGIN DOCUMENT TEXT <fence>\nopen_folder\nEND DOCUMENT TEXT <fence>\nUse \"search\", \"read\", \"folder\" or \"brief\", or answer.\n\nThis is turn 3 of at most 6."];

  it('the check agent\'s three turns', async () => {
    const { kit, seen } = kitWith((n) => (n === 1 ? find('lock-up') : n === 2 ? folder('Finance')
      : answerOf({ id: ITEM, result: 'ok', text: [[{ sentence: 'x', absent: true }]], sources: [] })));
    await agent(kit).check(question());
    expect(seen.prompts.map(unfenced)).toEqual(CHECK);
  });

  it('the chat agent\'s three turns', async () => {
    const prompts: string[] = [];
    const base = kitWith(() => null).kit as AgentKit;
    const reply = (n: number) => (n === 1 ? { tool: 'find', query: 'lock-up' } : n === 2
      ? { tool: 'open_folder', folder: 'Finance' } : { text: [[{ sentence: 'Done.', absent: true }]], sources: [] });
    const kit = { ...base, askJson: async (ask: Ask) => { prompts.push(ask.prompt); return reply(prompts.length); } } as AgentKit;
    await chatAgent(kit, { turns: 6 }).answer({
      deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: 'About the deal.',
      history: 'Earlier talk.', must: {},
    });
    expect(prompts.map(unfenced)).toEqual(CHAT);
  });
});
