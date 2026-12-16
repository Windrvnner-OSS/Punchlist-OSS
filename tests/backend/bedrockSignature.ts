import { createHash, createHmac } from 'node:crypto';
import { expect } from 'vitest';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, message: string) => createHmac('sha256', key).update(message).digest();

export async function verifyBedrockSignature(request: Request, secret: string) {
  const auth = request.headers.get('authorization') ?? '';
  const parts = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(auth);
  expect(parts).not.toBeNull();
  const [, credential, signed, signature] = parts!;
  const date = request.headers.get('x-amz-date')!;
  const day = date.slice(0, 8);
  const scope = day + '/us-west-2/bedrock/aws4_request';
  expect(credential).toBe('fixture-role/' + scope);
  const headers = signed.split(';');
  expect(headers).toEqual(expect.arrayContaining(['host', 'x-amz-date', 'x-amz-security-token', 'content-type']));
  const canonicalHeaders = headers.map((name) => {
    const value = request.headers.get(name) ?? '';
    return name + ':' + value.trim().replace(/\s+/g, ' ') + '\n';
  });
  const url = new URL(request.url);
  expect(request.headers.get('host')).toBe('bedrock-runtime.us-west-2.amazonaws.com');
  expect(url.search).toBe('');
  const hash = sha256(await request.clone().text());
  // SigV4 encodes each URI segment, including percent escapes already present in a Bedrock model ID.
  const canonicalPath = url.pathname.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  const canonical = [request.method, canonicalPath, '', canonicalHeaders.join(''), signed, hash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n');
  const regionKey = hmac(hmac('AWS4' + secret, day), 'us-west-2');
  const signingKey = hmac(hmac(regionKey, 'bedrock'), 'aws4_request');
  expect(signature).toBe(hmac(signingKey, stringToSign).toString('hex'));
}
