import { fakeApi } from '../backend/claudeStandIn';
import type { Plan } from '../backend/chatgptStandIn';

export type Fault = 'busy' | 'forbidden' | 'unauthorized' | 'disconnect' | 'context' | 'empty' | 'cutoff';
type ClaudeProvider = 'claude' | 'bedrock' | 'vertex';

export const PDF = 'tests/fixtures/data-room-away/e2e/Legal J/Agreement 9.pdf';
export const QUESTION = 'What does the agreement say?';

export function citedAnswer(said: string) {
  const doc = said.match(/doc_[\w-]+(?=:)/)?.[0] ?? 'missing';
  return { text: 'The agreement supports the answer [1].', sources: [{ doc, page: 1, quote: 'Agreement' }] };
}

export function modelReply(said: string) {
  return said.includes('Describe the document')
    ? { summary: 'A sample agreement.', keywords: ['agreement'], date: null, version: null }
    : citedAnswer(said);
}

const statusOf = {
  forbidden: 403, unauthorized: 401, context: 400, busy: 429,
};

const codes = {
  claude: {
    forbidden: 'permission_error', unauthorized: 'authentication_error', context: 'invalid_request_error',
    busy: 'rate_limit_error',
  },
  bedrock: {
    forbidden: 'AccessDeniedException', unauthorized: 'UnrecognizedClientException', context: 'ValidationException',
    busy: 'ThrottlingException',
  },
  vertex: {
    forbidden: 'PERMISSION_DENIED', unauthorized: 'UNAUTHENTICATED', context: 'INVALID_ARGUMENT',
    busy: 'RESOURCE_EXHAUSTED',
  },
};

function modelError(provider: ClaudeProvider, fault: keyof typeof statusOf, attempt: number) {
  const unavailable = fault === 'busy' && attempt === 2;
  const status = unavailable ? 503 : statusOf[fault];
  const unavailableCode = { claude: 'api_error', bedrock: 'ServiceUnavailableException', vertex: 'UNAVAILABLE' };
  const code = unavailable ? unavailableCode[provider] : codes[provider][fault];
  const message = fault === 'context' ? 'The prompt is too long for the context window' : 'Fixture refusal';
  const headers = new Headers(fault === 'busy' ? { 'retry-after': '3' } : {});
  if (provider === 'bedrock') {
    headers.set('x-amzn-errortype', code);
    return Response.json({ message }, { status, headers });
  }
  const body = provider === 'vertex'
    ? { error: { code: status, status: code, message } }
    : { type: 'error', error: { type: code, message }, request_id: 'req_fixture' };
  return Response.json(body, { status, headers });
}

export function claudeProofServer(provider: ClaudeProvider) {
  const api = fakeApi({ answer: (turn) => ({ text: JSON.stringify(modelReply(turn.said)) }) });
  const seen: Request[] = [];
  const attempts: { at: number; auth: string | null }[] = [];
  let fault: Fault | undefined;
  return {
    ...api, seen, attempts,
    inject(next?: Fault) {
      fault = next;
      attempts.length = 0;
    },
    async serve(request: Request) {
      seen.push(request.clone());
      const url = new URL(request.url);
      if (url.pathname.endsWith('/count-tokens')) return Response.json({ inputTokens: 19 });
      if (url.pathname.endsWith('/count-tokens:rawPredict')) return Response.json({ input_tokens: 19 });
      if (!/\/(messages|invoke)$|:rawPredict$/.test(url.pathname)) return api.fetch(request);
      const body = await request.clone().text();
      if (fault && body.includes(QUESTION)) {
        attempts.push({
          at: Date.now(), auth: request.headers.get('authorization') ?? request.headers.get('x-goog-api-key'),
        });
        const attempt = attempts.length;
        if (fault === 'busy' && attempt <= 2) return modelError(provider, fault, attempt);
        if (fault === 'unauthorized' || fault === 'forbidden' || fault === 'context') {
          return modelError(provider, fault, attempt);
        }
        if (fault === 'disconnect') return undefined;
        if ((fault === 'empty' || fault === 'cutoff') && attempt === 1) {
          return fakeApi([{ text: '', stop: fault === 'cutoff' ? 'max_tokens' : 'end_turn' }])
            .fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body });
        }
      }
      return provider === 'claude' ? api.fetch(request)
        : api.fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body });
    },
  };
}

export function planFault(fault: Fault | undefined, attempt: number): Plan | undefined {
  if (fault === 'busy' && attempt <= 2) {
    return { status: attempt === 1 ? 429 : 503, error: { code: 'fixture_busy' }, retryAfter: '3' };
  }
  if (fault === 'forbidden') return { status: 403, error: { code: 'subscription_sharing_user_not_eligible' } };
  if (fault === 'unauthorized') return { status: 401, error: { code: 'subscription_sharing_invalid_user' } };
  if (fault === 'context') return { failed: 'Fixture context refusal', code: 'context_length_exceeded' };
  if (fault === 'empty' && attempt === 1) return { emptyCompleted: true };
  if (fault === 'cutoff' && attempt === 1) return { cut: true };
  return undefined;
}
