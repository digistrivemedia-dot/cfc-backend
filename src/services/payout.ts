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
 * Admin 18 — actually send an approved payout to the pro's bank.
 *
 * The money leaves CFC's RazorpayX account here, which is why this is its own
 * step rather than folded into approval: approving is an operator's decision,
 * sending is an irreversible transfer, and collapsing the two would make a
 * mis-click unrecoverable.
 *
 * Guarded on `approved`, so a double-tap cannot send twice. On failure the
 * payout keeps its `approved` status and records why — **it is not marked
 * failed**, because the money has not gone back to the pro's wallet and
 * `failed` is the state `rejectPayout` uses to mean exactly that. An operator
 * can retry once the cause is fixed.
 */
export async function payPayout(
  payoutId: string,
): Promise<{ ok: true; providerPayoutId: string } | { ok: false; reason: string }> {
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

  // Opened only here, for the transfer itself — see the note on
  // `accountNumberForTransfer`.
  const accountNumber =
    payout.method === "bank"
      ? ((await accountNumberForTransfer(payout.proId)) ?? undefined)
      : undefined;

  if (payout.method === "bank" && accountNumber === undefined) {
    return { ok: false, reason: "That pro's account number could not be read." };
  }

  let result;
  try {
    result = await razorpay.send({
      reference: payout._id,
      amountPaise: payout.amountPaise,
      mode: payout.method,
      beneficiaryName: pro.bank.accountName,
      ...(accountNumber === undefined ? {} : { accountNumber }),
      ...(pro.bank.ifsc ? { ifsc: pro.bank.ifsc } : {}),
      ...(pro.bank.upiId ? { upiId: pro.bank.upiId } : {}),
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

  const sent = await Payout.findOneAndUpdate(
    { _id: payout._id, status: "approved" },
    {
      $set: { status: "paid", paidAt: new Date() },
      $unset: { failureReason: "" },
    },
  ).lean<PayoutDoc>();

  // The transfer went out but someone else already moved the row. Reported
  // rather than swallowed: the money is gone and the record has to be
  // reconciled by hand.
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
    body: `${rupees(payout.amountPaise)} is on its way to your ${
      payout.method === "upi" ? "UPI" : "bank account"
    }.`,
    href: "/payouts",
  });

  return { ok: true, providerPayoutId: result.providerPayoutId };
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

  await notify({
    role: "pro",
    to: claimed.proId,
    kind: "payout",
    title: "Payout could not be sent",
    body: `${reason} ${rupees(claimed.amountPaise)} has been returned to your wallet.`,
    href: "/payouts",
  });

  await ProLedger.create({
    _id: newId("ple"),
    proId: claimed.proId,
    kind: "adjustment",
    label: `Payout returned — ${reason}`,
    amountPaise: claimed.amountPaise,
    availableAt: new Date(),
    at: new Date(),
  });

  return { ok: true };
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
