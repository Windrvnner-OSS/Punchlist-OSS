// The prompt that reads an advisor's report (src/backend/reportsIssuesAsk.ts): what is an issue, a document the
// report relied on that the room lacks, the room's paths, and the open findings' words shown under their titles.
import { describe, it, expect } from 'vitest';
import { sweep, type Issue, type Known } from '../../src/backend/reports';
import { room, kit } from './reportsFixtures';
import { asRecord } from '../../src/backend/documentData';

describe('the prompt that reads an advisor\'s report', () => {
  const docs = () => room().filter((d) => d.name === 'Legal Due Diligence Report.pdf');
  it('tells the model a term the advisor only records is a description, not an issue, in general words', async () => {
    const { k, calls } = kit(docs());
    await sweep(k);
    const ask = calls.find((c) => c.kind === 'report')!.prompt;
    const from = ask.indexOf('A term, figure');
    const rule = ask.slice(from, ask.indexOf('it is an issue.', from) + 'it is an issue.'.length);
    expect(rule).toContain('only records');
    expect(rule).toContain('is a description, not an issue');
    expect(rule).toContain('limits, ends or exposes the deal');
    // general to any deal: no figures, dates or months from any test deal
    expect(rule).not.toMatch(/\d|January|February|March|April|June|July|August|September|October|November|December/);
    expect(ask).toContain('Where it is unclear whether something is an issue, list it.');
  });

  it('shows an open finding\'s words with its title, so one worded differently can still be seen to cover an issue',
    async () => {
      const findings = new Map<string, Known & { issue?: Issue }>([
        ['f_item', {
          id: 'f_item',
          title: 'Founding documents are not addressed',
          text: 'The agreement on share transfers is absent.',
        }],
      ]);
      const { k, calls } = kit(docs(), { findings });
      await sweep(k);
      const prompt = calls.find((c) => c.kind === 'report')!.prompt;
      expect(prompt).toContain(asRecord('f_item',
        'Founding documents are not addressed\nThe agreement on share transfers is absent.'));
    });

  it('tells the model to raise a document the advisor relied on that is not listed once, as resting on the report',
    async () => {
      const { k, calls } = kit(docs(), { room: ['Deal/Lease.pdf', 'Deal/Legal Due Diligence Report.pdf'] });
      await sweep(k);
      const ask = calls.find((c) => c.kind === 'report')!.prompt;
      expect(ask).toContain('not to cite):\nDeal/Lease.pdf\nDeal/Legal Due Diligence Report.pdf\n\n');
      const from = ask.indexOf('If the report relied on');
      const rule = ask.slice(from, ask.indexOf('may not apply.', from) + 'may not apply.'.length);
      expect(from).toBeGreaterThan(-1);
      expect(rule).toContain('not among the data room’s documents listed above');
      expect(rule).toContain('is not in the data room');
      expect(rule).not.toMatch(/\d/);
    });
});
