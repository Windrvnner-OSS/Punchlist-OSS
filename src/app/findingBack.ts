/**
 * The last page left for a finding page, so deleting a finding goes back to where the person came from: the Checklist
 * when it was opened there, else the Findings page. Stepping from one finding to the next does not change it (#1408).
 */
import { pageHash } from './state';

export class PageBeforeFinding {
  private hash = '';

  /**
   * The address the person has just left, as the browser reports it; a finding page is not remembered. The raw
   * address is kept, not the route made of it, so an address that is no route is remembered as it was written.
   */
  leftAddress(address: string) {
    const hash = new URL(address).hash.slice(1);
    if (!hash.startsWith('finding-')) this.hash = hash;
  }

  /** The address to show once a finding of this deal is deleted. */
  after(dealId: string): string {
    return this.hash === pageHash('checklist', dealId) ? this.hash : pageHash('findings', dealId);
  }
}
