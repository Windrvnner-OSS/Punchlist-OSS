import assert from 'node:assert/strict';

// This function runs in the page for both the count and the wait.
function readSavedRecord({ kind, id, read, fields, after, retracted }) {
  const lines = Object.keys(localStorage)
    .filter((key) => key.startsWith('dil/2/shared/changes-') && key.endsWith('.jsonl'))
    .flatMap((key) => (localStorage.getItem(key) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line)));
  if (retracted !== undefined) return lines.some((line) => line.retract?.includes(retracted));
  lines.sort((left, right) => left.at.localeCompare(right.at) || left.seq - right.seq);

  const latest = new Map();
  const counts = new Map();
  for (const record of lines.flatMap((line) => line.recs)) {
    if (record.kind !== kind || (id !== null && record.id !== id)) continue;
    latest.set(record.id, record);
    counts.set(record.id, (counts.get(record.id) ?? 0) + 1);
  }

  if (read === 'count') {
    return id === null ? Array.from(counts.values()).reduce((total, count) => total + count, 0) : counts.get(id) ?? 0;
  }
  if (read === 'version') return latest.get(id)?.ver;
  return Array.from(latest.values()).some((record) => {
    if (counts.get(record.id) <= after) return false;
    if (fields === null) return record.del === true;
    return !record.del && Object.entries(fields).every(([path, expected]) => {
      const actual = path.split('.').reduce((value, name) => value?.[name], record.data);
      return actual === expected;
    });
  });
}

/** Count the shared changes for one record ID, or every record of the kind with a null ID. */
export function savedCount(page, kind, id) {
  return page.evaluate(readSavedRecord, { kind, id, read: 'count' });
}

/** Check that the saved count captured before the action holds throughout the quiet window. */
export async function waitForNoSavedChange(page, kind, id, before, quietMs) {
  const end = performance.now() + quietMs;
  let count = await savedCount(page, kind, id);
  let remaining = end - performance.now();
  while (count === before && remaining > 0) {
    await page.waitForTimeout(Math.min(100, remaining));
    count = await savedCount(page, kind, id);
    remaining = end - performance.now();
  }
  assert.equal(count, before, `Unexpected saved change to ${kind} ${id}`);
}

/** Wait for the latest matching record in the shared change files. */
export async function waitForSavedRecord(page, kind, id, fields, after = 0) {
  if (fields !== null && (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length
    || Object.values(fields).some((value) => value === undefined))) {
    throw new TypeError('Expected saved fields or a deletion (null)');
  }
  await page.waitForFunction(readSavedRecord, { kind, id, fields, after }).catch((cause) => {
    const target = id ?? 'matching records';
    throw new Error(`Waiting for saved ${kind} ${target} with more than ${after} changes: ${JSON.stringify(fields)}`, {
      cause,
    });
  });
}

/** Capture the chosen version so Undo can wait for its retraction in the change files. */
export function savedVersion(page, kind, id) {
  return page.evaluate(readSavedRecord, { kind, id, read: 'version' });
}

export function waitForSavedRetraction(page, version) {
  if (!version) throw new TypeError('Expected the version to retract');
  return page.waitForFunction(readSavedRecord, { retracted: version });
}

/** Match each draft by value or by the given fields of its stored value. */
export async function waitForKeptDraft(page, name, entries) {
  await page.waitForFunction(({ name, entries }) => {
    const drafts = JSON.parse(localStorage.getItem('dil/1/kept-drafts') ?? '{}');
    return entries.every(({ key, need }) => drafts[name]?.some(([savedKey, value]) => {
      if (key !== undefined && savedKey !== key) return false;
      if (typeof need !== 'object') return value === need;
      return Object.entries(need).every(([field, expected]) => value?.[field] === expected);
    }));
  }, { name, entries }).catch((cause) => {
    throw new Error(`Waiting for kept drafts in ${name}: ${JSON.stringify(entries)}`, { cause });
  });
}

/** Read committed parts. Use 'present' before the action that deletes them, then null after it. */
export async function waitForKeptImport(page, key, expectedParts) {
  await page.waitForFunction(async ({ key, expectedParts }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('dil-kept-imports');
      request.onupgradeneeded = () => request.transaction.abort();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        if (request.error?.name === 'AbortError') resolve(null);
        else reject(request.error);
      };
    });
    if (!db) return false;
    try {
      if (!db.objectStoreNames.contains('parts')) return false;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('parts', 'readonly');
        const parts = tx.objectStore('parts');
        const counting = expectedParts === null || expectedParts === 'present';
        const count = counting ? parts.count(IDBKeyRange.bound([key], [key, []])) : null;
        const reads = Object.entries(counting ? {} : expectedParts).map(([part, expected]) =>
          [parts.get([key, part]), expected]);
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => {
          if (count) {
            resolve(expectedParts === null ? count.result === 0 : count.result > 0);
            return;
          }
          resolve(reads.every(([read, expected]) => read.result !== undefined &&
            Object.entries(expected).every(([path, expectedValue]) => {
              const actual = path.split('.').reduce((value, name) => value?.[name], read.result);
              if (actual instanceof Set && Array.isArray(expectedValue)) {
                return actual.size === expectedValue.length && expectedValue.every((member) => actual.has(member));
              }
              return actual === expectedValue;
            })));
        };
      });
    } finally {
      db.close();
    }
  }, { key, expectedParts }, { polling: 100 }).catch((cause) => {
    const expected = expectedParts && typeof expectedParts === 'object'
      ? Object.keys(expectedParts).join(', ')
      : expectedParts ?? 'no parts';
    throw new Error(`Waiting for kept import ${key}: ${expected}`, { cause });
  });
}

/** Wait for a field in a committed browser-local setting. */
export function waitForLocalSetting(page, key, path, expected) {
  return page.waitForFunction(({ key, path, expected }) => {
    const setting = JSON.parse(localStorage.getItem(`dil/1/local/${key}`) ?? 'null');
    const actual = path.reduce((value, name) => value?.[name], setting?.data);
    return actual === expected;
  }, { key, path, expected });
}
