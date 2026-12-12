import type { AgentKit, Sent, WorkbookProjection } from './agentKit';
import type { ChangeShare } from './limits';
import { listedDocumentPath, type docHandle } from './recordIds';

type Send = AgentKit['send'];
type ListingDependencies<Result> = Pick<AgentKit, 'records' | 'where'> & {
  send: (...args: Parameters<Send>) => Promise<Result>;
  docHandle: typeof docHandle;
};

/** Use the agent's shared-path formatting for unattached clean drafts in direct model calls (#1685). */
export function createListedSend<Result extends Awaited<ReturnType<Send>>>(
  { records, where, send, docHandle }: ListingDependencies<Result>,
) {
  return async function sendForDeals(
    sent: Sent[], spansDeals: boolean, share: ChangeShare, model: string,
    deals = sent.map((doc) => doc.dealId), chatEvidence = false, projectWorkbook?: WorkbookProjection,
  ) {
    const listedHandles: string[] = [];
    const listed = listedDocumentPath(
      () => [...new Set(deals)].flatMap((dealId) => records(dealId).map((rec) => ({ dealId, rec }))),
      where,
      (doc) => {
        const handle = docHandle(doc, spansDeals);
        listedHandles.push(handle);
        return handle;
      },
    );
    const result = await send(sent, spansDeals, share, (doc) => listed(where(doc.rec, doc.dealId), doc),
      model, chatEvidence, projectWorkbook);
    return { ...result, listedHandles: [...new Set([...listedHandles, ...(result.listedHandles ?? [])])] };
  };
}
