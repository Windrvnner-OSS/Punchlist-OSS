import { revisions } from './comparisonFixture';
import { stripMarkers } from '../../src/domain/cite';
import { citedFixtureReply } from './citationModel';
// What the advisor-report tests share: the Relecloud room as the document service lists it, the issues a stand-in
// advisor raises in each report, the stand-in models' replies, and a kit over memory for the reports sweep.
import type { ReportKit, ReportLine, Issue, Known } from '../../src/backend/reports';
import type { DocRecord } from '../../src/backend/documents';
import type { Sent, Cited } from '../../src/backend/agent';
import type { Unusable } from '../../src/backend/agentKit';
import { paths } from './fixtures/relecloudRoom';
import { fromStoreName } from '../../src/backend/storeKeeper';
import { itemsIn, recordsIn, OK, setup, type Call } from './reviewKit';

/** the Relecloud room as the document service lists it: the room's own folder, then the path inside it */
export const room = (): DocRecord[] =>
  paths.map((p, i) => ({
    docId: `doc_${String(i + 1).padStart(24, '0')}`,
    hash: 'h',
    name: p.split('/').pop()!,
    folder: 'C:/Deals/Relecloud VDR',
    rel: p.split('/').slice(1).join('/'),
    size: 1,
    pages: 80,
  }));
export const where = (r: DocRecord) => `Relecloud VDR/${r.rel}`;

/**
 * what a stand-in advisor raises in each report, by file name: issues of a realistic deal, enough of them to take
 * several pages
 */
export const ISSUES: Record<string, string[]> = {
  'Independent Engineer Report.pdf': Array.from(
    { length: 60 },
    (_, i) =>
      [
        'Inverter warranty shorter than the debt tenor',
        'Module degradation above the base case assumption',
        'Substation completion behind the EPC schedule',
        'O&M budget omits inverter replacement',
        'Liquidated damages cap below lost revenue',
      ][i % 5] + (i >= 5 ? ` (point ${i + 1})` : ''),
  ),
  'Phase I Environmental Site Assessment.pdf': [
    'Stormwater permit for the laydown area has expired',
    'Recognized environmental condition at the former fuel tank',
  ],
  'Legal Due Diligence Report.pdf': [
    'Two lease parcels lack recorded memoranda',
    'PPA assignment needs offtaker consent not yet given',
    'Pending litigation on the access road easement',
  ],
  'Insurance Consultant Report.pdf': ['Business interruption cover is 6 months, lenders require 12'],
  'Tax Opinion.pdf': ['ITC basis may be challenged for interconnection costs'],
};
/** a scope note, as advisors write them: never a finding */
export const SCOPE = 'This review was done from the desk, so the soil quality could not be checked';

/** the id a prompt shows the report by (#1162) */
export const reportId = (prompt: string) => /^(doc_\w+): /m.exec(prompt)?.[1] ?? 'doc_?';
/**
 * the stand-in fast model sorting paths: an advisor's report, study or assessment is one; a memo or opinion it cannot
 * tell from the path
 */
export function sortReply(prompt: string) {
  const rows = [...prompt.matchAll(/^(doc_\w+): (.*)$/gm)].map((m) => ({ n: m[1], path: m[2] }));
  const reports = rows
    .filter(
      (r) =>
        /(Report|Assessment|Study|Survey|Audit|Appraisal|ESA)\.pdf$/.test(r.path) &&
        !/Monthly|Operating|Title Report/.test(r.path),
    )
    .map((r) => r.n);
  const unsure = rows.filter((r) => /\b(Opinion|Memo)\b[^/]*\.pdf$/.test(r.path)).map((r) => r.n);
  return { reports, unsure };
}
/**
 * the stand-in standard model reading a report: all its issues in one reply, an issue a listed finding has as
 * {"covered"}
 */
