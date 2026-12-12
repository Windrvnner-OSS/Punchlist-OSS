export const VERIFY_SHAPE = '{"stands": true, "reason": "the evidence that supports the conclusion"}';
import { asData } from './documentData';
import type { VerifyLook } from './verifyEvidence';

/** Ask whether an open finding still stands or a closed one stays closed. */
export function verifyFindingPrompt(
  title: string, body: string, responses: string, closed?: true, earlier?: VerifyLook | null, shape = VERIFY_SHAPE,
): string {
  const question = closed
    ? 'does it stay closed? It does not if a document now shows the problem again, shows it was not settled, '
    + 'or makes it worse.'
    : 'does it still stand as written? It does not if a document or a response now says otherwise, '
    + 'settles it, or makes it worse.';
  const details = `Title: ${title}\nAs written: ${body}`;
  const carried = earlier
    ? `\nEarlier evidence concluded ${earlier.stands ? 'it stands' : 'it does not stand'}. ${asData(earlier.reason)}\n`
    : '';
  return `This finding was raised on the deal earlier${closed ? ', and a person has closed it' : ''}.\n`
    + `${asData(details)}${responses}${carried}\n\n`
    + `Going by the documents as they are now${closed ? '' : ', and any responses above'}, ${question}\n`
    + (earlier ? 'Reconsider the earlier conclusion using the additional evidence.\n' : '')
    + `Reply as JSON: ${shape}`;
}
