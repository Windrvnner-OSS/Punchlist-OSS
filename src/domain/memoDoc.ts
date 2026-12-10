/**
 * The deal memo laid out as a document: one OpenDocument text file in a single XML file (flat .fodt), with real
 * paragraph and table styles, which LibreOffice turns into Word and PDF (backend/convert `document`). The look follows
 * the app's own: a serif for headings, a plain sans for the text, color only on a High rating (Medium and Low print in
 * the text color), no text in capitals, on US Letter. Fonts are ones every PC has, since a Word file does not carry its
 * fonts.
 */
import { appendAll } from './appendAll';
import { codePointLabel, unwritableXmlCharacters, visibleControls } from './xmlCharacters';
import { memoColors } from './memoColors';
import type { Memo, MemoPart, Rating } from './memo';

const esc = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hue = memoColors();
// The faint labels and rules are tinted from the memo paper and ink.
/** `ink` laid over `paper` at strength `a` (0 to 1), as a hex color: the memo's rules and faint figures, from the tokens */
const mix = (ink: string, paper: string, a: number) => '#' + [1, 3, 5].map((i) => { const x = parseInt(ink.slice(i, i + 2), 16), y = parseInt(paper.slice(i, i + 2), 16); return Math.round(y + (x - y) * a).toString(16).padStart(2, '0'); }).join('');
const { ink: INK, secondary: INK2, muted: INK3 } = hue;
const LINE = mix(hue.paperInk, hue.paper, 0.18);
const FAINT = mix(hue.paperInk, hue.paper, 0.33);
const RATING_STYLE: Record<Rating, string> = { High: 'RHigh', Medium: 'RMed', Low: 'RLow' };
/** page: US Letter, 0.85in side margins, so the text is 6.8in wide */
const WIDTH = 6.8;

const p = (style: string, inner: string) => `<text:p text:style-name="${style}">${inner}</text:p>`;
const span = (style: string, inner: string) => `<text:span text:style-name="${style}">${inner}</text:span>`;
const rating = (r: Rating | null) => (r ? span(RATING_STYLE[r], r) : '');
const refs = (ns: number[]) => (ns.length ? span('Sup', [...ns].sort((a, b) => a - b).join(', ')) : '');
const detail = (parts: MemoPart[]) => parts.map((x) => esc(x.text) + refs(x.refs)).join('');

/** A table: column widths as shares of the text width, a header row, and rows of cells already written as paragraphs' contents. `num` marks columns aligned right. */
function table(name: string, widths: number[], head: string[], rows: string[][], num: boolean[] = [], bold?: number) {
  const sum = widths.reduce((a, b) => a + b, 0);
  const cols = widths.map((_width, i) => `<table:table-column table:style-name="${name}.${i}"/>`).join('');
  const cell = (inner: string, i: number, style: string) => `<table:table-cell table:style-name="${style}" office:value-type="string">${p(num[i] ? `${style === 'CH' ? 'HeadR' : 'CellR'}` : style === 'CH' ? 'Head' : 'Cell', inner)}</table:table-cell>`;
  const auto = `<style:style style:name="${name}" style:family="table"><style:table-properties style:width="${WIDTH}in" table:align="left" fo:margin-top="2pt" fo:margin-bottom="4pt"/></style:style>`
    + widths.map((w, i) => `<style:style style:name="${name}.${i}" style:family="table-column"><style:table-column-properties style:column-width="${((WIDTH * w) / sum).toFixed(3)}in"/></style:style>`).join('');
  const body = `<table:table table:name="${name}" table:style-name="${name}">${cols}<table:table-header-rows><table:table-row>${head.map((h, i) => cell(esc(h), i, 'CH')).join('')}</table:table-row></table:table-header-rows>`
    + rows.map((r, k) => `<table:table-row>${r.map((c, i) => cell(k === bold ? span('Bold', c) : c, i, 'CC')).join('')}</table:table-row>`).join('') + '</table:table>';
  return { auto, body };
}

const heading = (text: string, style = 'H') =>
  `<text:h text:style-name="${style}" text:outline-level="1">${esc(text)}</text:h>`;

