// @vitest-environment node
// Browser storage that refuses a write: full storage is said so, any other refusal keeps its own text (#1646).
import { describe, expect, it } from 'vitest';
import { BrowserLocal } from '../../src/adapters/local';

const refusing = (error: Error) => new BrowserLocal({
  setItem: () => { throw error; },
  getItem: () => null,
  removeItem: () => {},
} as unknown as Storage);

describe('browser storage that refuses a write', () => {
  it('says it is full when the browser says its quota is used up', () => {
    const quota = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    expect(refusing(quota).write('draft', 1)).toEqual({
      ok: false, error: { kind: 'storageFull', message: 'Browser storage is full' },
    });
  });

  it('keeps the text of any other refusal', () => {
    expect(refusing(new Error('boom')).write('draft', 1)).toEqual({
      ok: false, error: { kind: 'failed', message: 'Browser storage could not be written to: boom' },
    });
  });
});

describe('the browser build saving a file it cannot save', () => {
  it('keeps the text of what was thrown', async () => {
    const { browserFiles } = await import('../../src/adapters/mocks');
    const saved = await browserFiles.save('log.xlsx', new Uint8Array([1]), 'application/octet-stream');
    expect(!saved.ok && saved.error.kind).toBe('failed');
    expect(!saved.ok && saved.error.message).toMatch(/^Couldn’t save the file: .+/);
  });
});
