import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameLog } from './splitKit';

const line = (n: number, pc: string) => `${JSON.stringify({ v: 1, n, pc, at: `2026-01-01T00:00:0${n}Z` })}\n`;

describe('sameLog: two sync folders hold the same check log', () => {
  const made: string[] = [];
  const dirs = () => ['log-a-', 'log-b-'].map((name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
    made.push(dir);
    return dir;
  });
  afterEach(() => {
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is false while one folder lacks a line the other has, and true once it has arrived', () => {
    const [a, b] = dirs();
    fs.writeFileSync(path.join(a, 'checks-d1-office.jsonl'), line(1, 'office') + line(2, 'office'));
    fs.writeFileSync(path.join(b, 'checks-d1-office.jsonl'), line(1, 'office'));
    expect(sameLog(a, b, 'd1')).toBe(false);
    fs.writeFileSync(path.join(b, 'checks-d1-office.jsonl'), line(1, 'office') + line(2, 'office'));
    expect(sameLog(a, b, 'd1')).toBe(true);
  });

  it('is false while a file of the other PC has not arrived', () => {
    const [a, b] = dirs();
    fs.writeFileSync(path.join(a, 'checks-d1-laptop.jsonl'), line(3, 'laptop'));
    expect(sameLog(a, b, 'd1')).toBe(false);
  });
});
