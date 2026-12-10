export const BEDROCK_ERROR_HEADER = 'x-amzn-errortype';

export interface BedrockErrorFields {
  __type?: unknown;
  code?: unknown;
}

/** Keep the reported type verbatim. Callers can normalize it separately for classification. */
export function bedrockErrorType(headers: Headers, body?: BedrockErrorFields, includeCode = true): unknown {
  return headers.get(BEDROCK_ERROR_HEADER) ?? body?.__type ?? (includeCode ? body?.code : undefined);
}
