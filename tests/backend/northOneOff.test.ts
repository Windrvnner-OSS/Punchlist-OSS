// @vitest-environment node
// North deletes the conversation it stored for a one-off chat (DELETE /v1/conversations/{id}) after the answer.
import { FAST_QUESTION as question } from './connectorAgentKit';
import { describe, expect, it, vi } from 'vitest';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { answer, json, MODELS } from './northKit';

type Holder = ReturnType<typeof tokenHolder>;
function cleanupWatch(reply: () => Response, token: Holder = tokenHolder({ token: 'good-token' })) {
  const asked: string[] = [];
  const north = northService({
    address: 'https://north.example', token, models: MODELS,
    fetch: async (url, init) => {
      if (init?.method !== 'DELETE') return reply();
      asked.push(new URL(String(url)).pathname);
      return json({});
    },
  });
  return { asked, north };
}

describe('North one-off conversations', () => {
  const deletes = (files?: string[]) => {
    const asked: string[] = [];
    const north = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
      fetch: async (url, init) => {
        if (init?.method === 'DELETE') asked.push(new URL(String(url)).pathname);
        return init?.method === 'DELETE' ? json({}) : answer();
      },
    });
    return { asked, ask: () => north.complete({ ...question, ...(files ? { files } : {}) }) };
  };

  it('deletes the stored conversation a one-off chat created (DELETE /v1/conversations/{id})', async () => {
    const { asked, ask } = deletes();
    expect(await ask()).toBe('second answer');
    await vi.waitFor(() => expect(asked).toEqual(['/api/v1/conversations/conv_1']));
  });

  it('leaves the conversation of a call that named stored files, which the app names again later', async () => {
    const { asked, ask } = deletes(['file_1']);
    expect(await ask()).toBe('second answer');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual([]);
  });

  it('notes a failed delete and still returns the answer', async () => {
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    try {
      const north = northService({
        address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
        fetch: async (_url, init) => (init?.method === 'DELETE' ? json({ message: 'no' }, 404) : answer()),
      });
      expect(await north.complete(question)).toBe('second answer');
      await vi.waitFor(() => expect(notes.some((text) => text.includes('no'))).toBe(true));
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('deletes the stored conversation of a chat that did not finish, which no caller is given the id of', async () => {
    const { asked, north } = cleanupWatch(() => json({
      conversation_id: 'conv_9', finish_reason: 'MAX_TOKENS', messages: [{ role: 'assistant', content: 'cut' }],
    }));
    await expect(north.complete(question)).rejects.toThrow();
    await vi.waitFor(() => expect(asked).toEqual(['/api/v1/conversations/conv_9']));
  });

  it('asks for the cleanup\'s token without waiting for a sign-in', async () => {
    let gets = 0;
    const token = {
      ...tokenHolder({ token: 'good-token' }),
      // only the first ask and a `get(0)` are answered: a cleanup that waited for a sign-in would never get one
      get: (wait?: number) => (++gets === 1 || wait === 0
        ? Promise.resolve('good-token')
        : new Promise<string>(() => {})),
    };
    const { asked, north } = cleanupWatch(() => answer(), token);
    expect(await north.complete(question)).toBe('second answer');
    await vi.waitFor(() => expect(asked).toEqual(['/api/v1/conversations/conv_1']));
  });

  it('keeps the provider code and explanation of a refused delete in the note, without the credential', async () => {
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    try {
      const refusal = {
        error_code: 'permission_denied',
        message: 'Deletion disabled for retention policy',
        context: { auth: 'good-token' },
      };
      const north = northService({
        address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
        fetch: async (_url, init) => (init?.method === 'DELETE' ? json(refusal, 403) : answer()),
      });
      expect(await north.complete(question)).toBe('second answer');
      await vi.waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]).toMatch(/^north \(small-model\): /);
      expect(notes[0]).toContain('permission_denied');
      expect(notes[0]).toContain('Deletion disabled for retention policy');
      expect(notes[0]).not.toContain('good-token');
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('names the provider and model when the cleanup request itself fails', async () => {
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    try {
      const north = northService({
        address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
        fetch: async (_url, init) => {
          if (init?.method === 'DELETE') throw new TypeError('fetch failed');
          return answer();
        },
      });
      expect(await north.complete(question)).toBe('second answer');
      await vi.waitFor(() => expect(notes).toHaveLength(1));
      expect(notes[0]).toMatch(/^north \(small-model\): /);
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('returns the answer without waiting for a cleanup that is refused for its sign-in', async () => {
    const north = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
      fetch: async (_url, init) => (init?.method === 'DELETE' ? json({ message: 'expired' }, 401) : answer()),
    });
    expect(await north.complete(question)).toBe('second answer');
  });
  it('names the model on the notes of a retried conversation lookup', async () => {
    let lookups = 0;
    const north = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
      sleep: async () => undefined,
      fetch: async (_url, init) => {
        if (init?.method === 'POST') return json({ detail: 'Resource not found' }, 404);
        lookups += 1;
        return lookups === 1 ? json({ detail: 'busy' }, 503) : json({ detail: 'Resource not found' }, 404);
      },
    });
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    try {
      await expect(north.converse!({ model: 'standard', prompt: 'q', conversation: 'conv_x' }))
        .rejects.toMatchObject({ code: 'gone' });
    } finally {
      installErrorNotes(undefined);
    }
    expect(notes.length).toBeGreaterThan(0);
    for (const note of notes) expect(note).toMatch(/^north \(mid-model\): /);
  });
});
