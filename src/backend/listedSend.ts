import { checklistRun } from './checklistRunState';
import { excludedSources } from './checklistLosses';
import { sourceKey } from './presentSources';
import type { AgentKit, Sent } from './agentKit';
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
    deals = sent.map((doc) => doc.dealId), chatEvidence = false,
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
      model, chatEvidence);
    const losses = checklistRun.getStore()?.losses;
    if (losses && result.preparation) {
      const keys = sent.map(({ dealId, rec }) => sourceKey(dealId, rec.docId));
      result.preparation.excluded = excludedSources(losses, keys);
    }
    return { ...result, listedHandles: [...new Set([...listedHandles, ...(result.listedHandles ?? [])])] };
  };
}
