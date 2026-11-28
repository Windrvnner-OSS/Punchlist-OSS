// @vitest-environment node
import { expect, it } from 'vitest';
import { control } from '../../src/control';
import type { AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { ask, doc, nth, setup, val, type Call } from './reviewKit';

function readPermits(records: DocRecord[], wanted?: AiDocs['wanted'], more: {
  compactAt?: number; width?: number; reply?: (call: Call) => object | string;
} = {}) {
  const turns: Call[] = [];
  const batches: Call[] = [];
  const { compactAt = 40_000, width = 8, reply = () => ({ text: '', sources: [] }) } = more;
  const s = setup((call) => {
    if (call.system?.includes('You work in turns')) {
      turns.push(call);
      return turns.length === 1 ? { tool: 'folder', folder: 'Permits', lookFor: 'permit expiry' }
        : { text: 'The folder read is complete for the files available.', sources: [] };
    }
    if (call.prompt.includes('which is being read a batch at a time')) {
      batches.push(call);
      return reply(call);
    }
    return { text: '', sources: [] };
  }, { d1: records }, { wanted, compactAt, folderDocs: records.length, width, library: [] });
  s.svc.tokensPerChar = 0;
  return { ...s, turns, batches, room: compactAt * control.limits.charsPerToken / 2 };
}

it.each([false, true])('fits the result for a 2,000-document folder with available evidence: %s', async (mixed) => {
  const sites = [
    'Alder Ridge', 'Beacon Fell', 'Brookmere', 'Cedar Bluff', 'Clifton Heath', 'Dunwich Moor', 'Elmgate',
    'Fairhaven', 'Gannet Bay', 'Hawthorn Point', 'Ivy Downs', 'Juniper Hill', 'Kestrel Vale', 'Longwater',
    'Maple Ford', 'Northfield', 'Oakmere', 'Pine Rigg', 'Quarry Bank', 'Redcliff',
  ];
  const facilities = ['Battery Yard', 'Substation', 'Access Road', 'Transmission Spur', 'Water Treatment',
    'Control Building', 'Switchyard', 'Laydown Area', 'Operations Center', 'Grid Connection'];
  const kinds = ['Flood Risk Review', 'Stormwater Approval', 'Environmental Statement', 'Construction Consent',
    'Grid Access Permit', 'Habitat Assessment', 'Building Certificate', 'Archaeology Opinion',
    'Public Consultation Record', 'Planning Determination'];
  const folder = 'Permits/Planning Authorisations/Validated Environmental Assessments/Local Planning Rulings';
  const names = sites.flatMap((site) => facilities.flatMap((facility) => kinds.map((kind) =>
    `${site} ${facility} - ${kind}.pdf`,
  )));
  const records = names.map((name, index) => doc(index + 1, name, { rel: `${folder}/${name}` }));
  const quote = 'The approval remains in force for twelve months after issue.';
  const wanted: AiDocs['wanted'] = async (_, [first]) => records.filter((record) => mixed && record.docId === first)
    .map((record) => ({ docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name) }));
  const s = readPermits(records, wanted, {
    compactAt: 800,
    reply: (call) => ({ text: `${quote} [1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] }),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    const read = mixed ? 250 : 0;
    expect(result.research?.read).toEqual({ docs: read, of: 2000 });
    expect(s.batches).toHaveLength(read);
    const prompt = s.turns[1].prompt;
    const report = prompt.split(/\n\n(?:Documents opened since|This is turn)/)[0];
    if (mixed) {
      expect(report).toContain(quote);
      expect(report).toMatch(/doc_\d{24} p\. 2/);
      const displayed = report.match(/^Documents \d+–\d+:/gm)?.length ?? 0;
      const beyond = Number(/(\d+) more batches found passages/.exec(report)?.[1] ?? 0);
      expect(displayed + beyond).toBe(read);
    }
    expect(report.length).toBeLessThanOrEqual(s.room);
    expect(prompt.length).toBeLessThanOrEqual(s.room * 2);
    expect(report.match(/\d+ unavailable files\./g)).toEqual([`${2000 - read} unavailable files.`]);
  } finally {
    await s.ai.close();
  }
});

it('keeps the unavailable pair visible if the folder helper fails to read another file', async () => {
  const clean = doc(1, 'Credit Agreement.pdf', { rel: 'Permits/Credit Agreement.pdf' });
  const blackline = doc(2, 'Credit Agreement (blackline).pdf', { rel: 'Permits/Credit Agreement (blackline).pdf' });
  const other = doc(3, 'Environmental Permit.pdf', { rel: 'Permits/Environmental Permit.pdf' });
  const s = readPermits([clean, blackline, other], async (_, ids) => ids.includes(other.docId)
    ? [{ docId: other.docId, name: other.name, read: () => new TextEncoder().encode(other.name) }]
    : [], { reply: () => 'unparseable helper reply' });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(s.batches.length).toBeGreaterThan(0);
    expect(s.batches.every(({ files }) => files.length === 1)).toBe(true);
    expect(s.turns[1].prompt).toContain('the reply on them could not be read');
    expect(s.turns[1].prompt).toContain(`- ${clean.docId} (vdr/Permits/${clean.name})`);
    expect(s.turns[1].prompt).toContain(`- ${blackline.docId} (vdr/Permits/${blackline.name})`);
    expect(result.research?.read).toEqual({ docs: 0, of: 3 });
  } finally {
    await s.ai.close();
  }
});

it('keeps the unavailable count when useful passages fill the folder result', async () => {
  const permits = ['Flood Risk Review', 'Stormwater Approval', 'Environmental Statement', 'Construction Consent',
    'Grid Access Permit', 'Habitat Assessment', 'Building Certificate', 'Archaeology Opinion',
    'Public Consultation Record', 'Planning Determination'];
  const sites = ['Alder Ridge', 'Elmgate', 'Cedar Bluff', 'Hawthorn Point', 'Longwater'];
  const names = permits.flatMap((kind) => sites.map((site) => `${site} - ${kind}.pdf`));
  const records = names.map((name, index) => doc(index + 1, name, { rel: `Permits/${name}` }));
  const missing = records.at(-1)!;
  const quote = 'The approval remains in force for twelve months after issue.';
  const s = readPermits(records, async (_, ids) => records.filter((r) => r !== missing && ids.includes(r.docId))
    .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })), {
    compactAt: 800,
    width: 1,
    reply: (call) => ({ text: `${quote} [1]`, sources: [{ doc: nth(call, 1), page: 2, quote }] }),
  });
  try {
    const result = val(await s.ai.answer(ask('Anything to add?')));
    expect(result.research?.read).toEqual({ docs: 49, of: 50 });
    expect(s.turns[1].prompt).toContain('1 unavailable file. Ask to read that folder again.');
    expect(s.turns[1].prompt).toContain('passages');
  } finally {
    await s.ai.close();
  }
});

it('keeps a shared clean draft quiet when no concurrent folder batch cites it', async () => {
  const clean = doc(1, 'Credit Agreement.pdf', { rel: 'Finance/Credit Agreement.pdf' });
  const comparisons = ['Lender', 'Borrower', 'Execution'].map((stage, index) => {
    const name = `Credit Agreement (${stage} blackline).pdf`;
    return doc(index + 2, name, {
      rel: `Permits/${name}`,
      cover: 'Comparison of Other Agreement.pdf and Credit Agreement.pdf. 12 insertions and 3 deletions.',
    });
  });
  const s = readPermits([clean, ...comparisons], undefined, { width: 2 });
  try {
    val(await s.ai.answer(ask('Anything to add?')));
    expect(s.batches).toHaveLength(3);
    expect(s.batches.every((call) => call.files.length === 2)).toBe(true);
    expect(s.turns[1].prompt).not.toContain(clean.docId);
  } finally {
    await s.ai.close();
  }
});
