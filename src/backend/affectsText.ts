import { asRecords, ID_ON_MARKERS } from './documentData';

type Listed = { id: string; text: string };

/**
 * The lists an affects question repeats in every call, as its shared prefix: the deal's open findings (and closed
 * ones, marked) and the checklist items already settled, each under its own id. Empty when there are neither.
 */
export function sharedLists(findings: Listed[], items: Listed[], anyClosed: boolean): string {
  const closed = anyClosed
    ? ', and findings a person has closed, marked (closed), which new documents may bring into question' : '';
  return [
    ...(findings.length
      ? [`These are the deal's open findings${closed}. ${ID_ON_MARKERS}\n${asRecords(findings)}`] : []),
    ...(items.length
      ? [`These are the checklist items already settled. ${ID_ON_MARKERS}\n${asRecords(items)}`] : []),
  ].join('\n\n');
}
