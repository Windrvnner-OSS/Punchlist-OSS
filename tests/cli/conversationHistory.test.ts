// @vitest-environment node
import { expect, it } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { conversationLog } from '../../src/backend/conversationLog';
import { POSITIONALS } from '../../src/cli/positionals';
import { resultValue } from '../../src/domain/result';
import { Mem } from '../adapters/memRepo';
import { make } from '../app/conversationsKit';
import { setup } from './runnerHarness';

it('shows siblings and restores an exact superseded version through the public CLI', async () => {
  const shared = new Mem();
  const open = () => conversationLog({
    shared, local: new Mem(), binding: 'fixture', user: () => 'jdoe',
  });
  const writer = open();
  const key = 'all:chistory';
  await writer.save(key, [{ id: 'question', role: 'me', text: 'Original', state: 'done', at: '2026-01-01' }]);
  const [original] = resultValue(await writer.load())[key];
  await writer.save(key, [{ ...original, text: 'Correction A' }]);
  await open().save(key, [{ ...original, text: 'Correction B' }]);
  const { store } = make({ conversations: open() });
  await store.boot();
  const session = createCatalogSession(store);
  try {
    const cli = setup({ rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
      reply: (request) => session.dispatch(request) });
    expect(await cli.go('chats', key, '--history', '--format', 'json'), cli.err.at(-1)).toBe(0);
    const result = JSON.parse(cli.out.at(-1)!).data;
    expect(result.messages.map(({ text }: { text: string }) => text)).toEqual(['Correction A', 'Correction B']);
    expect(result.history[0]).toMatchObject({ text: 'Original', version: expect.any(String),
      supersededBy: [expect.any(String), expect.any(String)] });
    const selector = result.history[0].version;
    expect(await cli.go('chats', key, '--restore', selector, '--replace',
      result.history[0].supersededBy[1], '--format', 'json'), cli.err.at(-1)).toBe(0);
    const restored = JSON.parse(cli.out.at(-1)!).data;
    expect(restored.messages.map(({ text }: { text: string }) => text)).toEqual(['Correction A', 'Original']);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