function glanceTable(glance: Memo['glance']) {
  const total = { workstream: 'All', High: 0, Medium: 0, Low: 0, open: 0 };
  for (const row of glance) {
    total.High += row.High;
    total.Medium += row.Medium;
    total.Low += row.Low;
    total.open += row.open;
  }
  const count = (value: number, grade?: Rating) => {
    if (!value) return span('Zero', '0');
    if (grade && grade !== 'Low') return span(RATING_STYLE[grade], String(value));
    return String(value);
  };
  const rows = [...glance, total].map((row) => [
    esc(row.workstream), count(row.High, 'High'), count(row.Medium, 'Medium'), count(row.Low, 'Low'), count(row.open),
  ]);
  return table('Glance', [3, 1, 1, 1, 1.6], ['Workstream', 'High', 'Medium', 'Low', 'Questions open'],
    rows, [false, true, true, true, true], glance.length);
}

function keyRisk(risk: Memo['risks'][number]): string[] {
  const label = span('Sans', rating(risk.rating)) + '<text:tab/>' + esc(risk.title);
  const workstream = '<text:line-break/>' + span('Dim', esc(risk.workstream));
  const paragraphs = risk.paras.map(detail);
  if (risk.open) paragraphs.push(paragraphs.length ? `${paragraphs.pop()} ${esc(risk.open)}` : esc(risk.open));
  return [
    p('RiskHead', label + workstream),
    ...paragraphs.map((text, index) => p(index === paragraphs.length - 1 ? 'RiskLast' : 'RiskBody', text)),
  ];
}

function otherRisk(risk: Memo['minor'][number]): string {
  const label = rating(risk.rating) + '<text:tab/>' + span('Bold', esc(risk.title));
  const workstream = risk.workstream ? ' ' + span('Dim', `· ${esc(risk.workstream)}`) : '';
  const body = risk.detail.length ? '<text:line-break/>' + detail(risk.detail) : '';
  return p('Minor', label + workstream + body);
}

function renderMemoDocument(memo: Memo, aiLabel: string): string {
  const out = [p('Label', 'Deal memo'), heading(memo.deal, 'Title')];
  if (memo.facts.length) out.push(p('Meta', esc(memo.facts.join(' · '))));
  out.push(p('MetaRule', esc([memo.firm, memo.date].filter(Boolean).join(' · '))));
  out.push(heading('Summary'));
  for (const text of memo.summary) out.push(p('Body', esc(text)));
  out.push(p('Body', esc(memo.counts)));

  const glance = memo.glance.length ? glanceTable(memo.glance) : undefined;
  if (glance) out.push(heading('Risk at a glance'), glance.body);

  // The risk write-up starts on a new page, even if there are only smaller risks.
  if (memo.risks.length) {
    out.push(heading('Key risks', 'HBreak'));
    for (const risk of memo.risks) appendAll(out, keyRisk(risk));
  }
  if (memo.minor.length) {
    out.push(heading('Other risks', memo.risks.length ? 'H' : 'HBreak'));
    for (const risk of memo.minor) out.push(otherRisk(risk));
  }
  if (memo.refs.length) {
    out.push(heading('References'));
    for (const [index, ref] of memo.refs.entries()) {
      out.push(p('Ref', `${index + 1}.<text:tab/>${esc(ref)}`));
    }
  }
  out.push(p('Disclaimer', 'Disclaimer: the summary, the risk ratings and the write-ups of the key risks in this memo '
    + `were written by ${esc(aiLabel)} from the deal’s records.`));
  return memoXml(memo.deal, glance?.auto ?? '', out.join('\n'));
}

