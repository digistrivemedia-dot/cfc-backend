import { Schema, model } from "mongoose";
import { ProLedger, proBalance } from "../models/pro-ledger";
import { Pro, type ProDoc } from "../models/pro";
import { open as unseal } from "../auth/secret-box";
import * as razorpay from "./razorpay";
import { newId } from "../models/id";
import { notify } from "../models/notification";

/** Paise as whole rupees, for a notification body. */
function rupees(paise: number): string {
  return `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
}
import { getSettings } from "../models/settings";

/**
 * Payouts — a pro taking money **out of their wallet**. Pro 24, Admin 18.
 *
 * Not to be confused with settlement, which is how money gets *into* the
 * wallet: CFC releases a completed job's earnings by hand (`settlePro`), and
 * only then is there a balance to withdraw. This file is the second half of
 * that journey, wallet → bank.
 *
 * So a payout is a **request against a balance CFC has already released**,
 * never an instant transfer, and the wording matters as much as the mechanism.
 *
 * **"Requested", never "paid".** Claiming a completed transfer when it was only
 * initiated produces a support call the moment the pro checks their bank, and
 * costs more trust than the delay itself. Status moves to `paid` only when
 * RazorpayX actually accepts the transfer — see `services/razorpay.ts`, which
 * answers 503 until keys exist rather than letting anything mark itself paid.
 */

export interface PayoutDoc {
  _id: string;
  proId: string;
  proName: string;
  amountPaise: number;
  method: "bank" | "upi";
  /** Last four of the account, or the UPI handle. Never the full number. */
  destinationLast4: string;
  status: "pending" | "approved" | "paid" | "failed";
  requestedAt: Date;
  approvedAt?: Date;
  approvedBy?: string;
  paidAt?: Date;
  failureReason?: string;
  /**
   * RazorpayX's own payout id and its last-known status report. Present
   * while `status` is still `"approved"` means "sent, awaiting confirmation"
   * — RazorpayX payouts are usually asynchronous, and the webhook
   * (`routes/webhooks.ts` → `applyWebhookOutcome`) is what later flips this
   * row to `"paid"` or `"failed"`. There's deliberately no schema-level
   * "processing" status: this pair of fields carries that instead.
   */
  providerPayoutId?: string;
  providerStatus?: string;
}

const payoutSchema = new Schema<PayoutDoc>(
  {
    _id: { type: String },
    proId: { type: String, required: true, index: true },
    proName: { type: String, default: "" },
    amountPaise: { type: Number, required: true },
    method: { type: String, required: true, enum: ["bank", "upi"] },
    destinationLast4: { type: String, required: true },
    status: {
      type: String,
      required: true,
      enum: ["pending", "approved", "paid", "failed"],
      default: "pending",
      index: true,
    },
    requestedAt: { type: Date, default: Date.now, index: true },
    approvedAt: { type: Date },
    approvedBy: { type: String },
    paidAt: { type: Date },
    failureReason: { type: String },
    // Indexed — `applyWebhookOutcome` falls back to this lookup when a
    // webhook's `reference_id` doesn't match a `Payout._id` for some reason.
    providerPayoutId: { type: String, index: true },
    providerStatus: { type: String },
  },
  { versionKey: false },
);

export const Payout = model<PayoutDoc>("Payout", payoutSchema);

export type PayoutRequestResult =
  | {
      ok: true;
      payoutId: string;
      amountPaise: number;
      method: "bank" | "upi";
      destinationLast4: string;
      /** When the transfer is expected. Not when it happened. */
      expectedBy: string;
    }
  | { ok: false; reason: "below-minimum" | "nothing-available" | "already-pending" | "no-destination" };

/**
 * Pro 24 — request the payout.
 *
 * Writes a **negative ledger row** as part of the request, so the balance drops
 * immediately. Without that, a pro could request the same money twice before
 * the first transfer settled — the balance is derived from the ledger, so the
 * ledger is where the money has to leave.
 */
export async function requestPayout(
  proId: string,
  method: "bank" | "upi",
): Promise<PayoutRequestResult> {
  const pro = await Pro.findById(proId).lean<ProDoc>();
  if (!pro?.bank) return { ok: false, reason: "no-destination" };
  if (method === "upi" && !pro.bank.upiId) {
    return { ok: false, reason: "no-destination" };
  }

  // One at a time. A second request while the first is in flight would be two
  // transfers against one balance.
  const inFlight = await Payout.findOne({
    proId,
    status: { $in: ["pending", "approved"] },
  }).lean();
  if (inFlight) return { ok: false, reason: "already-pending" };

  const { availablePaise } = await proBalance(proId);
  if (availablePaise <= 0) return { ok: false, reason: "nothing-available" };

  const settings = await getSettings();
  if (availablePaise < settings.payoutMinimumPaise) {
    return { ok: false, reason: "below-minimum" };
  }

  const destinationLast4 =
    method === "upi" ? (pro.bank.upiId ?? "") : pro.bank.accountLast4;

  const payout = await Payout.create({
    _id: newId("pay"),
    proId,
    proName: pro.name,
    amountPaise: availablePaise,
    method,
    destinationLast4,
    status: "pending",
    requestedAt: new Date(),
  });

  // The money leaves the wallet now, not when the transfer clears. Available
  // immediately, because this row is a debit rather than an earning.
  await ProLedger.create({
    _id: newId("ple"),
    proId,
    kind: "payout",
    label: `Payout requested — ${method === "upi" ? "UPI" : "bank"} ${destinationLast4}`,
    amountPaise: -availablePaise,
    availableAt: new Date(),
    at: new Date(),
  });

  return {
    ok: true,
    payoutId: payout._id,
    amountPaise: availablePaise,
    method,
    destinationLast4,
    // A bank transfer, once an admin has sent it, is same-day to next-day.
    // An expectation, not a guarantee — and distinct from the settlement
    // window, which is about getting money into the wallet in the first
    // place and has already happened by the time a pro can withdraw.
    expectedBy: new Date(Date.now() + 24 * 3_600_000).toISOString(),
  };
}

/**
 * Admin 18 — approve a payout, individually or in a batch.
 *
 * Approval is where an operator commits CFC to the transfer. The transfer
 * itself needs Razorpay, so the status stops at `approved` and the pro is told
 * "approved", not "paid".
 */
export async function approvePayouts(
  payoutIds: string[],
  by: string,
): Promise<{ approved: string[]; skipped: string[] }> {
  const approved: string[] = [];
  const skipped: string[] = [];

  for (const id of payoutIds) {
    // Guarded on `pending`, so a double-click or two operators working the
    // same queue cannot approve one payout twice.
    const claimed = await Payout.findOneAndUpdate(
      { _id: id, status: "pending" },
      { $set: { status: "approved", approvedAt: new Date(), approvedBy: by } },
    ).lean<PayoutDoc>();
    if (claimed) {
      approved.push(id);
      await notify({
        role: "pro",
        to: claimed.proId,
        kind: "payout",
        title: "Payout approved",
        // "Approved", never "paid": the transfer is a separate step and has
        // not happened yet. Saying paid here is a promise the platform has
        // not kept, discoverable by the pro checking their bank.
        body: `${rupees(claimed.amountPaise)} approved and queued for transfer to your account.`,
        href: "/payouts",
      });
    } else skipped.push(id);
  }

  return { approved, skipped };
}

/**
 * Credits a payout's amount back to a pro's wallet, with the matching
 * notification. The one place either happens, used both by a same-request
 * rejection (`rejectPayout`) and by a webhook learning of a failure or
 * reversal after the fact (`applyWebhookOutcome`) — so the money-crediting
 * logic can't drift between those two paths.
 */
async function creditBackToWallet(
  proId: string,
  amountPaise: number,
  reason: string,
): Promise<void> {
  await notify({
    role: "pro",
    to: proId,
    kind: "payout",
    title: "Payout could not be sent",
    body: `${reason} ${rupees(amountPaise)} has been returned to your wallet.`,
    href: "/payouts",
  });

  await ProLedger.create({
    _id: newId("ple"),
    proId,
    kind: "adjustment",
    label: `Payout returned — ${reason}`,
    amountPaise,
    availableAt: new Date(),
    at: new Date(),
  });
}

/**
 * Get-or-create the RazorpayX fund account a payout should transfer to.
 *
 * Reads the cached id off `Pro.bank` first — set by a previous call to this
 * same function — and only talks to RazorpayX (unsealing the account number,
 * for a bank transfer) when there isn't one yet. The unsealed account number
 * therefore only ever touches network code once per pro per destination, not
 * on every withdrawal.
 *
 * Persists the Contact id **immediately after it's created**, separately
 * from the Fund Account id — if the Fund Account call then fails (a bad
 * IFSC, a network blip), the next attempt still reuses the Contact instead
 * of creating another orphan one at RazorpayX for every retry.
 */
async function resolveDestination(
  payout: PayoutDoc,
  pro: ProDoc,
): Promise<{ ok: true; fundAccountId: string } | { ok: false; reason: string }> {
  if (!pro.bank) return { ok: false, reason: "That pro has no bank details on file." };

  const cachedId =
    payout.method === "upi"
      ? pro.bank.razorpayUpiFundAccountId
      : pro.bank.razorpayBankFundAccountId;
  if (cachedId) return { ok: true, fundAccountId: cachedId };

  if (payout.method === "upi" && !pro.bank.upiId) {
    return { ok: false, reason: "That pro has no UPI id on file." };
  }

  const accountNumber =
    payout.method === "bank"
      ? ((await accountNumberForTransfer(payout.proId)) ?? undefined)
      : undefined;
  if (payout.method === "bank" && accountNumber === undefined) {
    return { ok: false, reason: "That pro's account number could not be read." };
  }

  let contactId = pro.bank.razorpayContactId;
  try {
    if (!contactId) {
      contactId = await razorpay.ensureContact({
        proId: payout.proId,
        beneficiaryName: pro.bank.accountName,
      });
      await Pro.updateOne(
        { _id: payout.proId },
        { $set: { "bank.razorpayContactId": contactId } },
      );
    }

    const fundAccountId = await razorpay.createFundAccount({
      contactId,
      beneficiaryName: pro.bank.accountName,
      mode: payout.method,
      ...(accountNumber === undefined ? {} : { accountNumber, ifsc: pro.bank.ifsc }),
      ...(pro.bank.upiId ? { upiId: pro.bank.upiId } : {}),
    });

    await Pro.updateOne(
      { _id: payout.proId },
      {
        $set:
          payout.method === "upi"
            ? { "bank.razorpayUpiFundAccountId": fundAccountId }
            : { "bank.razorpayBankFundAccountId": fundAccountId },
      },
    );

    return { ok: true, fundAccountId };
  } catch (err) {
    const reason =
      err instanceof Error
        ? err.message
        : "Could not set up that payout destination with RazorpayX.";
    return { ok: false, reason };
  }
}

export type PayPayoutResult =
  | { ok: true; status: "paid"; providerPayoutId: string; providerStatus: string }
  | { ok: true; status: "approved"; providerPayoutId: string; providerStatus: string }
  | { ok: false; reason: string };

/**
 * RazorpayX statuses that mean the transfer definitely will not land.
 *
 * `"failed"` belongs here as much as `"rejected"`/`"cancelled"` — all three
 * are terminal. Without it, a payout RazorpayX rejects *synchronously* as
 * `"failed"` would fall into the "accepted, awaiting confirmation" branch
 * below and sit there forever: no webhook ever arrives to resolve a status
 * that was already final at submission time.
 */
const TERMINAL_FAILURE = new Set(["failed", "rejected", "cancelled"]);

/**
 * Admin 18 — actually send an approved payout to the pro's bank.
 *
 * The money leaves CFC's RazorpayX account here, which is why this is its own
 * step rather than folded into approval: approving is an operator's decision,
 * sending is an irreversible transfer, and collapsing the two would make a
 * mis-click unrecoverable.
 *
 * Guarded on `approved`, so a double-tap cannot send twice. On a thrown
 * failure the payout keeps its `approved` status and records why — **it is
 * not marked failed**, because the money has not gone back to the pro's
 * wallet and `failed` is the state `rejectPayout` uses to mean exactly that.
 * An operator can retry once the cause is fixed.
 *
 * On a non-throwing response, the result is not automatically `paid`:
 * RazorpayX payouts are usually asynchronous, and a `queued`/`processing`
 * response only means the transfer was *accepted*, not that it landed. Only
 * a response RazorpayX itself reports as terminal — success or failure —
 * resolves the row here; anything else stays `approved` with the provider's
 * id/status attached, and the webhook (`applyWebhookOutcome`) confirms it
 * later.
 */
export async function payPayout(payoutId: string): Promise<PayPayoutResult> {
  const payout = await Payout.findOne({
    _id: payoutId,
    status: "approved",
  }).lean<PayoutDoc>();

  if (!payout) {
    return {
      ok: false,
      reason: "That payout is not approved, or has already been sent.",
    };
  }

  const pro = await Pro.findById(payout.proId).lean<ProDoc>();
  if (!pro?.bank) {
    return { ok: false, reason: "That pro has no bank details on file." };
  }

  const dest = await resolveDestination(payout, pro);
  if (!dest.ok) {
    // Same record-keeping as a failure from `razorpay.send()` below: an
    // operator or a pro asking support should find a reason on the row
    // without anyone reading a log, regardless of which step failed.
    await Payout.updateOne(
      { _id: payout._id, status: "approved" },
      { $set: { failureReason: dest.reason } },
    );
    return dest;
  }

  let result;
  try {
    result = await razorpay.send({
      reference: payout._id,
      amountPaise: payout.amountPaise,
      mode: payout.method,
      fundAccountId: dest.fundAccountId,
    });
  } catch (err) {
    const reason =
      err instanceof Error ? err.message : "The transfer could not be sent.";
    // Recorded on the row so an operator sees why without reading a log, and
    // so a pro asking support gets an answer. Status stays `approved`.
    await Payout.updateOne(
      { _id: payout._id, status: "approved" },
      { $set: { failureReason: reason } },
    );
    return { ok: false, reason };
  }

  if (result.providerStatus === "processed") {
    const sent = await Payout.findOneAndUpdate(
      { _id: payout._id, status: "approved" },
      {
        $set: {
          status: "paid",
          paidAt: new Date(),
          providerPayoutId: result.providerPayoutId,
          providerStatus: result.providerStatus,
        },
        $unset: { failureReason: "" },
      },
    ).lean<PayoutDoc>();

    // The transfer went out but someone else already moved the row.
    // Reported rather than swallowed: the money is gone and the record has
    // to be reconciled by hand.
    if (!sent) {
      return {
        ok: false,
        reason: `Transfer ${result.providerPayoutId} was sent but the payout record had already changed. Reconcile this by hand.`,
      };
    }

    await notify({
      role: "pro",
      to: payout.proId,
      kind: "payout",
      title: "Payout sent",
      body: `${rupees(payout.amountPaise)} has reached your ${
        payout.method === "upi" ? "UPI" : "bank account"
      }.`,
      href: "/payouts",
    });

    return { ok: true, status: "paid", ...result };
  }

  if (TERMINAL_FAILURE.has(result.providerStatus)) {
    await rejectPayout(
      payout._id,
      "system:razorpayx",
      `RazorpayX could not complete this transfer (${result.providerStatus}).`,
    );
    return {
      ok: false,
      reason: `RazorpayX reported this transfer as ${result.providerStatus}.`,
    };
  }

  // Accepted, not yet confirmed — `queued`, `processing`, or any other
  // non-terminal status. Status stays `approved`; the webhook confirms it.
  await Payout.updateOne(
    { _id: payout._id, status: "approved" },
    {
      $set: {
        providerPayoutId: result.providerPayoutId,
        providerStatus: result.providerStatus,
      },
    },
  );

  await notify({
    role: "pro",
    to: payout.proId,
    kind: "payout",
    title: "Payout on its way",
    body: `${rupees(payout.amountPaise)} is being sent to your ${
      payout.method === "upi" ? "UPI" : "bank account"
    } — we'll confirm once it lands.`,
    href: "/payouts",
  });

  return { ok: true, status: "approved", ...result };
}

