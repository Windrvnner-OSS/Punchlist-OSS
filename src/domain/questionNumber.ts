/**
 * A log's question number as it is written ("Q4", "4.", "#004", "A-4"): what comes before the number, the number, and
 * what after. The import and Update Q&A Log read a number cell this one way (#1770).
 */
export const numberParts = (v: string) => {
  const m = /^\s*(\D*?)0*(\d+)\s*([.)]?)\s*$/.exec(v);
  return m ? { pre: m[1], n: +m[2], post: m[3] } : null;
};
