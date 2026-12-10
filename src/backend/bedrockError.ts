/** The provider name that sign-in refusals carry in CLI errors. */
export const BEDROCK_SERVICE_NAME = 'bedrock';

export const BEDROCK_ERROR_HEADER = 'x-amzn-errortype';

export interface BedrockErrorFields {
  __type?: unknown;
  code?: unknown;
}

/** Keep the reported type verbatim. Classification strips the namespace elsewhere. */
export function bedrockErrorType(headers: Headers, body?: BedrockErrorFields, includeCode = true): unknown {
  return headers.get(BEDROCK_ERROR_HEADER) ?? body?.__type ?? (includeCode ? body?.code : undefined);
}
