// #1739: Enter, Add and Create read the path even when the input event has not been painted yet.
export function folderPathInput() {
  let path = '';
  return {
    get: () => path,
    set: (text: string) => { path = text; },
    clear(added: string) {
      if (added === path) path = '';
      return path;
    },
  };
}
