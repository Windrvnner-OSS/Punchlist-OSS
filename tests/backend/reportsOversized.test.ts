// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { sectionKit } from '../../src/backend/reportSections';
import { sweep, type Issue, type Known, type ReportLine } from '../../src/backend/reports';
import { ISSUES, kit, raisedTitles, room } from './reportsFixtures';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const NAME = 'Independent Engineer Report.pdf';
const PAGES = 450;
const message = 'prompt is too long: 1,200,000 tokens';
const tooLong = () => Object.assign(new Error(message), { code: 'toolong' });

/**
 * A report of 450 pages that the service refuses when it is sent whole and reads when it is sent in sections.
 * `refuse` says which sections it refuses as well.
 */
function oversized(
  refuse: (section: string) => boolean = () => false, name = NAME, say: (section: string) => unknown = () => undefined,
) {
  const docs = room().filter((d) => d.name === name).map((d) => ({ ...d, pages: PAGES }));
  const log: ReportLine[] = [];
  const findings = new Map<string, Known & { issue?: Issue }>();
  const asked: string[] = [];
  const answer = ({ kind, prompt }: { kind: string; prompt: string }) => {
    if (kind !== 'report' && kind !== 'reportLook') return undefined;
    const section = /pages (\d+-\d+) of \d+/.exec(prompt)?.[1] ?? 'whole';
    asked.push(kind === 'reportLook' ? `look ${section}` : section);
    return section === 'whole' || refuse(section) ? tooLong() : say(section);
  };
  const made = kit(docs, { log, findings, answer });
  const send = made.k.send;
  made.k.send = async (rec, share, tier, page) => {
    const sent = await send(rec, share, tier, page);
    const section = page?.section;
    if (!sent || !section) return sent;
    return { ...sent, listing: `${rec.docId}: ${rec.name} (pages ${section.from}-${section.to} of ${rec.pages})` };
  };
  const fitted: unknown[] = [];
  const citeAs = made.k.fit;
  made.k.fit = async (text, cited, sent) => {
    fitted.push(...(cited ?? []).map((c) => c.page));
    return citeAs(text, cited, sent);
  };
  return { ...made, asked, fitted };
}

describe('#49 an advisor report too long for the model is read in sections, not skipped', () => {
  it('a report refused whole is read in sections of 200 pages that overlap by 10', async () => {
    const { k, asked } = oversized();
    await sweep(k);
    expect(asked).toEqual(['whole', '1-200', '191-390', '381-450']);
  });

  it('says in the log how many sections the report was read in', async () => {
    const { k, log } = oversized();
    await sweep(k);
    expect(log.flatMap((line) => line.read ? [line.read.sections] : [])).toEqual([3]);
  });

  it('a report whose first look is refused whole is looked at in its first section', async () => {
    const { k, asked, log } = oversized(() => false, 'Tax Opinion.pdf');
    await sweep(k);
    expect(asked.filter((a) => a.startsWith('look'))).toEqual(['look whole', 'look 1-200']);
    expect(log.flatMap((line) => line.looked ? [line.looked.report] : [])).toEqual([true]);
  });

  it('its issues become findings, and one raised in two sections is one finding', async () => {
    const { k, findings } = oversized();
    await sweep(k);
    expect(raisedTitles(findings).sort()).toEqual([...new Set(ISSUES[NAME])].sort());
  });

  it('a citation counts its pages in the whole report, not in its section', async () => {
    const { k, fitted } = oversized();
    await sweep(k);
    // the stand-in cites page 10 of a new issue and page 30 of one a finding covers, in the section it is given; the
    // sections start at pages 1, 191 and 381, so page 30 of the second and third are pages 220 and 410
    expect(fitted).toEqual(expect.arrayContaining([10, 220, 410]));
  });

  it('a section the service also refuses ends the read, keeping the earlier findings for a later try', async () => {
    const { k, findings, log } = oversized((section) => section === '191-390');
    await sweep(k);
    expect(raisedTitles(findings).length).toBeGreaterThan(0);
    expect(log.filter((line) => line.read)).toHaveLength(0);
    expect(log.filter((line) => line.tried)).toHaveLength(1);
  });

  it('a section that is not a report does not decide for the others', async () => {
    const { k, findings, log } = oversized(() => false, NAME, (s) => s === '1-200' ? { report: false } : undefined);
    await sweep(k);
    expect(raisedTitles(findings).length).toBeGreaterThan(0);
    // the first section is no report, so two sections were read as one
    expect(log.flatMap((line) => line.read ? [line.read.sections] : [])).toEqual([2]);
  });
});

describe('#49 a section\'s citations are counted back into the whole report', () => {
  const section = { from: 191, to: 390 };
  const fitted: unknown[] = [];
  const whole = {
    dealId: 'd1', send: async () => null,
    fit: async (text: string, cited: { page?: unknown }[] | undefined) => {
      fitted.push(...(cited ?? []).map((c) => c.page));
      return { text, sources: [], invalid: [] };
    },
  } as never;

  it('a single citation, not in a list, is counted like any other', async () => {
    fitted.length = 0;
    await sectionKit(whole, section).fit('t', { doc: 'd', page: 30 } as never, [] as never);
    expect(fitted).toEqual([220]);
  });

  it('a page outside the section is not a page of the whole report', async () => {
    fitted.length = 0;
    await sectionKit(whole, section).fit('t', [{ page: 0 }, { page: 201 }, { page: '5-250' }] as never, [] as never);
    expect(fitted).toEqual([undefined, undefined, undefined]);
  });
});