/**
 * Admin 18 — reject a payout.
 *
 * **Returns the money to the wallet** with a compensating credit. The request
 * debited it, so a rejection that only changed a status would leave the pro's
 * money in neither the wallet nor a transfer.
 */
export async function rejectPayout(
  payoutId: string,
  by: string,
  reason: string,
): Promise<{ ok: boolean; reason?: string }> {
  const claimed = await Payout.findOneAndUpdate(
    { _id: payoutId, status: { $in: ["pending", "approved"] } },
    {
      $set: { status: "failed", failureReason: reason, approvedBy: by },
    },
  ).lean<PayoutDoc>();

  if (!claimed) return { ok: false, reason: "That payout is no longer open." };

  await creditBackToWallet(claimed.proId, claimed.amountPaise, reason);

  return { ok: true };
}

/**
 * Applied when RazorpayX's payout webhook (`routes/webhooks.ts`) reports an
 * outcome after `payPayout` already returned — the normal case, since most
 * payouts are asynchronous. All `Payout` mutation from a webhook lives here
 * so the route handler stays a thin signature-check-and-dispatch.
 *
 * Looks the row up by `referenceId` (the `Payout._id` RazorpayX echoes back
 * as `reference_id`) first, falling back to `providerPayoutId` in case that
 * ever comes back empty on a particular event.
 */
