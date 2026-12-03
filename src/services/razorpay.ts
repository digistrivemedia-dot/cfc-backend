import { env } from "../env";
import { notConfigured } from "../error";

/**
 * RazorpayX payouts — **the only place in this codebase that moves CFC's money
 * out.**
 *
 * One file, one exported call, so there is exactly one thing to audit, one
 * thing to key, and one thing to point a log at when a pro says a transfer
 * never arrived. Nothing else imports the credentials.
 *
 * ## The direction of money, which is the whole design
 *
 * Customers pay **into** CFC's RazorpayX account. A pro is paid **out of** that
 * same account when they withdraw. There is no path where a customer pays a
 * professional directly: the platform takes GST and its fee from the job
 * (`settle()`), an admin releases what is left into the pro's wallet
 * (`settlePro()`), and this is what finally sends it to their bank. So CFC's
 * balance is the float, and a payout is a debit against it.
 *
 * ## Unconfigured answers 503, and never pretends
 *
 * There are no keys in this deployment yet, and RazorpayX is activated
 * separately from Razorpay Checkout — Checkout keys will not authorise a
 * payout. Until all three values are set, `send()` throws a 503 that says so.
 *
 * It deliberately does **not** fall back to marking a payout `paid`. A payout
 * flipped to paid with no transfer behind it is indistinguishable, a week
 * later, from one that genuinely went out — and the person it is taken from is
 * the pro, who then cannot prove they were not paid.
 */

/** Every credential present. Anything less is not usable for a transfer. */
export function payoutsConfigured(): boolean {
  return (
    env.razorpayKeyId !== "" &&
    env.razorpayKeySecret !== "" &&
    env.razorpayPayoutAccount !== ""
  );
}

export interface PayoutTransfer {
  /** CFC's own payout id, sent as a reference so the two sides reconcile. */
  reference: string;
  amountPaise: number;
  mode: "bank" | "upi";
  /** The pro's full account number, from `accountNumberForTransfer`. */
  accountNumber?: string | undefined;
  ifsc?: string | undefined;
  upiId?: string | undefined;
  beneficiaryName: string;
}

export interface PayoutTransferResult {
  /** RazorpayX's own payout id, kept so a dispute can be traced at their end. */
  providerPayoutId: string;
  /** What RazorpayX reports now. A payout is often `processing` on acceptance. */
  providerStatus: string;
}

/**
 * Send a payout to a professional's bank account or UPI handle.
 *
 * **The pending step.** The call itself is not written: with no keys there is
 * nothing to call and no sandbox to verify against, and an unverified payment
 * integration is worse than an absent one — it fails for the first real pro,
 * with their money in an unknown state.
 *
 * What is settled is everything around it. The caller
 * (`POST /admin/payouts/:id/pay`) already resolves the destination, opens the
 * sealed account number, holds the payout row to update, and records a failure
 * reason against it. Filling this in is one request against
 * `POST https://api.razorpay.com/v1/payouts` with basic auth, `account_number`
 * set to `env.razorpayPayoutAccount`, a `fund_account` for the beneficiary,
 * `amount` in paise, and `reference_id` set to `transfer.reference` — plus the
 * idempotency header, which matters more here than anywhere else in the
 * system.
 */
export async function send(
  transfer: PayoutTransfer,
): Promise<PayoutTransferResult> {
  if (!payoutsConfigured()) {
    // Named precisely, because "payments" would send someone to look at
    // Checkout keys, which are a different product and will not fix this.
    throw notConfigured("RazorpayX payouts");
  }

  // Unreachable until the keys exist, and left explicit rather than silently
  // resolving: a stub that returned a fake success here would mark real
  // payouts paid.
  void transfer;
  throw notConfigured("RazorpayX payouts");
}
