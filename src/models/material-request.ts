import { Schema, model } from "mongoose";

/**
 * A material request — the material lines of an accepted quotation, as the
 * area's merchants see them.
 *
 * **One document per job, not one per shop.** A line is claimed by exactly one
 * merchant (`claimedByMerchantId`), first to claim it, and a line nobody has
 * claimed stays visible to every approved, accepting shop in the request's
 * area until one of them does. There is no admin re-routing step and no
 * sequential hand-off to "the next shop" — every eligible shop sees the same
 * open lines at once, which is the whole difference from the single-assignee
 * model this replaces.
 *
 * Readiness and collection are tracked **per line**, because the five lines of
 * one request can end up split across three different shops, each preparing
 * and handing over their own portion independently. The pro collects from
 * whichever shops end up holding a claim — there is no pickup routing here,
 * by design: the pro calls and collects.
 */

export interface MaterialRequestLineSub {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  /** CFC's estimate, from the approved quotation. */
  costPaise: number;
  claimedByMerchantId: string | null;
  /** The claiming shop's own price per unit. Null until claimed. */
  merchantCostPaise: number | null;
  /**
   * A shop's counter-price, awaiting the customer's decision — an
   * alternative to claiming outright at `costPaise`. Only one shop's
   * proposal can be pending on a line at a time.
   *
   * Still claimable at `costPaise` by any shop while this is set: whoever
   * claims it first — at the listed price — wins the line, which clears
   * this silently (`routes/merchant/requests.ts`, the `/accept` handler).
   */
  proposedPriceByMerchantId: string | null;
  proposedPricePaise: number | null;
  proposedAt: Date | null;
  readyAt: Date | null;
  collectedAt: Date | null;
}

const lineSchema = new Schema<MaterialRequestLineSub>(
  {
    id: { type: String, required: true },
    description: { type: String, required: true },
    quantity: { type: Number, required: true },
    unit: { type: String, required: true },
    costPaise: { type: Number, required: true },
    claimedByMerchantId: { type: String, default: null },
    merchantCostPaise: { type: Number, default: null },
    proposedPriceByMerchantId: { type: String, default: null },
    proposedPricePaise: { type: Number, default: null },
    proposedAt: { type: Date, default: null },
    readyAt: { type: Date, default: null },
    collectedAt: { type: Date, default: null },
  },
  { _id: false },
);

export interface MaterialRequestDeclineSub {
  merchantId: string;
  reason: string;
  at: Date;
}

const declineSchema = new Schema<MaterialRequestDeclineSub>(
  {
    merchantId: { type: String, required: true },
    reason: { type: String, default: "" },
    at: { type: Date, required: true },
  },
  { _id: false },
);

export interface MaterialRequestDoc {
  _id: string;
  bookingId: string;
  quotationId: string;
  jobRef: string;
  serviceName: string;
  /** Matched against an approved, accepting merchant's own `area`. */
  area: string;
  proId: string;
  proName: string;
  proNotes: string;
  lines: MaterialRequestLineSub[];
  /** Shops that chose not to supply anything here. Hides it from their queue. */
  declinedBy: MaterialRequestDeclineSub[];
  createdAt: Date;
  updatedAt: Date;
}

const materialRequestSchema = new Schema<MaterialRequestDoc>(
  {
    _id: { type: String },
    bookingId: { type: String, required: true, index: true },
    quotationId: { type: String, required: true, index: true },
    jobRef: { type: String, required: true },
    serviceName: { type: String, required: true },
    area: { type: String, required: true, index: true },
    proId: { type: String, required: true },
    proName: { type: String, default: "" },
    proNotes: { type: String, default: "" },
    lines: { type: [lineSchema], default: [] },
    declinedBy: { type: [declineSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);

export const MaterialRequest = model<MaterialRequestDoc>(
  "MaterialRequest",
  materialRequestSchema,
);