export async function applyWebhookOutcome(
  referenceId: string,
  providerPayoutId: string,
  event: string,
  providerStatus: string,
): Promise<void> {
  const payout =
    (await Payout.findById(referenceId).lean<PayoutDoc>()) ??
    (await Payout.findOne({ providerPayoutId }).lean<PayoutDoc>());

  if (!payout) {
    console.error(
      `[payout] webhook ${event} for unknown payout (reference=${referenceId}, provider=${providerPayoutId})`,
    );
    return;
  }

  if (event === "payout.processed") {
    // Guarded on `providerStatus` not already `processed`, not on `status`
    // — so a duplicate delivery (RazorpayX's webhooks are at-least-once) is
    // a silent no-op rather than a second notification.
    const updated = await Payout.findOneAndUpdate(
      { _id: payout._id, providerStatus: { $ne: "processed" } },
      {
        $set: { status: "paid", paidAt: new Date(), providerPayoutId, providerStatus },
        $unset: { failureReason: "" },
      },
    ).lean<PayoutDoc>();
    if (updated) {
      await notify({
        role: "pro",
        to: payout.proId,
        kind: "payout",
        title: "Payout sent",
        body: `${rupees(payout.amountPaise)} has reached your ${
          payout.method === "upi" ? "UPI" : "bank account"
        }.`,
        href: "/payouts",
      });
    }
    return;
  }

  if (event === "payout.failed" || event === "payout.rejected") {
    if (payout.status === "approved") {
      await rejectPayout(
        payout._id,
        "system:razorpayx",
        `RazorpayX could not complete this transfer (${providerStatus}).`,
      );
    } else {
      await Payout.updateOne({ _id: payout._id }, { $set: { providerStatus } });
    }
    return;
  }

  if (event === "payout.reversed") {
    // The one outcome that can arrive **after** `status` is already `"paid"`
    // — money was accepted, then bounced back from the bank days later.
    // Guarded on `providerStatus`, not `status`, so it still fires exactly
    // once regardless of the row's current status.
    const updated = await Payout.findOneAndUpdate(
      { _id: payout._id, providerStatus: { $ne: "reversed" } },
      {
        $set: {
          status: "failed",
          providerStatus: "reversed",
          failureReason: "RazorpayX reversed this transfer after it was sent.",
        },
      },
    ).lean<PayoutDoc>();
    if (updated) {
      // There's no admin-alert channel in this codebase to push to, and
      // this is the one outcome worth a human noticing unprompted.
      console.error(`[payout] REVERSED after paid — credited back. payoutId=${payout._id}`);
      await creditBackToWallet(
        payout.proId,
        payout.amountPaise,
        "RazorpayX reversed this transfer after it was sent.",
      );
    }
    return;
  }

  // An intermediate status (`initiated`, a repeat `queued`/`processing`, …) —
  // just record what RazorpayX reports now, no status change.
  await Payout.updateOne({ _id: payout._id }, { $set: { providerStatus } });
}

