import { z } from 'zod';
import { chained } from '../domain/errors';
import { CURRENT_SCHEMA } from '../domain/model';
import { sha256 } from '../domain/sha256';

const Kind = z.enum(['conversation', 'check', 'journal', 'change', 'effect']);
type RecordKind = z.infer<typeof Kind>;
const Id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Header = z.object({
  schema: z.literal(CURRENT_SCHEMA),
  kind: Kind,
  scope: z.string().min(1),
  saveId: Id,
  events: z.array(z.object({ id: z.string(), ordinal: z.number().int().nonnegative(), order: z.number() })),
  length: z.number().int().nonnegative(),
  digest: Digest,
});

export type SealedSave = z.infer<typeof Header> & { bytes: Buffer; sealedDigest: string };

export function sealSave(kind: RecordKind, scope: string, saveId: string, orders: number[], payload: Uint8Array) {
  const body = {
    schema: CURRENT_SCHEMA, kind, scope, saveId,
    events: orders.map((order, ordinal) => ({ id: `${saveId}:${ordinal}`, ordinal, order })),
    length: payload.length,
    digest: sha256(payload),
  };
  const header = Buffer.from(JSON.stringify(body));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return readSealedSave(Buffer.concat([size, header, payload]));
}

export function readSealedSave(input: Uint8Array): SealedSave {
  const bytes = Buffer.from(input);
  if (bytes.length < 4) throw new Error('Incomplete sealed frame');
  const end = 4 + bytes.readUInt32BE();
  if (end > bytes.length) throw new Error('Incomplete sealed header');
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8', 4, end));
  } catch (error) {
    throw chained('Malformed sealed header', error);
  }
  const header = Header.parse(value);
  if (header.events.some((event, index) => event.ordinal !== index || event.id !== `${header.saveId}:${index}`)) {
    throw new Error('Invalid sealed event identity');
  }
  const payload = bytes.subarray(end);
  if (payload.length !== header.length || sha256(payload) !== header.digest) {
    throw new Error('Sealed payload length or digest does not match');
  }
  return { ...header, bytes, sealedDigest: sha256(bytes) };
}

export function publishedName(save: SealedSave, physicalId = save.saveId): string {
  return `${save.kind}.${Id.parse(physicalId)}.${save.sealedDigest}.sealed`;
}

// Sync clients can append a suffix. Identity comes from the verified frame, not the physical ID or suffix.
export function parsePublishedName(name: string) {
  if (/[/\\]/.test(name)) return null;
  const match = /^([a-z]+)\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})(?=\.| |\(|$)/.exec(name);
  if (!match) return null;
  const kind = Kind.safeParse(match[1]);
  return kind.success ? { kind: kind.data, physicalId: match[2], digest: match[3] } : null;
}

/** Read the payload of an already verified save. */
export function sealedPayload(save: SealedSave): Buffer {
  return save.bytes.subarray(save.bytes.length - save.length);
}
