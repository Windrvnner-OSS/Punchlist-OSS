/** Ask whether an open finding still stands or a closed one stays closed. */
export function verifyFindingPrompt(title: string, body: string, responses: string, closed?: true): string {
  const question = closed
    ? 'does it stay closed? It does not if a document now shows the problem again, shows it was not settled, '
    + 'or makes it worse.'
    : 'does it still stand as written? It does not if a document or a response now says otherwise, '
    + 'settles it, or makes it worse.';
  return `This finding was raised on the deal earlier${closed ? ', and a person has closed it' : ''}.\n`
    + `Title: ${title}\nAs written: ${body}${responses}\n\n`
    + `Going by the documents as they are now${closed ? '' : ', and any responses above'}, ${question}\n`
    + 'Reply as JSON: {"stands": true}';
}
