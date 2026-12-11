import { arrivals, base, items } from './arrivalEvidenceKit';
import { itemsIn, listedIds, seedCheckBaseline, type Call, type Mem } from './reviewKit';

export const nineSources = [base, ...arrivals.slice(0, 8)];
export const sourceItem = items[0];
export const ownChecklist = (broad = [sourceItem]) => ({ broad, product: [], sector: [] });
export const sourceChecklist = () => ownChecklist();
/** a page-1 place with a quote the stand-in document is read to hold (#1678's fixtures need quotes to be confirmed) */
export const quotedPlace = (docId: string) => ({ doc: docId, page: 1, quote: 'As the item requires.' });
export const seedBaseline = (
  shared: Mem, settled = [sourceItem], sourcesFor: (item: typeof sourceItem) => typeof nineSources = () => nineSources,
) => seedCheckBaseline(shared, settled, sourcesFor);

export const citedItems = (call: Call) => ({
  items: itemsIn(call).map(({ tag }) => ({
    id: tag, result: 'ok', where: listedIds(call).map(quotedPlace),
  })),
});
