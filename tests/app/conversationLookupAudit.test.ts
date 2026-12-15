// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { expect, it } from 'vitest';

// These compare a logical ID for membership, display/default dispatch, or a reply's question link.
// They must not be used to re-resolve a captured reply.
const logicalIdSites = [
  'app/actions/chats.ts',
  'app/commands/questions.ts',
  'app/conversationControls.ts',
  'app/conversationIntake.ts',
  'app/conversationMessage.ts',
  'app/suggestedQuestion.ts',
  'backend/chatSummary.ts',
  'backend/conversationReplay.ts',
];

it('keeps direct conversation message ID comparisons confined to the audited sites', () => {
  const root = join(import.meta.dirname, '../../src');
  const found: string[] = [];
  for (const layer of ['app', 'backend', 'host', 'cli']) {
    for (const file of readdirSync(join(root, layer), { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(join(root, layer, file), 'utf8');
      // Catch common direct comparisons, including multiline predicates and nested row.message.id access.
      const name = String.raw`(?:message|reply|pending|answer)\.id\b`;
      const equality = String.raw`(?:===|!==|==|!=)`;
      const comparison = new RegExp(String.raw`\b${name}\s*${equality}|${equality}\s*(?:\w+\.)?${name}`, 'g');
      for (const _match of source.matchAll(comparison)) found.push(join(layer, file).split(sep).join('/'));
    }
  }
  expect(found.sort()).toEqual(logicalIdSites);
});
