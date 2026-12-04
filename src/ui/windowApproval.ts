import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ConfirmationPreview } from '../app/actionConfirmation';
import type { Failure } from '../domain/result';
import type { Store } from '../app/store';
import { approveWindowReceipt, windowApprovalFailure, type WindowRequest, windowCatalog } from '../app/windowCatalog';

export function useWindowApproval(store: Store, target: string) {
  const catalog = windowCatalog(store);
  const [preview, setPreview] = useState<ConfirmationPreview | null>(null);
  const receipt = useRef<string | undefined>(undefined);
  const revision = useRef(0);
  const retire = () => {
    revision.current++;
    const previous = receipt.current;
    receipt.current = undefined;
    if (previous) void catalog.confirm(previous, { kind: 'cancel' });
  };
  const cancel = () => {
    retire();
    setPreview(null);
  };
  useLayoutEffect(() => {
    setPreview(null);
    return retire;
  }, [catalog, target]);
  const ask = async (request: WindowRequest, refuse?: (error: Failure) => void) => {
    cancel();
    const version = revision.current;
    const result = await catalog.dispatch(request);
    if (!result.ok) {
      if (revision.current === version) {
        if (refuse) refuse(result.error);
        else store.toast(result.error.message, 'warn');
      }
      return;
    }
    if (result.value.kind !== 'confirmation') return result.value;
    if (revision.current !== version) {
      await catalog.confirm(result.value.receipt, { kind: 'cancel' });
      return;
    }
    receipt.current = result.value.receipt;
    setPreview(result.value);
    return result.value;
  };

  const approve = async (retry?: WindowRequest, refuse?: (error: Failure) => void) => {
    const current = receipt.current;
    if (!current) return;
    const version = revision.current;
    receipt.current = undefined;
    setPreview(null);
    const renewal = retry && preview ? { request: retry, previous: preview } : undefined;
    const report = refuse ?? windowApprovalFailure(store);
    const { result, preview: renewed } = await approveWindowReceipt(catalog, current, renewal);
    if (!result.ok) report(result.error);
    if (renewed && revision.current === version) {
      receipt.current = renewed.receipt;
      setPreview(renewed);
    } else if (renewed) {
      await catalog.confirm(renewed.receipt, { kind: 'cancel' });
    }
    return result;
  };

  return { preview, ask, approve, cancel };
}
