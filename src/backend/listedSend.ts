import type { AgentKit, Sent } from './agentKit';
import type { ChangeShare } from './limits';
import { listedDocumentPath, type docHandle } from './recordIds';

type ListingDependencies = Pick<AgentKit, 'records' | 'where' | 'send'> & { docHandle: typeof docHandle };

/** Use the agent's shared-path formatting for unattached clean drafts in direct model calls (#1685). */
export function createListedSend({ records, where, send, docHandle }: ListingDependencies) {
  return async function sendForDeals(
    sent: Sent[], spansDeals: boolean, share: ChangeShare, deals = sent.map((doc) => doc.dealId), chatEvidence = false,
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
    const result = await send(sent, spansDeals, share, (doc) => listed(where(doc.rec, doc.dealId), doc), chatEvidence);
    return { ...result, listedHandles: [...new Set([...listedHandles, ...(result.listedHandles ?? [])])] };
  };
}
