/**
 * A small PDF whose pages hold given lines of text (a page with no lines has no text), for reading-mode tests of the
 * text layer. Written by hand (one font) so the tests need nothing beyond what the app ships.
 */
const PAGE_BOX = '/MediaBox [0 0 612 792]';

/** `rotate` turns every page when it is shown (/Rotate, in degrees). */
export function textPdf(pages, rotate = 0) {
  const objs = [];
  const add = (body) => {
    objs.push(body);
    return objs.length;
  };
  const catalog = add('');
  const tree = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const resources = `/Resources << /Font << /F1 ${font} 0 R >> >>`;
  const kids = pages.map((lines) => {
    const text = lines.map((line, i) => `BT /F1 14 Tf 72 ${700 - i * 24} Td (${line}) Tj ET`).join('\n');
    const content = add(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
    const box = `${PAGE_BOX} /Rotate ${rotate}`;
    return add(`<< /Type /Page /Parent ${tree} 0 R ${box} ${resources} /Contents ${content} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
  objs[tree - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  const rows = at.map((x) => `${String(x).padStart(10, '0')} 00000 n \n`).join('');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${rows}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
