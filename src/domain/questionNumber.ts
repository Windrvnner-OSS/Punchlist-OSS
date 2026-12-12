/** Only interpreted fields ignore workbook control characters (#2260). */
export const decodedCell = (value: string) =>
  value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

/**
 * A log's question number as it is written ("Q4", "4.", "#004", "A-4"): what comes before the number, the number, and
 * what after. The import and Update Q&A Log read a number cell this one way (#1770).
 */
export const numberParts = (value: string) => {
  const match = /^\s*(\D*?)0*(\d+)\s*([.)]?)\s*$/.exec(decodedCell(value));
  return match ? { pre: match[1], n: +match[2], post: match[3] } : null;
};
