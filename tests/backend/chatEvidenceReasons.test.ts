import { describe, expect, it } from 'vitest';
import { chatTextWithOmissions, openChatAttachments } from '../../src/backend/chatEvidence';

// #417: a mixed readable/unreadable attachment set keeps each unreadable file's exact error.
describe('chat attachments keep the exact read error', () => {
  it('names the error in the omission notice', () => {
    const sources = [{ dealId: 'd', docId: 'x', name: 'A.pdf', reason: 'Conversion failed' }];
    expect(chatTextWithOmissions('Answer.', sources, new Set()))
      .toBe('Answer.\n\nExplicit documents not read: A.pdf: Conversion failed');
  });

  it('gives the model the error beside the readable files', async () => {
    const results: string[] = [];
    const rec = { docId: 'ok', name: 'B.pdf' };
    const kit = {
      explicitEvidence: async () => ({
        available: [rec],
        missing: [{ docId: 'x', name: 'A.pdf', reason: 'Conversion failed' }],
      }),
    };
    const run = {
      readDocs: (_docs: unknown, _width: number, missing: string[]) => missing.join('|'),
      addToolResult: (_label: string, text: string) => results.push(text),
    };
    const question = { deals: ['d'], must: { d: ['ok', 'x'] } };
    const sources = await openChatAttachments(kit as never, question as never, run as never, 8);
    expect(results).toEqual(['A.pdf: Conversion failed']);
    expect(sources.find(({ docId }) => docId === 'x')?.reason).toBe('Conversion failed');
  });
});
