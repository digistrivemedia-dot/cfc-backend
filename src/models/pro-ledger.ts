import { Schema, model } from "mongoose";

/**
 * The pro's wallet. Pro 19–24, Admin 16.
 *
 * Append-only and derived, like the customer wallet — nothing here is ever
 * updated or deleted, and a correction is a new compensating row. Two sources
 * for one balance is how a wallet screen comes to disagree with its own
 * statement.
 *
 * ## This collection is money the pro already has
 *
 * A completed job does **not** write a row here. It used to: completion
 * credited the wallet with a 48-hour hold and nobody in the loop. Settlement
 * is now released by an admin (`settlePro`), and only that writes the credit —
 * so a row existing here means CFC has decided to pay it, and the balance
 * below is genuinely the pro's.
 *
 * What a job is *owed* before release lives on `Booking.settlement`
 * (`netPaise` less `creditedPaise`) and nowhere else. The two must not be
 * added together anywhere: one is money held, the other is money promised.
 */

export interface ProLedgerDoc {
  _id: string;
  proId: string;

  /**
   * `credit` is a settlement an admin released — one row per transfer, which
   * may cover several jobs. `penalty` and `adjustment` are the admin's too.
   * `payout` is money leaving the wallet.
   */
  kind: "credit" | "penalty" | "adjustment" | "payout";

  /** What the row is, in the pro's own statement. */
  label: string;

  /**
   * **Signed.** Positive for a credit, negative for anything that reduces the
   * balance — so a balance is a sum rather than a switch on `kind`, and the
   * arithmetic cannot disagree with the label.
   */
  amountPaise: number;

  /**
   * The job figures behind a credit, when it covers exactly one job.
   *
   * Left unset on a transfer spanning several, because a single gross or fee
   * for a batch would be a figure that belongs to no job — the per-job
   * breakdown is on the bookings, and the admin settlement view reads it from
   * there.
   */
  grossPaise?: number;
  /** GST taken from the gross, fixed at `PRO_GST_BPS`. */
  gstPaise?: number;
  /** CFC's platform fee, at the rate configured when the job settled. */
  feePaise?: number;
  bookingId?: string;
  bookingReference?: string;

  /**
   * When this becomes withdrawable. **Now, for everything written today.**
   *
   * It encoded the old 48-hour hold on a credit. Nothing is held any more:
   * money only reaches this collection once an admin has released it, and
   * releasing it while keeping it unwithdrawable would be two waits for one
   * decision. Kept because rows written under the old rule still carry a real
   * date, and `proBalance` must keep honouring those rather than silently
   * making them withdrawable early.
   */
  availableAt: Date;

  at: Date;
}

const proLedgerSchema = new Schema<ProLedgerDoc>(
  {
    _id: { type: String },
    proId: { type: String, required: true, index: true },
    kind: {
      type: String,
      required: true,
      enum: ["credit", "penalty", "adjustment", "payout"],
    },
    label: { type: String, required: true },
    amountPaise: { type: Number, required: true },
    grossPaise: { type: Number },
    gstPaise: { type: Number },
    feePaise: { type: Number },
    bookingId: { type: String },
    bookingReference: { type: String },
    availableAt: { type: Date, required: true, index: true },
    at: { type: Date, default: Date.now, index: true },
  },
  { versionKey: false },
);

proLedgerSchema.index({ proId: 1, at: -1 });

/**
 * There is deliberately **no** unique index on (proId, bookingId, kind).
 *
 * One stood here, enforcing a single credit per job, back when completing a
 * job credited the wallet directly. Settlement is now released by an admin as
 * **one row per transfer spanning several jobs** and carrying no `bookingId`,
 * so that index rejected every transfer after a pro's first — Mongo reads two
 * missing `bookingId`s as the same null. `db.ts` drops it from databases that
 * still carry it.
 *
 * The protection it gave has not been dropped with it, only moved somewhere
 * stricter: a transfer advances each job's `Booking.settlement.creditedPaise`
 * with a guarded atomic update, so the same money cannot be released twice.
 */

export const ProLedger = model<ProLedgerDoc>("ProLedger", proLedgerSchema);

/**
 * What is in the wallet, and what of it can be withdrawn now.
 *
 * `heldPaise` covers rows still dated forward — only ones written under the
 * old 48-hour rule, since a released settlement is withdrawable at once. It
 * is reported apart from `availablePaise` and **never summed with it**:
 * showing a pro money they cannot take produces a support call the moment
 * they try.
 *
 * Neither figure is what CFC still *owes*. That is the settlement queue
 * (`settlementQueue` in `services/earnings.ts`), which reads the bookings.
 */
export async function proBalance(proId: string): Promise<{
  availablePaise: number;
  heldPaise: number;
}> {
  const now = new Date();

  const [available, held] = await Promise.all([
    ProLedger.aggregate<{ total: number }>([
      { $match: { proId, availableAt: { $lte: now } } },
      { $group: { _id: null, total: { $sum: "$amountPaise" } } },
    ]),
    ProLedger.aggregate<{ total: number }>([
      // Credits only: a held penalty is not a thing, and a held payout would
      // double-count money already on its way out.
      { $match: { proId, kind: "credit", availableAt: { $gt: now } } },
      { $group: { _id: null, total: { $sum: "$amountPaise" } } },
    ]),
  ]);

  return {
    availablePaise: available[0]?.total ?? 0,
    heldPaise: held[0]?.total ?? 0,
  };
}
