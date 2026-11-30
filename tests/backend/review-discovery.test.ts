// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { topWords, tokens } from '../../src/backend/words';
import { setup, doc, val, ask, deal, sentNames, itemsIn, Mem, type Call, OK } from './reviewKit';
import type { DocRecord } from '../../src/backend/documents';

const pad = (n: number) => String(n).padStart(3, '0');
/** `n` unremarkable contracts, each a text PDF whose most-used words include "agreement" */
const filler = (n: number, from = 1000, name = (i: number) => `Easement agreement ${pad(i)}.pdf`, words = ['easement', 'agreement', 'landowner', 'grantor', 'grantee', 'land', 'cable', 'route']): DocRecord[] =>
  Array.from({ length: n }, (_, i) => doc(from + i, name(i), { rel: `05 Land/${name(i)}`, words }));

// Each test here is a defect that was reproduced, then fixed, now asserting the behavior that fixes it.
describe('discovery: file names', () => {
  it('words in any alphabet are counted whole, and a name is split the same way wherever it is compared', () => {
    const es = 'El presente contrato de concesión se celebra entre la Sociedad Concesionaria y la Autoridad. La Sociedad Concesionaria se obliga a construir y operar la planta de conformidad con los términos del contrato. Las partes acuerdan que el plazo de la concesión será de veinticinco años contados desde la fecha de inicio. En caso de terminación anticipada por incumplimiento de la Sociedad Concesionaria, la Autoridad pagará el valor de terminación según el anexo. Los acreedores tendrán derecho de subrogación en los términos del acuerdo directo. '.repeat(20);
    const de = 'Der Darlehensnehmer verpflichtet sich, die Finanzkennzahlen einzuhalten. Die Kündigung des Stromabnahmevertrags durch den Abnehmer ist nur aus wichtigem Grund möglich. Die Sicherheiten werden zugunsten der Darlehensgeber bestellt und die Ausschüttungssperre gilt bis zur Erfüllung der Bedingungen. '.repeat(20);
    const ru = 'Настоящий кредитный договор заключён между заёмщиком и кредиторами. Заёмщик обязуется соблюдать финансовые ковенанты. '.repeat(20);
    expect(topWords(ru)).toEqual(expect.arrayContaining(['заёмщик', 'кредитный', 'договор']));         // Cyrillic is text, not a scan
    // an accent does not cut a word in two; a plural is folded as the index folds it (#1147)
    expect(topWords(es)).toEqual(expect.arrayContaining(['concesión', 'terminación', 'término']));
    expect(topWords(es)).not.toContain('concesi');
    expect(topWords(de)).toEqual(expect.arrayContaining(['ausschüttungssperre']));
    // a name is split wherever it is split, and a short name with an ampersand is one word
    expect(tokens('Power-Purchase-Agreement_executed (v2).pdf')).toEqual(['power', 'purchase', 'agreement', 'executed', 'v2', 'pdf']); expect(tokens('PowerPurchaseAgreement')).toEqual(['power', 'purchase', 'agreement']);
    expect(tokens('PPAFinal O&M E & S IE P90 FY2023 Añadido')).toEqual(['ppa', 'final', 'om', 'es', 'ie', 'p90', 'fy2023', 'añadido']);
  });

});
