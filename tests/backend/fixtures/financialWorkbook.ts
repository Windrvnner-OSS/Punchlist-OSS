import type { Sheet } from '../../../src/domain/sheets';

const lines = [
  'Subscription revenue', 'Hardware revenue', 'Maintenance revenue', 'Direct labor', 'Hosting fees',
  'Freight expense', 'Term loan principal', 'Restricted cash', 'Cash sweep', 'Gross margin',
  'Customer churn', 'Units shipped', 'Working capital movement', 'Note: quarterly accrual',
  'SG&A allocation', 'Capex plan', 'FX impact', 'Interest paid', 'Inventory reserve', 'Tax provision',
];

export function financialWorkbook(): Sheet[] {
  return Array.from({ length: 20 }, (_, sheet) => ({
    name: `Schedule ${sheet + 1}`,
    grid: Array.from({ length: 5000 }, (_, row) => [
      lines[(row + sheet) % lines.length], String(10000 + sheet * 5000 + row), row % 2 ? 'Budget' : 'Actual',
    ]),
  }));
}

const recallQuestions = {
  plain: [
    ['Deferred installation revenue', 'What is the deferred installation revenue?'],
    ['Recoverable VAT', 'How much recoverable VAT is there?'],
    ['Revolver commitment fee', 'What is the revolver commitment fee?'],
    ['Insurance deductible', 'What is the insurance deductible?'],
    ['Warranty provision', 'How much is the warranty provision?'],
    ['Treasury stock', 'What is the treasury stock balance?'],
    ['Unbilled receivables', 'How much is in unbilled receivables?'],
    ['Restructuring charge', 'What is the restructuring charge?'],
    ['Intercompany eliminations', 'How much are the intercompany eliminations?'],
    ['Coupon step-up', 'What is the coupon step-up?'],
  ],
  synonym: [
    ['Debt service reserve account', 'What is the DSRA?'],
    ['Debt service cover ratio', 'What is the DSCR?'],
    ['Loan life cover ratio', 'What is the LLCR?'],
    ['Project life cover ratio', 'What is the PLCR?'],
    ['Commercial operation date', 'When is COD?'],
    ['Notice to proceed', 'When is NTP?'],
    ['Power purchase agreement', 'Which PPA applies?'],
    ['Long-term service agreement', 'Which LTSA applies?'],
    ['Parent company guarantee', 'Which PCG applies?'],
    ['Production tax credit', 'What is the PTC?'],
  ],
  paraphrase: [
    ['EBITDA (adj.)', 'What is the operating profit?'],
    ['Net debt', 'What are borrowings less cash?'],
    ['DSO', 'How quickly do customers pay invoices?'],
    ['PP&E', 'What is the value of property and equipment?'],
    ['FTE', 'What is the headcount?'],
    ['Top 10 clients % rev', 'How concentrated are sales among the largest buyers?'],
    ['Maintenance capex', 'How much is spent sustaining existing facilities?'],
    ['Bad debt allowance', 'How much is set aside for uncollectible receivables?'],
    ['FX sensitivity', 'What is the exposure to exchange-rate changes?'],
    ['Drawn revolver', 'How much of the credit line has been used?'],
  ],
} as const;

export function workbookRecallFixture() {
  const sheets = financialWorkbook();
  const questions = Object.entries(recallQuestions).flatMap(([group, pairs], groupIndex) =>
    pairs.map(([label, question], index) => {
      const sheet = 10 + index;
      const row = 3900 + 230 * groupIndex + 27 * index;
      sheets[sheet].grid[row - 1][0] = label;
      return { group, label, question, row, sheet: sheets[sheet].name, value: sheets[sheet].grid[row - 1][1] };
    }));
  return { sheets, questions };
}
