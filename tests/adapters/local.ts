import type { LocalStore } from '../../src/ports';
import { ok } from '../../src/domain/result';

export class MemoryLocal implements LocalStore {
  map = new Map<string, string>();
  read(key: string) { const raw = this.map.get(key); return raw ? JSON.parse(raw) : null; }
  write(key: string, value: unknown) { this.map.set(key, JSON.stringify(value)); return ok(undefined); }
}
