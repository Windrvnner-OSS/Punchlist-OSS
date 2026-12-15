// @vitest-environment node
// What happens when a person's command meets a payment of the follow-up that is already running (#1739).
import { describe, expect, it } from 'vitest';
import { oweAfterRun } from '../../src/app/autoRun';
import { autoRunTick } from '../../src/app/autoRunTick';
import { startLookup } from '../../src/app/actions/lookUpKeyInformation';
import { fail, ok } from '../../src/domain/result';
import { PASS, READ, owingDeal } from './autoRunKit';

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
};

describe('a command that overlaps the payment', () => {
  it('pays for one lookup when a manual lookup is already running', async () => {
    const hold = gate();
    const d = await owingDeal({ lookup: async () => { await hold.opened; return ok(READ); } });
    const manual = startLookup(d.store, d.dealId);
    const paying = autoRunTick(d.store, d.dealId);
    hold.open();
    await Promise.all([manual, paying]);
    expect(d.calls.filter((call) => call === 'lookup')).toEqual(['lookup']);
    expect(d.calls).toContain('pass');
  });

  it('keeps a declined scan declined and pays once when it lands while the check runs', async () => {
    const hold = gate();
    const d = await owingDeal({ pass: async () => { await hold.opened; return ok(PASS); } });
    const paying = autoRunTick(d.store, d.dealId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    oweAfterRun(d.store, d.dealId, { changed: true, byCommand: true, declined: true });
    hold.open();
    await paying;
    expect(d.calls.filter((call) => call === 'pass')).toEqual(['pass']);
    expect(d.record()).toMatchObject({ owed: false, declinedAt: expect.any(String) });
  });

  it('does not loop when the record cannot be written', async () => {
    const d = await owingDeal();
    const { local } = d.store.services;
    local.update = undefined;
    local.write = () => fail({ kind: 'failed', message: 'the disk refused' });
    await autoRunTick(d.store, d.dealId);
    expect(d.calls).toEqual(['lookup', 'pass']);
  });
});
