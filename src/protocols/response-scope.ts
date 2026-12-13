import { MAX_REASONING_BYTES, MAX_RESPONSE_BYTES } from './limits.js';
import { ResponseBudget, type ResponseAccounting, type ResponseReservation } from './response-budget.js';

/** Own a turn's reservations without closing a ledger borrowed from a shadow observer. */
export class ResponseScope {
  readonly budget: ResponseBudget;
  private readonly retained = new Set<ResponseReservation>();

  constructor(private readonly accounting?: ResponseAccounting) {
    this.budget = accounting?.budget ?? new ResponseBudget(MAX_RESPONSE_BYTES, MAX_REASONING_BYTES);
  }

  reserve(bytes: number, reasoning = 0): ResponseReservation {
    const lease = this.budget.reserve(bytes, reasoning);
    this.retained.add(lease);
    return lease;
  }

  /** A precharged input can be adopted once. A repeated array in the same
   * response represents another wire occurrence with its own lifetime. */
  adoptChunk(bytes: Uint8Array): ResponseReservation {
    const lease = this.budget.claimBytes(bytes);
    if (this.retained.has(lease)) return this.reserve(bytes.byteLength, 0);
    this.retained.add(lease);
    return lease;
  }

  release(lease?: ResponseReservation): void {
    if (!lease) return;
    this.retained.delete(lease);
    lease.release();
  }

  releaseRetained(): void {
    for (const lease of this.retained) lease.release();
    this.retained.clear();
  }

  protected transfer(lease: ResponseReservation): void {
    this.retained.delete(lease);
  }

  protected closeBudget(): void {
    if (!this.accounting) this.budget.close();
  }
}
