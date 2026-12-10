// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isBlackline, cleanDrafts, type BlacklineCandidates, type BlacklineDoc } from '../../src/backend/blacklines';
import type { LinkRead } from '../../src/backend/familyLinks';
import { familyLinkId } from '../../src/domain/familyLink';

const doc = (docId: string, rel: string, extra: Partial<BlacklineDoc> = {}): BlacklineDoc => ({ docId, name: rel.split('/').pop()!, folder: '/x/VDR', rel, ...extra });

describe('blacklines', () => {
  it('knows one by its name, as a PDF only, whatever the tool calls it', () => {
    expect(['SPA (blackline).pdf', 'SPA - Redline v3 v v2.pdf', 'SPA_blacklined.pdf', 'Lease red-line.pdf'].map((name) => isBlackline({ name }))).toEqual([true, true, true, true]);
    expect(['SPA.pdf', 'SPA (blackline).docx', 'Parcel A lease.pdf', 'Marketing plan.pdf', 'Peer comparison.pdf'].map((name) => isBlackline({ name }))).toEqual([false, false, false, false, false]);
  });
  it('takes a weaker word (comparison, compared, marked) as a blackline only with its clean draft beside it by name; otherwise it is an ordinary document', () => {
    const m = cleanDrafts([
      doc('fac', 'Legal/Credit agreement comparison.pdf'), doc('fa', 'Legal/Credit agreement.pdf'), doc('epc', 'Legal/EPC marked-up.pdf'), doc('e', 'Legal/EPC.docx'),
      doc('val', 'Finance/Valuation comparison.pdf'), doc('peer', 'Finance/Peer comparison.pdf'), doc('site', 'Tech/Site plan marked.pdf'), doc('rates', 'Finance/Compared rates.pdf'),
      doc('valrl', 'Finance/Valuation comparison (redline).pdf'),                                         // a blackline of a report whose name has "comparison"
    ]);
    expect(Object.fromEntries(m)).toEqual({ fac: 'fa', epc: 'e', valrl: 'val' });
  });
  it('takes "A vs B" of two drafts of one name as a blackline, considering each named draft', () => {
    const m = cleanDrafts([
      doc('vs', 'Legal/Credit Agreement v4 vs Credit Agreement v3.pdf'), doc('v4', 'Legal/Credit Agreement v4.docx'),
      // Both drafts are candidates.
      doc('both', 'Legal/EPC execution vs EPC draft.pdf'),
      doc('ex', 'Legal/EPC execution.docx'), doc('dr', 'Legal/EPC draft.docx'),
      // Only one candidate is present.
      doc('old', 'Deal/SPA v4 vs SPA v3.pdf'), doc('s3', 'Deal/SPA v3.docx'),
      // two names, not two drafts: an ordinary document
      doc('case', 'Legal/Doe vs Roe judgment.pdf'), doc('sm', 'Legal/Doe.pdf'),
      doc('lt', 'Leases/Landlord vs Tenant dispute summary.pdf'), doc('ll', 'Leases/Landlord.pdf'),
      doc('us', 'Tax/Tax_Model_v2_vs_Tax_Model_v1.pdf'), doc('tm', 'Tax/Tax Model v2.xlsx'),                    // underscores for spaces
      doc('none', 'Leases/Lease v2 vs Lease v1.pdf'),                                                       // no draft of either name: an ordinary document
    ]);
    expect(Object.fromEntries(m)).toEqual({ vs: 'v4', both: false, old: 's3', us: 'tm' });
  });
  it('keeps both named drafts when a versus blackline also says comparison', () => {
    const counterparties = Array.from({ length: 120 }, (_, index) => [1, 2].map((version) =>
      doc(`family-${index}-${version}`, `Portfolio/Facility ${index} v${version}.pdf`))).flat();
    const room = Array.from({ length: 1_760 }, (_, index) => doc(`doc-${index}`, `Index/Parcel ${index}.pdf`));
    const line = doc('mixed', 'Legal/Facility Agreement v2 vs Facility Agreement v1 comparison.pdf');
    const older = doc('v1', 'Legal/Facility Agreement v1.docx');
    const updated = doc('v2', 'Legal/Facility Agreement v2.docx');
    const dealId = 'd_00000000000000000000000000';
    const at = '2026-01-01T00:00:00.000Z';
    const links = counterparties.slice(0, 150).map<LinkRead>(({ docId }) => ({
      inConflict: false,
      link: {
        id: familyLinkId(dealId, docId), dealId, docId, mode: 'auto', family: null, current: false,
        rev: 1, createdAt: at, updatedAt: at,
      },
    }));
    const candidates: BlacklineCandidates = new Map();
    const paired = cleanDrafts([line, older, updated, ...counterparties, ...room], links, candidates);
    expect(paired.get(line.docId)).toBe(false);
    const draftIds = candidates.get(line.docId)?.flatMap(({ drafts }) => drafts.map(({ docId }) => docId));
    expect(draftIds).toHaveLength(2);
    expect(new Set(draftIds)).toEqual(new Set([older.docId, updated.docId]));
  });
  it('compares the first index word of "A vs B", so a number or a short token in it counts (#1224)', () => {
    const m = cleanDrafts([
      doc('q', 'Tax/Q3 Report vs Q2 Report.pdf'), doc('q3', 'Tax/Q3 Report.docx'), // two periods, not two drafts
      // the next two passed before the change too: they pin that a short or numeric first word still pairs
      doc('om', 'Tech/O&M Manual v2 vs O&M Manual v1.pdf'), doc('omm', 'Tech/O&M Manual v2.docx'),
      doc('n', 'Deal/2024 Budget v2 vs 2024 Budget v1.pdf'), doc('nb', 'Deal/2024 Budget v2.xlsx'),
    ]);
    expect(Object.fromEntries(m)).toEqual({ om: 'omm', n: 'nb' });
  });
  it('leaves filler words and plural endings out of the first-word compare, as the index does (#1224)', () => {
    const m = cleanDrafts([
      doc('f', 'Legal/The Plan vs Our Plan.pdf'), doc('tp', 'Legal/The Plan.docx'), // "the" and "our" are filler
      doc('p', 'Legal/Reports vs Report v1.pdf'), doc('rs', 'Legal/Reports.docx'), // a plural and its singular
    ]);
    expect(Object.fromEntries(m)).toEqual({ f: 'tp', p: 'rs' });
  });
  it('does not pair two names that have no index word at all (#1224)', () => {
    const m = cleanDrafts([doc('x', 'Legal/It vs The.pdf'), doc('it', 'Legal/It.docx')]);
    expect(Object.fromEntries(m)).toEqual({});
  });
  it('takes "X Redline to Y" as a blackline of X', () => {
    const m = cleanDrafts([
      doc('a', 'Deal/Project Bellows SPA Redline to Project Bellows SPA v1.pdf'), doc('pa', 'Deal/Project Bellows SPA.docx'),
      doc('b', 'Legal/SPA v3 Redline to SPA v2.pdf'), doc('s3', 'Legal/SPA v3.docx'), doc('s2', 'Legal/SPA v2.docx'),
      doc('c', 'Leases/Agreement to Lease redline.pdf'), doc('al', 'Leases/Agreement to Lease.docx'),
      // "to" in a title splits nothing: no clean draft, so it stands alone
      doc('ex', 'Legal/Exhibit A to SPA redline.pdf'), doc('xa', 'Legal/Exhibit A.pdf'),
    ]);
    expect(Object.fromEntries(m)).toEqual({ a: 'pa', b: 's3', c: 'al', ex: false });
  });
  it('pairs an exact nearby draft and keeps a family without a chosen draft as candidates', () => {
    const m = cleanDrafts([
      doc('nm', 'Finance/Credit agreement (blackline).pdf'), doc('fa', 'Finance/Credit agreement.pdf'), doc('fa2', 'Other/Credit agreement.pdf'),
      doc('ts', 'Legal/Term sheet (signed) blackline.pdf'), doc('t', 'Legal/Term sheet (signed).pdf'),
      doc('fam', 'EPC/EPC contract - redline.pdf'),
      doc('e1', 'EPC/Drafts/2026-03-01/EPC contract.docx'), doc('e2', 'EPC/Drafts/2026-04-15/EPC contract.docx'),
    ]);
    expect(Object.fromEntries(m)).toEqual({ nm: 'fa', ts: 't', fam: false });
  });
  it('leaves the family fallback unclear when a same-name undated sibling remains plausible', () => {
    const docs = [
      doc('march', 'Drafts/2026-03-01/PPA.docx', { relations: { same: ['april'], reason: 'Revision' } }),
      doc('april', 'Drafts/2026-04-15/PPA.docx'),
      doc('b', 'Legal/PPA blackline.pdf'),
    ];
    expect(cleanDrafts(docs).get('b')).toBe(false);
    docs.push(doc('sponsor', 'Drafts/From Sponsor/PPA.docx'));
    expect(cleanDrafts(docs).get('b')).toBeNull();
  });
  it('leaves the clean draft unclear when it matches two families', () => {
    const m = cleanDrafts([
      doc('b3', 'Legal/Lease (redline).pdf'),
      doc('l1', 'One/Drafts/2026-01-01/Lease.pdf', { relations: { same: ['l2'], reason: 'Revision' } }),
      doc('l2', 'One/Drafts/2026-02-01/Lease.pdf'),
      doc('l3', 'Two/Drafts/2026-01-01/Lease.pdf', { relations: { same: ['l4'], reason: 'Revision' } }),
      doc('l4', 'Two/Drafts/2026-02-01/Lease.pdf'),
    ]);
    expect(Object.fromEntries(m)).toEqual({ b3: null });
  });
  it('leaves the clean draft unclear when it matches two families, whichever one has a chosen current draft', () => {
    const dealId = 'd_00000000000000000000000000';
    const at = '2026-01-01T00:00:00.000Z';
    const chosen = (docId: string): LinkRead => ({
      inConflict: false,
      link: { id: familyLinkId(dealId, docId), rev: 1, createdAt: at, updatedAt: at, dealId, docId,
        mode: 'auto', family: null, current: true },
    });
    const docs = [
      doc('b3', 'Legal/Lease redline.pdf'),
      doc('l1', 'One/Lease v1.pdf', { relations: { same: ['l2'], reason: 'Revision' } }),
      doc('l2', 'One/Lease v2.pdf'),
      doc('l3', 'Two/Lease v1.pdf', { relations: { same: ['l4'], reason: 'Revision' } }),
      doc('l4', 'Two/Lease v2.pdf'),
    ];
    expect(cleanDrafts(docs).get('b3')).toBeNull();
    expect(cleanDrafts(docs, [chosen('l2')]).get('b3')).toBeNull();
  });
  it('still matches a blackline by the drafts base name after its versioned drafts are linked', () => {
    const dealId = 'd_00000000000000000000000000';
    const at = '2026-01-01T00:00:00.000Z';
    const linked = (docId: string, current: boolean): LinkRead => ({
      inConflict: false,
      link: { id: familyLinkId(dealId, docId), rev: 1, createdAt: at, updatedAt: at, dealId, docId,
        mode: 'linked', family: 'l1', current },
    });
    const docs = [
      doc('b', 'Legal/Lease redline.pdf'), doc('l1', 'Legal/Lease v1.pdf'), doc('l2', 'Legal/Lease v2.pdf'),
    ];
    expect(cleanDrafts(docs, [linked('l1', false), linked('l2', true)]).get('b')).toBe('l2');
    const candidates: BlacklineCandidates = new Map();
    expect(cleanDrafts(docs, [linked('l1', false), linked('l2', false)], candidates).get('b')).toBe(false);
    expect(candidates.get('b')?.[0].drafts.map(({ docId }) => docId).sort()).toEqual(['l1', 'l2']);
  });
  it('keeps a weak-word document ordinary when it is not beside the family, though a current draft is chosen', () => {
    const dealId = 'd_00000000000000000000000000';
    const at = '2026-01-01T00:00:00.000Z';
    const chosen: LinkRead = {
      inConflict: false,
      link: { id: familyLinkId(dealId, 'l2'), rev: 1, createdAt: at, updatedAt: at, dealId, docId: 'l2',
        mode: 'auto', family: null, current: true },
    };
    const docs = [
      doc('study', 'Studies/Lease comparison.pdf'), doc('l1', 'Legal/Lease v1.pdf'), doc('l2', 'Legal/Lease v2.pdf'),
    ];
    expect(cleanDrafts(docs, [chosen]).has('study')).toBe(false);
  });
  it('stands alone when its name finds no clean draft', () => {
    const m = cleanDrafts([
      doc('a1', 'Legal/Side letter blackline.pdf'), doc('x', 'Legal/Lease.pdf'),
      // its name, in another folder only
      doc('b2', 'Legal/Side letter blackline.pdf'), doc('sl', 'Other/Side letter.pdf'),
      doc('w', 'Finance/Valuation comparison.pdf'),                                                     // a weak word alone is no blackline, so it never stands alone
    ]);
    expect(Object.fromEntries(m)).toEqual({ a1: false, b2: false });
  });
  it('stands alone beside a file sharing only part of its name', () => {
    const m = cleanDrafts([
      doc('r1', 'Legal/Credit Agreement - Redline v3 to v2.pdf'), doc('ca', 'Legal/Credit Agreement v3.docx'),
      doc('r2', 'Deal/Blackline - SPA v3 against SPA v2.pdf'), doc('r3', 'Deal/SPA_redline_2026-03-01.pdf'), doc('r4', 'Deal/SPA blackline.pdf'), doc('sx', 'Deal/SPA (execution version).docx'),
    ]);
    expect(Object.fromEntries(m)).toEqual({ r1: false, r2: false, r3: false, r4: false });
  });
});
