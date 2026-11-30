// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { cutOff } from '../../src/backend/limits';
import { folderProgress } from '../../src/app/indexing';
import { StandInService, newDeal, pcApp, pdf, put, tmp, until } from './kit';

it('shows an exhausted advisor report on an open Overview and after restarting (#1212)', async () => {
  const root = tmp();
  const folder = path.join(root, 'vdr');
  const name = 'Independent Engineer Report.pdf';
  put(folder, name, pdf('The independent engineer reviewed construction and the base case.'));
  const service = new StandInService();
  let finishFirstRead = () => {};
  const firstRead = new Promise<void>((resolve) => { finishFirstRead = resolve; });
  let calls = 0;
  service.reports = async ({ files, prompt }) => {
    if (!files.length) {
      const doc = /^doc_[0-9a-f]{24}(?=:)/m.exec(prompt)?.[0];
      return JSON.stringify({ reports: doc ? [doc] : [], unsure: [] });
    }
    if (++calls === 1) await firstRead;
    throw cutOff('The reply reached the output limit', '{"issues":[{"title":"The observation stops');
  };
  const options = { service, checklist: () => ({ broad: [], product: [], sector: [] }) };
  let pc: Awaited<ReturnType<typeof pcApp>> | undefined;
  let indexed: Promise<string> | undefined;
  try {
    pc = await pcApp(root, 'Office', options);
    indexed = newDeal(pc, 'Cutoff', folder);
    await until('the first advisor report read', () => calls === 1);
    const dealId = Object.keys(pc.store.get().deals)[0];
    const show = async () => {
      pc!.store.ui({ route: { name: 'overview', dealId } });
      await pc!.store.loadDeal(dealId);
    };
    const reportReads = () => {
      const state = pc!.store.get();
      return folderProgress(state, state.deals[dealId]).reportReads;
    };
    await show();
    expect(reportReads()).toBeUndefined();
    finishFirstRead();
    await indexed;
    await until('the persisted report warning on the open deal', () => !!reportReads());
    expect(reportReads()).toMatchObject({
      label: '1 incomplete report read',
      documents: [{ name }],
    });
    expect(Object.values(pc.store.get().findings)).toEqual([]);
    expect(calls).toBe(3);
    await pc.backend.close();

    pc = await pcApp(root, 'Office', options);
    await show();
    await until('the same warning after restart', () => !!reportReads());
    expect(reportReads()?.documents.map((document) => document.name)).toEqual([name]);
    await pc.backend.idle();
    expect(calls).toBe(3);
  } finally {
    finishFirstRead();
    await indexed?.catch(() => undefined);
    await pc?.backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('shows a read whose last try raised nothing on an Overview opened after a restart (#1212)', async () => {
  const root = tmp();
  const folder = path.join(root, 'vdr');
  const name = 'Independent Engineer Report.pdf';
  put(folder, name, pdf('The independent engineer reviewed construction and the base case.'));
  const service = new StandInService();
  let calls = 0;
  let restarted = false;
  let lastTry = 0;
  service.reports = async ({ files, prompt }) => {
    if (!files.length) {
      const doc = /^doc_[0-9a-f]{24}(?=:)/m.exec(prompt)?.[0];
      return JSON.stringify({ reports: doc ? [doc] : [], unsure: [] });
    }
    // two cut tries, then the service fails; after the restart the last try is cut with nothing to raise
    if (restarted) lastTry++;
    if (!restarted && ++calls > 2) throw new Error('The service failed');
    throw cutOff('The reply reached the output limit', '{"issues":[{"title":"The observation stops');
  };
  const options = { service, checklist: () => ({ broad: [], product: [], sector: [] }) };
  let pc: Awaited<ReturnType<typeof pcApp>> | undefined;
  try {
    pc = await pcApp(root, 'Office', options);
    await newDeal(pc, 'Cutoff', folder);
    await pc.backend.idle();
    expect(calls).toBeGreaterThanOrEqual(3);
    const dealId = Object.keys(pc.store.get().deals)[0];
    await pc.backend.close();

    restarted = true;
    pc = await pcApp(root, 'Office', { ...options, timing: { watch: 200 } });
    (pc.backend.ai as { watchDeals?: () => void }).watchDeals?.();
    pc.store.ui({ route: { name: 'overview', dealId } });
    await pc.store.loadDeal(dealId);
    await until('the startup sweep makes the last try', () => lastTry === 1);
    await pc.backend.idle();
    const reportReads = () => {
      const state = pc!.store.get();
      return folderProgress(state, state.deals[dealId]).reportReads;
    };
    await until('the warning on the Overview opened before the last try ended', () => !!reportReads());
    expect(reportReads()?.documents.map((document) => document.name)).toEqual([name]);
  } finally {
    await pc?.backend.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
