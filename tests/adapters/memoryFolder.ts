/** An in-memory local folder with the operations a numbered log needs, for log tests. */
export function memoryFolder() {
  const files = new Map<string, string>();
  const exists = (key: string) => files.has(key);
  return {
    files,
    list: () => [...files.keys()],
    size: (key: string) => (exists(key) ? Buffer.byteLength(files.get(key) ?? '') : -1),
    read: (key: string) => files.get(key) ?? null,
    append: (key: string, text: string) => { files.set(key, (files.get(key) ?? '') + text); },
    createExclusive: (key: string) => {
      if (exists(key)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(key, '');
    },
    remove: (key: string) => { files.delete(key); },
  };
}
