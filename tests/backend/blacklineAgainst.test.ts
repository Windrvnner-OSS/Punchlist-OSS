// @vitest-environment node
// What a blackline was compared against (docs/blackline-provenance-design.md), from names and paths as written
import { fieldReads } from '../adapters/fieldReads';
import { describe, it, expect } from 'vitest';
import { cleanDrafts, againstOf, type BlacklineDoc } from '../../src/backend/blacklines';

const doc = (docId: string, rel: string, extra: Partial<BlacklineDoc> = {}): BlacklineDoc => ({ docId, name: rel.split('/').pop()!, folder: '/n/Relecloud VDR', rel, ...extra });
const kinds = (docs: BlacklineDoc[]) => { const pairs = cleanDrafts(docs); return { pairs: Object.fromEntries(pairs), against: Object.fromEntries(againstOf(docs, pairs)) }; };

describe('what a blackline was compared against', () => {
  it('a document in a Precedents folder is ordinary: a clean draft and a blackline original like any other', () => {
    const docs = [doc('p', 'Precedents/PPA.docx'), doc('r', 'Precedents/PPA redline to PPA.pdf')];
    const { pairs, against } = kinds(docs);
    expect(pairs).toEqual({ r: 'p' });
    expect(against).toEqual({ r: 'own' });
  });

  it('tells this deal\'s own blacklines by what they were compared against', () => {
    const { pairs, against } = kinds([
      doc('r', '03 Legal/SPA v3 Redline to SPA v2.pdf'), doc('s3', '03 Legal/SPA v3.docx'), doc('s2', '03 Legal/SPA v2.docx'),
      doc('vs', '03 Legal/Project Datum SPA v4 vs Project Datum SPA v3.pdf'), doc('a4', '03 Legal/Project Datum SPA v4.docx'),
      doc('fb', 'Drafts/2026-04-15/Credit Agreement redline.pdf'),
      doc('f1', 'Drafts/2026-03-01/Credit Agreement.docx'), doc('f2', 'Drafts/2026-04-15/Credit Agreement.docx'),
    ]);
    expect(pairs).toMatchObject({ r: 's3', vs: 'a4', fb: 'f2' });
    expect(against).toEqual({ r: 'own', vs: 'own', fb: 'unknown' });
  });

  it('reads "executed" as no part of a name, and every other status word as part of it', () => {
    const { against } = kinds([
      doc('e', '03 Legal/LTSA Redline to LTSA executed.pdf'), doc('l', '03 Legal/LTSA.docx'),
      doc('s', '04 Finance/CA Redline to CA signed.pdf'), doc('c', '04 Finance/CA.docx'),
    ]);
    expect(against).toEqual({ e: 'own', s: 'unknown' });
  });

  it('does not know when it cannot be told, and never calls that own', () => {
    const { against } = kinds([
      doc('n', '03 Legal/PPA redline.pdf'), doc('p', '03 Legal/PPA.docx'),
      doc('alone', '06 Permits/Interconnection blackline.pdf'),
    ]);
    expect(against).toEqual({ n: 'unknown', alone: 'unknown' });
  });

  it('leaves ordinary documents alone', () => {
    const { pairs } = kinds([
      doc('b', '04 Finance/Budget vs Actual Q3.pdf'), doc('bu', '04 Finance/Budget.xlsx'),
      doc('lt', 'Leases/Landlord vs Tenant dispute summary.pdf'), doc('ll', 'Leases/Landlord.pdf'),
      doc('g', '03 Legal/Gas Transportation Precedent Agreement.pdf'), doc('cp', '04 Finance/Conditions Precedent Checklist.xlsx'),
    ]);
    expect(pairs).toEqual({});
  });

  it('works out the provenance of 150 blacklines in a 2,000-document room', () => {
    const docs: BlacklineDoc[] = []; const kinds2 = ['PPA', 'EPC Contract', 'Credit Agreement', 'LTSA', 'O&M Agreement', 'Interconnection Agreement', 'Ground Lease', 'Security Agreement'];
    for (let i = 0; i < 1850; i++) docs.push(doc(`d${i}`, `0${(i % 9) + 1} Folder ${i % 40}/${kinds2[i % kinds2.length]} ${['Schedule', 'Exhibit', 'Notice', 'Certificate'][i % 4]} ${i} v${(i % 5) + 1}.docx`));
    for (let i = 0; i < 150; i++) docs.push(doc(`b${i}`, `0${(i % 9) + 1} Folder ${i % 40}/${kinds2[i % kinds2.length]} Notice ${i} v3 Redline to ${kinds2[i % kinds2.length]} Notice ${i} v2.pdf`));
    const namesRead = fieldReads(docs, 'name');
    const pairs = cleanDrafts(docs);
    const against = againstOf(docs, pairs);
    expect(pairs.size).toBe(150);
    expect(against.size).toBe(150);
    expect(namesRead()).toBeLessThanOrEqual(12_774);
  });
});
