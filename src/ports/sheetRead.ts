export type SheetRange = { first: number; last: number };
export type SheetRectangle = { rows: SheetRange; columns: SheetRange };
export type SheetPreviewOptions = { sheet?: string; loc?: string; rows?: SheetRange; columns?: SheetRange };
export type SheetCellType = 'blank' | 'string' | 'number' | 'date' | 'boolean' | 'error';
export type DisplayCell = { row: number; column: number; text: string };

export interface SheetCell extends DisplayCell {
  style: number;
  type: SheetCellType;
  hidden?: true;
}

export type SheetTrackSize = SheetRange & { size: number };
/** Inclusive row or column track with a default index into SheetLayout.styles. */
export type SheetTrackStyle = SheetRange & { style: number };
export type SheetBorder = { style: string; color?: string };

export interface SheetStyle {
  horizontal?: string;
  vertical?: string;
  indent?: number;
  wrap?: boolean;
  font?: {
    family?: string;
    size?: number;
    bold?: boolean;
    italic?: boolean;
    underline?: string;
    strike?: boolean;
    color?: string;
  };
  fill?: { pattern: string; foreground: string; background?: string };
  borders?: Partial<Record<'top' | 'right' | 'bottom' | 'left', SheetBorder>>;
}

export interface SheetLayout {
  sheetNames: string[];
  sheet: string;
  rowCount: number;
  columnCount: number;
  styles: SheetStyle[];
  defaultFont?: { family?: string; size?: number };
  defaultRowHeight?: number;
  defaultColumnWidth?: number;
  /** Sheet-wide defaults for omitted cells. Stored cells carry their resolved style. */
  rowStyles: SheetTrackStyle[];
  columnStyles: SheetTrackStyle[];
  rowHeights: SheetTrackSize[];
  columnWidths: SheetTrackSize[];
  hiddenRows: SheetRange[];
  hiddenColumns: SheetRange[];
  merges: SheetRectangle[];
}

export interface SheetReadResult extends SheetLayout {
  rectangle: SheetRectangle | null;
  cells: SheetCell[];
  mergeAnchors: SheetCell[];
  cited?: SheetCell;
}
