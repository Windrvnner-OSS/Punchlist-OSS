import { citedCellPlace } from '../../src/domain/sheets';

/** Stand in with sample rows around the cited cell, or the default reference line (#1889). */
export function mockSheetPage(name: string, loc: string) {
  const place = citedCellPlace(loc);
  const cell = place?.cell;
  const at = place ? place.row + 1 : 12;
  const otherCols = ['B', 'C', 'D', 'E', 'F'];
  const rows: { r: number; cells: string[] }[] = [];
  for (let row = Math.max(1, at - 8); row <= at + 8; row++) {
    const label = row === at ? 'Referenced line' : `Line ${row}`;
    const cells = [label, ...otherCols.map((col) => col + row === cell ? '140.0' : '')];
    rows.push({ r: row, cells });
  }
  return { kind: 'sheet' as const, name, cols: ['A', ...otherCols], rows, cell };
}
