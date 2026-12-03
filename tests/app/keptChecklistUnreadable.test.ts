// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { ChecklistImportSession } from '../../src/app/checklistImportSession';
import { dropImport, importKey, keepImport, keptImport, keptImportsReady } from '../../src/app/keptImports';
import { recoveryApp } from './recoveryKit';
const key = importKey.checklist();

const app = recoveryApp();
const sessions: ChecklistImportSession[] = [];
function open(fresh = false) {
  const session = new ChecklistImportSession(app.store, { fresh });
  sessions.push(session);
  return session;
}
describe('a kept checklist import the session sets aside or reads again', () => {
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    dropImport(key);
  });

  it('leaves a set-aside draft intact until the person types or accepts a new source', async () => {
    await keptImportsReady;
    keepImport(key, { paste: 'Earlier paste', review: { damaged: true } });
    const session = open(true);
    expect(session.view.source.paste).toBe('');
    session.close();
    expect(keptImport(key)).toEqual({ paste: 'Earlier paste', review: { damaged: true } });
    open().setPaste('  Provide tax returns.  ');
    expect(keptImport(key)).toMatchObject({ paste: '  Provide tax returns.  ', review: null, choices: undefined });
  });
});
