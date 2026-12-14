/**
 * The receipt each forwarded save returned (#774): its caller's next save is sent on that revision, so it was
 * prepared on what the caller sent, not on the copy's record (which keeps fields the caller never saw).
 */
export class ForwardedReceipts {
  private readonly receipts = new Map<string, { rev: number; sent: unknown }>();

  /** Remember what a forwarded save sent, under the revision its receipt returned. */
  note(key: string, rev: number, sent: unknown): void {
    this.receipts.set(key, { rev, sent });
  }

  /**
   * What the caller had sent, when a save is sent on exactly the revision this PC returned and the copy is still at it.
   * A revision the original record shares cannot tell the two apart, so that save keeps the original as its baseline.
   */
  baseline(
    key: string, asked: { rev: unknown; original: number; copy: number | undefined },
  ): { sent: unknown } | undefined {
    const receipt = this.receipts.get(key);
    if (!receipt || typeof asked.rev !== 'number' || asked.rev === asked.original) return undefined;
    return asked.rev === receipt.rev && asked.rev === asked.copy ? { sent: receipt.sent } : undefined;
  }
}
