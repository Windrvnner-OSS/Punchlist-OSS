// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { setup } from './reviewKit';

const mocked = vi.hoisted(() => ({ usageLog: true as boolean | undefined }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const debug = {
    ...actual.control.debug,
    get usageLog() { return mocked.usageLog === undefined ? actual.control.debug.usageLog : mocked.usageLog; },
  };
  return { ...actual, control: { ...actual.control, debug } };
});

async function askOnce() {
  const result = setup(() => ({}), {}, { shared: undefined, installId: 'pc' });
  result.svc.script = () => '{"verdict":"yes","why":"x"}';
  await result.ai.addresses!({ question: 'Q?', answer: 'A.' } as never);
  return result;
}

describe('token logging switch (debug.usageLog)', () => {
  it('is on in the control file by default', () => {
    mocked.usageLog = undefined;
    expect(control.debug.usageLog).toBe(true);
  });

  it('appends each run to the usage log while on', async () => {
    mocked.usageLog = true;
    const { usage } = await askOnce();
    expect(usage.at(-1)).toMatchObject({ run: 'addresses' });
  });

  it('reads the switch when the run ends, not when the app starts', async () => {
    mocked.usageLog = true;
    const result = setup(() => ({}), {}, { shared: undefined, installId: 'pc' });
    result.svc.script = () => {
      mocked.usageLog = false;
      return '{"verdict":"yes","why":"x"}';
    };
    await result.ai.addresses!({ question: 'Q?', answer: 'A.' } as never);
    expect(result.usage).toEqual([]);
    expect(result.ai.usage().reduce((sum, line) => sum + line.calls, 0)).toBe(1);
  });

  it('appends nothing while off, and still counts the calls since the app started', async () => {
    mocked.usageLog = false;
    const { usage, ai } = await askOnce();
    expect(usage).toEqual([]);
    expect(ai.usage().reduce((sum, line) => sum + line.calls, 0)).toBe(1);
  });
});
