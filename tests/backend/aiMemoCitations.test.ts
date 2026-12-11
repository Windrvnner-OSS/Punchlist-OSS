import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { describing, FA, TS, val, quoted, tag } from './aiKit';
import { describe, it, expect, vi } from 'vitest';
import { memoContent } from '../../src/domain/memo';
import { memoDocument } from '../../src/domain/memoDoc';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { hasOffice, soffice } from './officePrerequisites';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scaleMemoInput } from '../fixtures/memoScale';
import {
  citedRiskReply,
  creditWords,
  distributionRisk,
  lockUp,
  memoDeal,
  memoFindings,
  memoWrite,
  overlong,
  setupMemoReplies,
  termWords,
  testPeriod,
} from './aiCitationFixtures';

vi.setConfig(processDeadlines('testTimeout'));

describe('deal memo model replies', () => {
  it.each(overlong)('retries and escalates a deal memo key risk write-up with $name', async ({ paragraphs }) => {
    const valid = [`${creditWords} [^1]`, `${termWords} [^2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) => {
      if (call.prompt.length > 100_000) throw Object.assign(new Error('Request too long'), { code: 'toolong' });
      return citedRiskReply(call, attempt <= 2 ? paragraphs : ['', valid[0], '  ', valid[1]]);
    });
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
    expect(writes[1].prompt).toContain('200 words');
    expect(writes[1].prompt).toContain('That cannot be used:');
    expect(memo.risks![0]).toEqual({
      ...distributionRisk,
      body: valid,
      sources: [...lockUp.sources, ...testPeriod.sources].map(quoted),
    });
  });

  it.each([60, 120])(
    'asks for a key risk write-up of at most %i words and sends back a longer one' + ', as memo.riskWords says',
    async (most) => {
      describing.riskWords = most;
      const within = [
        `${'covenant '.repeat(most / 2 - 1)}threshold. [^1]`,
        `${'distribution '.repeat(most / 2 - 1)}test. [^2]`,
      ];
      const over = [
        `${'covenant '.repeat(most / 2)}threshold. [^1]`,
        `${'distribution '.repeat(most / 2)}test. [^2]`,
      ];
      const standIn = await setupMemoReplies([distributionRisk], (call, attempt) => ({
        paragraphs: attempt === 1 ? over : within,
        sources: [quoted({ doc: tag(call, FA), page: 14 }), quoted({ doc: tag(call, TS), page: 3 })],
      }));
      const memo = val(await standIn.ai.memo!('d1'));
      const writes = standIn.calls.filter(memoWrite);
      expect(writes[0].prompt).toContain(`at most ${most} words in all`);
      expect(writes).toHaveLength(2);
      expect(writes[1].prompt).toContain(`${most} words`);
      expect(memo.risks![0].body).toEqual(within);
      describing.riskWords = 200;
    },
  );

  it('accepts a deal memo key risk write-up of exactly 200 words with two cited paragraphs', async () => {
    const body = [`${'covenant '.repeat(99)}threshold. [^1]`, `${'distribution '.repeat(99)}test. [^2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, body));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual(['standard']);
    expect(memo.risks![0]).toEqual({
      ...distributionRisk,
      body,
      sources: [...lockUp.sources, ...testPeriod.sources].map(quoted),
    });
  });

  it('retries an overlong deal memo write-up when Standard and Thorough share a model', async () => {
    const valid = [`${creditWords} [^1]`, `${termWords} [^2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) =>
      citedRiskReply(call, attempt < 3 ? overlong[0].paragraphs : valid),
    );
    standIn.svc.offered.thorough = standIn.svc.offered.standard;
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map((call) => call.model)).toEqual(['standard', 'standard', 'standard']);
    expect(writes[1].prompt).toContain('That cannot be used:');
    expect(memo.risks![0]).toEqual({
      ...distributionRisk,
      body: valid,
      sources: [...lockUp.sources, ...testPeriod.sources].map(quoted),
    });
  });

  it('escalates the original deal memo request if the correction is too long for Standard', async () => {
    const valid = [`${creditWords} [^1]`, `${termWords} [^2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => {
      if (call.prompt.includes('That cannot be used:')) {
        throw Object.assign(new Error('Request too long'), { code: 'toolong' });
      }
      return citedRiskReply(call, call.model === 'thorough' ? valid : overlong[0].paragraphs);
    });
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map((call) => call.model)).toEqual(['standard', 'standard', 'thorough']);
    expect(writes[2].prompt).toBe(writes[0].prompt);
    expect(writes[2].files).toEqual(writes[0].files);
    expect(memo.risks![0]).toEqual({
      ...distributionRisk,
      body: valid,
      sources: [...lockUp.sources, ...testPeriod.sources].map(quoted),
    });
  });

  it('keeps all six paragraphs of a key risk write-up that stays over the limit (#1222)', async () => {
    const six = Array.from({ length: 6 }, (_, n) => `${termWords} [^${(n % 2) + 1}]`);
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, six));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.risks![0].body).toEqual(six);
  });

  it.skipIf(!hasOffice)(
    'never keeps a write-up with characters the memo file cannot hold, so the export works (#806)',
    async () => {
      const unwritable = [`${creditWords} \uffff [^1]`, `${termWords} \u0001 [^2]`];
      const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, unwritable));
      const memo = val(await standIn.ai.memo!('d1'));
      expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual([
        'standard',
        'standard',
        'thorough',
      ]);
      expect(memo.risks![0]).toEqual(distributionRisk);
      const content = memoContent({
        ...scaleMemoInput,
        deal: memoDeal,
        findings: memoFindings,
        groups: memo.risks,
        ratings: memo.ratings,
        summary: memo.summary,
      });
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-memo-ai-lo-'));
      const exported = await libreOfficeSheets(libreOfficeConverter({ soffice, profile })).document!(
        memoDocument(content, 'AI').xml!,
      );
      expect(exported.ok, exported.ok ? undefined : exported.error.message).toBe(true);
    },
    processTimeout,
  );

  it('sends a long deal memo key risk write-up back to shorten and uses the shorter reply (#806)', async () => {
    const short = [`${creditWords} [^1]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) =>
      citedRiskReply(call, attempt === 1 ? overlong[1].paragraphs : short),
    );
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map(({ model }) => model)).toEqual(['standard', 'standard']);
    expect(writes[1].prompt).toContain('shorten it to fit');
    expect(memo.risks![0].body).toEqual(short);
  });

  it('keeps a key risk write-up of one very long unbroken word without sending it back (#806)', async () => {
    const token = [`${'x'.repeat(6_000)} [^1]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, token));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite)).toHaveLength(1);
    expect(memo.risks![0].body).toEqual(token);
  });

  it('keeps the edge spaces and tabs of the paragraphs a key risk write-up comes back with', async () => {
    const edged = [` ${creditWords} [^1]`, `\t${termWords} [^2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, edged));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.risks![0].body).toEqual(edged);
  });
});