export function readReply(prompt: string, name: string, issues = ISSUES[name] ?? []) {
  // the deal's findings, each by its id (#1162)
  const listed = prompt.split('These findings are already on the deal.')[1]?.split('\nAn issue an open finding')[0];
  const known = recordsIn(listed ?? '').map((r) => ({
    f: r.tag,
    // the record is the title, then an open finding's words on the lines after it
    title: r.text.split('\n')[0].replace(/ \((?:closed|deleted)\)$/, ''),
  }));
  const earlier = [...prompt.matchAll(/^E(\d+): (.*)$/gm)].map((m) => ({ e: `E${m[1]}`, title: m[2] }));
  const fresh = issues.filter((t) => !earlier.some((e) => e.title === t));
  return {
    advisor: 'the advisor',
    dropped: earlier.filter((e) => !issues.includes(e.title)).map((e) => e.e),
    issues: fresh
      .map((t, i) => {
        const k = known.find((x) => x.title === t);
        return k
          ? { covered: k.f, sources: [{ doc: reportId(prompt), page: 30 + i, quote: t }] }
          : {
              title: t,
              workstream: 'Technical',
              body: [[{ sentence: `The advisor raises that ${t.toLowerCase()}.`, cites: [1] }]],
              next: 'Ask the sponsor to address it.',
              sources: [{ doc: reportId(prompt), page: 10 + (i % 60), quote: t }],
            };
      })
      .concat(
        earlier
          .filter((e) => issues.includes(e.title))
          .map((e, n) => ({ still: e.e, sources: [{ doc: reportId(prompt), page: 1 + n, quote: e.title }] }) as never),
      ),
  };
}

/** finding ids are made one after another, across kits, as the app's are unique */
let made = 0;

/** a kit over memory: the check log, the findings and the calls, with the stand-in models answering */
export function kit(
  docs: DocRecord[],
  o: {
    earlier?: Map<string, string[]>;
    answer?: (k: { kind: string; prompt: string; name: string; n: number }) => unknown;
    elsewhere?: Set<string>;
    log?: ReportLine[];
    findings?: Map<string, Known & { issue?: Issue }>;
    citeFails?: boolean;
    room?: string[];
  } = {},
) {
  const log: ReportLine[] = o.log ?? [];
  const findings = o.findings ?? new Map<string, Known & { issue?: Issue }>();
  const calls: { kind: string; prompt: string; name: string; unusable?: Unusable }[] = [];
  const shownTo: (readonly string[] | undefined)[] = [];
  const marks: { id: string; why: string }[] = [];
  const cites: { id: string; locs: string[] }[] = [];
  const held = new Set<string>();
  const refused: { reply: string; said: boolean | string; model: string }[] = [];
  const byFile = new Map(docs.map((r) => [`file:${r.docId}`, r]));
  const k: ReportKit = {
    dealId: 'd1',
    docs,
    room: o.room ?? docs.map(where),
    earlier: o.earlier ?? new Map(),
    where,
    models: { fast: 'fast', standard: 'standard' },
    system: 'rules',
    workstreams: ['Legal', 'Technical'],
    workstreamOf: (w) => (typeof w === 'string' ? w : ''),
    lines: async () => log.slice(),
    say: async (l) => {
      log.push(l);
    },
    // as the app's claims are: only another PC's claim keeps this one out
    claim: async (keys) => {
      const free = keys.filter((x) => !o.elsewhere?.has(x));
      for (const x of free) held.add(x);
      return free;
    },
    release: async (keys) => {
      for (const x of keys) held.delete(x);
    },
    unusable: (_sent, _keys, shown) => {
      shownTo.push(shown);
      return () => false;
    },
    ask: async (input) => {
      const name = input.files?.length ? byFile.get(input.files[0])!.name : '';
      calls.push({ kind: input.kind, prompt: input.prompt, name, unusable: input.unusable });
      const custom = o.answer?.({ kind: input.kind, prompt: input.prompt, name, n: calls.length });
      if (custom !== undefined) {
        if (custom instanceof Error) throw custom;
        return custom && citedFixtureReply(custom as Record<string, unknown>, input.prompt);
      }
      if (input.kind === 'reportSort') return sortReply(input.prompt);
      if (input.kind === 'reportLook') return { report: /Tax Opinion/.test(name) };
      return readReply(input.prompt, name);
    },
    send: async (rec) => ({
      files: [`file:${rec.docId}`],
      listing: `${rec.docId}: ${where(rec)} (${rec.pages} pages)`,
      sent: [{ dealId: 'd1', rec }] as Sent[],
      listedHandles: [],
    }),
    fit: async (text, cited: Cited[] | undefined, sent) => ({
      invalid: [],
      text,
      sources: (cited ?? [])
        .filter((c) => c.doc === sent[0].rec.docId && typeof c.page === 'number' && c.page <= (sent[0].rec.pages ?? 0))
        .map((c) => ({
          doc: sent[0].rec.name,
          docId: sent[0].rec.docId,
          loc: `p. ${c.page}`,
          quote: String(c.quote ?? ''),
          ...(c.quote ? { quoteConfirmed: true as const } : {}),
        })),
    }),
    findings: async () => [...findings.values()].map(({ issue, ...f }) => ({
      ...f, ...(issue ? { evidence: { body: issue.body.map(stripMarkers), sources: issue.sources } } : {}),
    })),
    raise: async (id, issue) => {
      if (!findings.has(id)) findings.set(id, { id, title: issue.title, report: issue.report, issue });
      return true;
    },
    mark: async (id, why) => {
      marks.push({ id, why });
    },
    cite: async (id, sources) => {
      if (o.citeFails) return false;
      cites.push({ id, locs: sources.map((x) => x.loc) });
      return true;
    },
    newId: () => `f_${++made}`,
    kept: (reply, said, model) => { refused.push({ reply, said, model }); },
  };
  return { k, log, findings, calls, marks, cites, shownTo, refused };
}
export const raisedTitles = (f: Map<string, Known & { issue?: Issue }>) =>
  [...f.values()].filter((x) => x.issue).map((x) => x.title);
