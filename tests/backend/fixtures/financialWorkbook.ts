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
