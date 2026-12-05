// Common PaymentRail interface. Every rail (TBC, Solana) implements the same verbs so the
// Shield's settlement logic (ALLOW → pay, HOLD → hold/capture/cancel) is rail-independent.
//
// @typedef {object} RailPayment
// @property {string} railRef      rail-side id (TBC payId / Solana signature)
// @property {string} status       normalized: PENDING | AUTHORIZED | SUCCEEDED | FAILED | CANCELLED | PARTIALLY_REFUNDED | REFUNDED | EXPIRED
// @property {string} rawStatus    status exactly as the rail reports it
// @property {number} amount
// @property {number} [capturedAmount]
// @property {string} [approvalUrl]
//
// @typedef {object} PaymentRail
// @property {string} name
// @property {(p:{amount:number, reference:string, description:string}) => Promise<RailPayment>} pay      immediate payment
// @property {(p:{amount:number, reference:string, description:string}) => Promise<RailPayment>} hold     reserve funds, do not capture
// @property {(railRef:string, amount:number) => Promise<RailPayment>} capture   capture (part of) a hold
// @property {(railRef:string, amount?:number) => Promise<RailPayment>} cancel   release a hold / refund
// @property {(railRef:string) => Promise<RailPayment>} status                   authoritative status (verification)

/** TBC TPay statuses → normalized status. */
export function normalizeTbcStatus(s) {
  switch (s) {
    case 'Created': case 'Processing': case 'PaymentCompletionProcessing': case 'CancelPaymentProcessing': return 'PENDING';
    case 'WaitingConfirm': return 'AUTHORIZED';
    case 'Succeeded': return 'SUCCEEDED';
    case 'Failed': return 'FAILED';
    case 'Expired': return 'EXPIRED';
    case 'Returned': return 'REFUNDED';
    case 'PartialReturned': return 'PARTIALLY_REFUNDED';
    default: return 'PENDING';
  }
}
