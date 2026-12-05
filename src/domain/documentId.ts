/** Files with the same bytes have the same document ID. */
export const docIdFor = (hash: string) => `doc_${hash.slice(0, 24)}`;
