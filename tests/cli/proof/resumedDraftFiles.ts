type SnapshotFiles = {
  read(name: string): string | null;
  write(name: string, text: string): void;
};

/** The resume proof keeps disk change logs but does not simulate a crash while the resumed host is writing. */
export function resumedDraftFiles<F extends SnapshotFiles>(folder: F, resumed: () => boolean): F {
  const snapshots = new Map<string, string>();
  const snapshot = /^(?:ops|pending-changes)-[A-Za-z0-9_-]+\.json$/;
  const persist = () => {
    for (const [name, text] of snapshots) {
      folder.write(name, text);
      snapshots.delete(name);
    }
  };
  return {
    ...folder,
    read(name) {
      if (!snapshot.test(name)) return folder.read(name);
      if (!resumed()) persist();
      return snapshots.get(name) ?? folder.read(name);
    },
    write(name, text) {
      if (!snapshot.test(name)) return folder.write(name, text);
      if (resumed()) {
        snapshots.set(name, text);
      } else {
        persist();
        folder.write(name, text);
      }
    },
  };
}
