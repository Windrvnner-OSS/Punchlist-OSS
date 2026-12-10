/** A quoted source in a stand-in model reply. */
export const quotedPage = (doc: string, page: number, quote: string) => ({ doc, page, quote });

export const quotedCell = (doc: string, sheet: string, cell: string, quote: string) => ({ doc, sheet, cell, quote });

/** A stand-in reply with no supporting passage to cite. */
export const absentReply = (text: string) => ({ text: `${text} [^absent]`, sources: [] });
