/**
 * Stand-in for the model offering an action under its answer (#1054), for tests of the
 * button: a few fixed requests, each offering what a model would. The real model decides from the words itself.
 */
export function standInOffer(message: string): { text?: string; sources?: []; offer?: unknown } {
  const said = message.trim().toLowerCase();
  const offering = (text: string, offer: unknown) => ({ text, sources: [] as [], offer });
  if (said === 'take me to the q&a') {
    return offering('Here is this deal’s Q&A log.', { action: 'open page', page: 'qa' });
  }
  if (said === 'put every gap in the q&a log') {
    const text = 'Each gap and open finding without a question can go to the Q&A log.';
    return offering(text, { action: 'add unresolved' });
  }
  if (said === 'ask them for the permit list') {
    const question = 'Please provide the list of permits held for the project.';
    return offering(`Here is a question for the counterparty: “${question}”`, { action: 'log question', question });
  }
  return {};
}
