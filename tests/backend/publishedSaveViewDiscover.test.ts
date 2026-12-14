// Copying thousands of suggestions asks for new peer saves once per copy, so a known save must cost no parsing.
import { expect, test, vi } from 'vitest';
import { sealConversation } from '../../src/backend/conversationSave';
import { PublishedSaveView } from '../../src/backend/publishedSaveView';
import * as sealedSave from '../../src/backend/sealedSave';

const parsed = vi.hoisted(() => ({ names: [] as string[] }));

vi.mock('../../src/backend/sealedSave', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/backend/sealedSave')>();
  return {
    ...original,
    parsePublishedName: (name: string) => {
      parsed.names.push(name);
      return original.parsePublishedName(name);
    },
  };
});

const reads: string[] = [];

const message = (index: number) => ({
  message: { id: `m-${index}`, role: 'me' as const, state: 'done' as const, text: `Question ${index}`, at: 'now' },
});

test('discovering new peer saves parses each already known name once, not on every call', () => {
  const view = new PublishedSaveView();
  const names = Array.from({ length: 200 }, (_, index) => {
    const save = sealConversation('adoe', 'key', '2026-11-17T10:00:00.000Z', [message(index)], index);
    view.remember(save);
    return sealedSave.publishedName(save);
  });
  const scan = {
    blocked: new Set<string>(),
    read: (name: string) => {
      reads.push(name);
      return null;
    },
    evidence: new Map(),
    onVerified: () => {},
  };

  expect(view.discoverNew('conversation', names, () => false, scan)).toEqual([]);
  parsed.names.length = 0;
  expect(view.discoverNew('conversation', names, () => false, scan)).toEqual([]);
  expect(parsed.names).toEqual([]);
  expect(reads).toEqual([]);
  expect(scan.evidence.size).toBe(0);
});
