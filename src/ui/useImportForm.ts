import { useLayoutEffect, useReducer, useState } from 'preact/hooks';
import type { ImportFormView } from '../app/windowImportForm';

// #1739: A mounted control subscribes to its catalog form and releases it on unmount.
export function useImportForm<View>(
  mount: () => Promise<ImportFormView<View> | undefined>,
  unmount: (id: string) => void,
) {
  const [form, setForm] = useState<ImportFormView<View>>();
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  useLayoutEffect(() => {
    let mounted = true;
    let id: string | undefined;
    let unsubscribe: (() => void) | undefined;
    void mount().then((opened) => {
      if (!opened) return;
      if (!mounted) {
        unmount(opened.id);
        return;
      }
      id = opened.id;
      unsubscribe = opened.subscribe(() => redraw(null));
      setForm(opened);
    });
    return () => {
      mounted = false;
      unsubscribe?.();
      if (id) unmount(id);
    };
  }, []);
  return form;
}