export const all = Object.values(ISSUES).flat();

/**
 * The app's backend on stand-in services, with the reports sweep's calls answered by `reports` (the stand-in service
 * keeps them from the check's script) and kept in `reportCalls`.
 */
export function setupReports(
  script: (c: Call) => unknown,
  recs: Record<string, DocRecord[]>,
  more: Parameters<typeof setup>[2] & { reports: (c: Call) => unknown },
) {
  const { reports, ...rest } = more;
  const s = setup(script, recs, rest);
  const reportCalls: Call[] = [];
  s.svc.reports = (c) => {
    reportCalls.push(c as Call);
    const r = reports(c as Call);
    return typeof r === 'string' ? r : JSON.stringify(r);
  };
  return { ...s, reportCalls };
}

/**
 * the room's reports, two dated drafts of the IE report with a blackline, and a second IE report in a Precedents
 * folder, which is an ordinary folder
 */
export const recs = () => {
  const base = room().filter(
    (d) =>
      d.rel.startsWith('06 Reports/') &&
      !d.rel.includes('/Geotechnical/') &&
      d.name !== 'Independent Engineer Report.pdf',
  );
  const extra = (n: number, rel: string) => ({
    ...base[0],
    docId: `doc_${'f'.repeat(22)}0${n}`,
    name: rel.split('/').pop()!,
    rel,
  });
  const first = extra(1, '06 Reports/IE/2025-01-10/Independent Engineer Report.pdf');
  const second = extra(2, '06 Reports/IE/2025-03-02/Independent Engineer Report.pdf');
  return [
    ...base,
    { ...first, decision: revisions(first.docId, second.docId) },
    second,
    extra(3, '06 Reports/IE/2025-03-02/Independent Engineer Report (blackline).pdf'),
    extra(4, '05 Financing/Precedents/Project Coho Independent Engineer Report.pdf'),
  ];
};
export const script = (c: Call) => {
  if (c.prompt.includes('Which of them are reports by an outside advisor'))
    return c.files.length ? { report: false } : sortReply(c.prompt);
  if (c.prompt.includes('is a report by an outside advisor'))
    return readReply(c.prompt, fromStoreName(c.files[0].name)!.name);
  return { items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) };
};
export const checklist = () => ({
  broad: [{ id: 'x1', text: 'The independent engineer confirms the energy yield' }],
  product: [],
  sector: [],
});
