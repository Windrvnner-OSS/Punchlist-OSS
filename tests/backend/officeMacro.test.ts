// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';
import { partText, readZip, setPart, writeZip } from '../../src/backend/zipParts';
import { put, tmp } from './docsKit';
import { hasOffice, soffice } from './officePrerequisites';
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { MACRO } from '../../src/backend/officeMacro';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

it('serializes literal quotes, comparisons and concatenation in the macro XML', () => {
  expect(MACRO).toContain('touched = (gType &lt;&gt; &quot;&quot;)');
  expect(MACRO).toContain('tin.setInputStream(sfa.openFileRead(userUrl &amp; &quot;/punchlist-job.txt&quot;))');
});

it.skipIf(!hasOffice)('keeps the displayed field in both versions of a changed passage', async () => {
  const dir = tmp();
  const original = fs.readFileSync(path.join(__dirname, 'fixtures', 'Tracked.docx'));
  const parts = readZip(original);
  const main = 'word/document.xml';
  const field = '<w:fldSimple w:instr="SEQ Exhibit"><w:r><w:t>1</w:t></w:r></w:fldSimple>';
  const body = partText(parts, main)!.replace(
    ' from financial close.</w:t></w:r>', ' from Exhibit </w:t></w:r>' + field,
  );
  setPart(parts, main, body);
  const file = put(dir, 'TrackedField.docx', writeZip(parts));
  const convert = libreOfficeConverter({ soffice, profile: path.join(dir, 'lo') });
  const list = await convert.changes!(file);
  expect(list.passages).toContainEqual(expect.objectContaining({
    before: 'The lock-up ratio is 1.10x from Exhibit 1',
    after: 'The lock-up ratio is 1.15x from Exhibit 1',
  }));
}, processTimeout);
