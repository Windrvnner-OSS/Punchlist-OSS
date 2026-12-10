import { inflateRawSync } from 'node:zlib';

/**
 * A part unpacked to more than the limit (`limits.unzippedMB`): the file is named as unread and read again, never
 * saved as no text.
 */
export class UnzipTooLarge extends Error {
  constructor(
    readonly limit: number,
    options?: ErrorOptions,
  ) {
    super(
      `the file unpacks to more than ${limit / 1024 / 1024} MiB, the most the app unpacks (limits.unzippedMB)`,
      options,
    );
  }
}

/** A deflated part's contents, stopping at `maxBytes` of output (a zip a few kilobytes long can unpack to gigabytes) */
export function inflateWithin(raw: Uint8Array, maxBytes: number): Buffer {
  let part: Buffer;
  try {
    part = inflateRawSync(raw, { maxOutputLength: Math.max(1, maxBytes) });
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new UnzipTooLarge(maxBytes, { cause: error });
    }
    throw error;
  }
  if (part.length > maxBytes) throw new UnzipTooLarge(maxBytes);
  return part;
}

export class UnsupportedZipMethod extends Error {
  constructor(readonly method: number, readonly member: string) {
    super(`Unsupported ZIP method ${method} for member ${member}`);
    this.name = 'UnsupportedZipMethod';
  }
}

/** Decode a selected Office ZIP member within the remaining unpacking budget (#1195). */
export function unpackOfficeZipMember(
  name: string, method: number, raw: Uint8Array, room: number, maxBytes = room,
): Buffer {
  if (method === 0) {
    if (raw.length > room) throw new UnzipTooLarge(maxBytes);
    return Buffer.from(raw);
  }
  if (method !== 8) throw new UnsupportedZipMethod(method, name);
  try {
    return inflateWithin(raw, room);
  } catch (error) {
    if (error instanceof UnzipTooLarge && room !== maxBytes) {
      throw new UnzipTooLarge(maxBytes, { cause: error });
    }
    throw error;
  }
}
