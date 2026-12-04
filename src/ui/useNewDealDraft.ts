import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { NewDealDraftSession } from '../app/newDealDraft';
import { checkpointWindowDraft } from '../app/windowCatalog';
import { useStore } from './hooks';
import type { UiState } from '../app/state';

type NewDeal = NonNullable<UiState['newDeal']>;

interface NewDealDraftOptions {
  nd: NewDeal;
  path: string;
  restore: (fields: Partial<NewDeal>, path: string) => void;
  read: (path: string) => Promise<unknown>;
}

export function useNewDealDraft({ nd, path, restore, read }: NewDealDraftOptions) {
  const store = useStore();
  const checkpoint: NonNullable<Parameters<NewDealDraftSession['keep']>[2]> = (draft) => {
    void checkpointWindowDraft(store, { kind: 'newDeal', draft });
  };
  const [waiting, setWaiting] = useState<string[]>([]);
  const [draft] = useState(() => new NewDealDraftSession(!nd.forDeal, setWaiting, (latest) => {
    void checkpointWindowDraft(store, { kind: 'newDeal', draft: latest, durable: true });
  }));
  useLayoutEffect(() => {
    const left = draft.open(nd);
    if (left) {
      restore(left.fields, left.path);
      void draft.readEach(left.reading, read);
    }
    return () => draft.close();
  }, []);
  const firstRun = useRef(true);
  useLayoutEffect(() => {
    if (firstRun.current) firstRun.current = false;
    else draft.keep(nd, path, checkpoint);
  }, [nd.name, nd.counterparty, nd.kinds, nd.folders, path, waiting]);
  return {
    waiting,
    keepNow: () => draft.keep(nd, path, checkpoint),
    settle: (saved: Parameters<NewDealDraftSession['settle']>[0], current: NewDeal, typed: string) =>
      draft.settle(saved, current, typed, checkpoint),
    readEach: (paths: string[]) => draft.readEach(paths, read),
    busy: () => draft.busy(),
    draft,
  };
}
