import { createHash } from 'node:crypto';

export type Sha256Input = string | Uint8Array;
export type Sha256Text = 'hex' | 'base64' | 'base64url';

export interface Sha256Digest {
  update(input: Sha256Input): void;
  digest(form?: Sha256Text, length?: number): string;
  digest(form: 'raw', length?: number): Uint8Array;
}

class Digest implements Sha256Digest {
  private readonly hash = createHash('sha256');

  update(input: Sha256Input): void {
    this.hash.update(input);
  }

  digest(form?: Sha256Text, length?: number): string;
  digest(form: 'raw', length?: number): Uint8Array;
  digest(form: Sha256Text | 'raw' = 'hex', length?: number): string | Uint8Array {
    if (form !== 'raw') return this.hash.digest(form).slice(0, length);
    const bytes = this.hash.digest().subarray(0, length);
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
}

export function beginSha256(): Sha256Digest {
  return new Digest();
}

export function sha256(input: Sha256Input, form?: Sha256Text, length?: number): string;
export function sha256(input: Sha256Input, form: 'raw', length?: number): Uint8Array;
export function sha256(input: Sha256Input, form: Sha256Text | 'raw' = 'hex', length?: number): string | Uint8Array {
  const hash = beginSha256();
  hash.update(input);
  // Narrow the format so each call resolves to the matching digest overload.
  return form === 'raw' ? hash.digest(form, length) : hash.digest(form, length);
}
