import { asStableData } from './documentData';

/**
 * The lists an affects question repeats in every call, as its shared prefix: the deal's open findings (and closed
 * ones, marked) and the checklist items already settled, each one line. Empty when there are neither.
 */
export function sharedLists(findingLines: string[], itemLines: string[], anyClosed: boolean): string {
  const closed = anyClosed
    ? ', and findings a person has closed, marked (closed), which new documents may bring into question' : '';
  return [
    ...(findingLines.length
      ? [`These are the deal's open findings${closed}:\n${asStableData(findingLines.join('\n'))}`] : []),
    ...(itemLines.length
      ? [`These are the checklist items already settled:\n${asStableData(itemLines.join('\n'))}`] : []),
  ].join('\n\n');
}