/**
 * Where a payout can go. Pro 24.
 *
 * Reads the pro's own bank record and shows **last four only**. The full
 * account number is encrypted at rest and opened by nothing but an actual
 * transfer.
 */
export async function payoutDestinations(proId: string): Promise<
  { kind: "bank" | "upi"; label: string; detail: string }[]
> {
  const pro = await Pro.findById(proId).lean<ProDoc>();
  if (!pro?.bank) return [];

  const out: { kind: "bank" | "upi"; label: string; detail: string }[] = [
    {
      kind: "bank",
      label: "Bank account",
      detail: `•••• ${pro.bank.accountLast4} · ${pro.bank.ifsc}`,
    },
  ];
  if (pro.bank.upiId) {
    out.push({ kind: "upi", label: "UPI", detail: pro.bank.upiId });
  }
  return out;
}

/**
 * The full account number, for an actual transfer.
 *
 * The **only** caller of this should be the Razorpay transfer itself. Kept here
 * rather than inline so there is one place to audit, and deliberately not
 * exposed through any route — nothing a browser can reach returns this.
 */
export async function accountNumberForTransfer(
  proId: string,
): Promise<string | null> {
  const pro = await Pro.findById(proId).select({ bank: 1 }).lean<ProDoc>();
  if (!pro?.bank) return null;
  return unseal(pro.bank.accountNumberSealed);
}