function memoXml(deal: string, autoStyles: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
<office:meta><dc:title>${esc(`${deal} deal memo`)}</dc:title></office:meta>
<office:font-face-decls><style:font-face style:name="Georgia" svg:font-family="Georgia" style:font-family-generic="roman"/><style:font-face style:name="Arial" svg:font-family="Arial" style:font-family-generic="swiss"/></office:font-face-decls>
<office:styles>
<style:default-style style:family="paragraph"><style:paragraph-properties fo:line-height="128%"/><style:text-properties style:font-name="Arial" fo:font-size="9.5pt" fo:color="${INK}" fo:language="en" fo:country="US"/></style:default-style>
<style:style style:name="Body" style:family="paragraph"><style:paragraph-properties fo:margin-top="0pt" fo:margin-bottom="5pt"/></style:style>
<style:style style:name="Label" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="2pt"/><style:text-properties fo:font-size="8.5pt" fo:font-weight="bold" fo:color="${INK3}"/></style:style>
<style:style style:name="HBreak" style:family="paragraph" style:parent-style-name="H" style:default-outline-level="1"><style:paragraph-properties fo:margin-top="0pt" fo:break-before="page"/></style:style>
<style:style style:name="Title" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="2pt"/><style:text-properties style:font-name="Georgia" fo:font-size="21pt"/></style:style>
<style:style style:name="Meta" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="2pt"/><style:text-properties fo:font-size="8.8pt" fo:color="${INK2}"/></style:style>
<style:style style:name="MetaRule" style:family="paragraph" style:parent-style-name="Meta"><style:paragraph-properties fo:padding-bottom="5pt" fo:border-bottom="1.5pt solid ${INK}" fo:margin-bottom="4pt"/></style:style>
<style:style style:name="H" style:family="paragraph" style:default-outline-level="1"><style:paragraph-properties fo:margin-top="14pt" fo:margin-bottom="5pt" fo:padding-bottom="3pt" fo:border-bottom="0.75pt solid ${LINE}" fo:keep-with-next="always"/><style:text-properties style:font-name="Georgia" fo:font-size="12.5pt" fo:font-weight="normal"/></style:style>
<style:style style:name="RiskHead" style:family="paragraph"><style:paragraph-properties fo:margin-top="7pt" fo:margin-bottom="3pt" fo:margin-left="0.8in" fo:text-indent="-0.8in" fo:keep-with-next="always" fo:keep-together="always"><style:tab-stops><style:tab-stop style:position="0in"/></style:tab-stops></style:paragraph-properties><style:text-properties style:font-name="Georgia" fo:font-size="10.5pt"/></style:style>
<style:style style:name="Minor" style:family="paragraph"><style:paragraph-properties fo:margin-top="0pt" fo:margin-bottom="5pt" fo:margin-left="0.8in" fo:text-indent="-0.8in" fo:keep-together="always"><style:tab-stops><style:tab-stop style:position="0in"/></style:tab-stops></style:paragraph-properties></style:style>
<style:style style:name="RiskBody" style:family="paragraph" style:parent-style-name="Body"><style:paragraph-properties fo:margin-left="0.8in"/></style:style>
<style:style style:name="RiskLast" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.8in" fo:margin-bottom="6pt" fo:padding-bottom="6pt" fo:border-bottom="0.5pt solid ${LINE}"/></style:style>
<style:style style:name="Foot" style:family="paragraph"><style:paragraph-properties fo:margin-top="3pt" fo:margin-bottom="6pt"/><style:text-properties fo:font-size="7.8pt" fo:color="${INK2}"/></style:style>
<style:style style:name="Disclaimer" style:family="paragraph" style:parent-style-name="Foot"><style:paragraph-properties fo:margin-top="16pt"/></style:style>
<style:style style:name="Head" style:family="paragraph"><style:text-properties fo:font-size="8pt" fo:font-weight="bold" fo:color="${INK3}"/></style:style>
<style:style style:name="HeadR" style:family="paragraph" style:parent-style-name="Head"><style:paragraph-properties fo:text-align="end"/></style:style>
<style:style style:name="Cell" style:family="paragraph"><style:text-properties fo:font-size="8.8pt"/></style:style>
<style:style style:name="CellR" style:family="paragraph" style:parent-style-name="Cell"><style:paragraph-properties fo:text-align="end"/></style:style>
<style:style style:name="Ref" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="1pt"><style:tab-stops><style:tab-stop style:position="0.3in"/></style:tab-stops></style:paragraph-properties><style:text-properties fo:font-size="8.6pt"/></style:style>
<style:style style:name="RHigh" style:family="text"><style:text-properties fo:font-weight="bold" fo:color="${hue.high}"/></style:style>
<style:style style:name="RMed" style:family="text"><style:text-properties fo:font-weight="bold" fo:color="${INK}"/></style:style>
<style:style style:name="RLow" style:family="text"><style:text-properties fo:font-weight="bold" fo:color="${INK}"/></style:style>
<style:style style:name="Sans" style:family="text"><style:text-properties style:font-name="Arial" fo:font-size="9.5pt"/></style:style>
<style:style style:name="Bold" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="Dim" style:family="text"><style:text-properties style:font-name="Arial" fo:font-size="8.5pt" fo:color="${INK2}"/></style:style>
<style:style style:name="Zero" style:family="text"><style:text-properties fo:color="${FAINT}"/></style:style>
<style:style style:name="Sup" style:family="text"><style:text-properties style:text-position="super 58%" fo:color="${INK2}"/></style:style>
</office:styles>
<office:automatic-styles>
<style:page-layout style:name="Page"><style:page-layout-properties fo:page-width="8.5in" fo:page-height="11in" style:print-orientation="portrait" fo:margin-top="0.8in" fo:margin-bottom="0.75in" fo:margin-left="0.85in" fo:margin-right="0.85in"/></style:page-layout>
<style:style style:name="CH" style:family="table-cell"><style:table-cell-properties fo:padding-top="3pt" fo:padding-bottom="3pt" fo:padding-left="0pt" fo:padding-right="6pt" fo:border-top="none" fo:border-left="none" fo:border-right="none" fo:border-bottom="0.75pt solid ${INK2}"/></style:style>
<style:style style:name="CC" style:family="table-cell"><style:table-cell-properties fo:padding-top="3pt" fo:padding-bottom="3pt" fo:padding-left="0pt" fo:padding-right="6pt" fo:border-top="none" fo:border-left="none" fo:border-right="none" fo:border-bottom="0.5pt solid ${LINE}"/></style:style>
${autoStyles}
</office:automatic-styles>
<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Page"/></office:master-styles>
<office:body><office:text>
${body}
</office:text></office:body></office:document>
`;
}

interface UnwrittenMemoCharacter {
  where: string;
  character: string;
}

/** Refuse only text that XML cannot carry (#1153). */
export function memoDocument(memo: Memo, aiLabel: string): { xml: string | null; unwritten: UnwrittenMemoCharacter[] } {
  const unwritten: UnwrittenMemoCharacter[] = [];
  const check = (where: string, parts: readonly string[]) => {
    for (const part of parts) {
      for (const character of unwritableXmlCharacters(part)) {
        unwritten.push({ where, character: codePointLabel(character) });
      }
    }
  };
  check('Deal heading', [memo.deal, memo.firm, memo.date, ...memo.facts]);
  for (const [index, text] of memo.summary.entries()) check(`Summary paragraph ${index + 1}`, [text]);
  check('Summary counts', [memo.counts]);
  for (const [index, { workstream }] of memo.glance.entries()) {
    check(`Risk at a glance row ${index + 1}`, [workstream]);
  }
  for (const [index, finding] of memo.risks.entries()) {
    const where = `Finding "${visibleControls(finding.title)}"`;
    check(`Key risk ${index + 1} heading`, [finding.title, finding.workstream]);
    for (const [index, parts] of finding.paras.entries()) {
      check(`${where}, paragraph ${index + 1}`, parts.map((part) => part.text));
    }
    check(`${where}, paragraph ${Math.max(1, finding.paras.length)}`, [finding.open]);
  }
  for (const [index, finding] of memo.minor.entries()) {
    check(`Other risk ${index + 1} heading`, [finding.title, finding.workstream]);
    check(`Finding "${visibleControls(finding.title)}", paragraph 1`, finding.detail.map((part) => part.text));
  }
  for (const [index, text] of memo.refs.entries()) check(`Reference ${index + 1}`, [text]);
  check('Disclaimer', [aiLabel]);
  return { xml: unwritten.length ? null : renderMemoDocument(memo, aiLabel), unwritten };
}
