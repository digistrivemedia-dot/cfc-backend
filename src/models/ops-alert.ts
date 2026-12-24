import { Schema, model } from "mongoose";

/**
 * A job-safety alert for an operator to work — same shape of problem as
 * `DispatchAlert`, different cause.
 *
 * One collection for both kinds rather than two, same reasoning as
 * `Notification`'s shared `kind` string: the two alerts are read by the same
 * queue, acknowledged the same way, and scoped to the same area-admin
 * pincodes. A row is never deleted on resolution — `acknowledgedAt` records
 * that an operator has dealt with it, so the history of what went wrong stays.
 */
export type OpsAlertKind = "job_overrun" | "pro_overstay";

export interface OpsAlertDoc {
  _id: string;
  kind: OpsAlertKind;

  bookingId: string;
  bookingReference: string;
  serviceName: string;
  area: string;
  /** For area-admin scoping — the same field `scopeArea` filters bookings on. */
  pincode: string;

  proId: string | null;
  proName: string | null;

  /** The human-readable "why", rendered as-is in the queue. */
  detail: string;

  acknowledgedAt?: Date;
  acknowledgedBy?: string;
  at: Date;
}

const opsAlertSchema = new Schema<OpsAlertDoc>(
  {
    _id: { type: String },
    kind: { type: String, required: true, enum: ["job_overrun", "pro_overstay"] },
    bookingId: { type: String, required: true, index: true },
    bookingReference: { type: String, required: true },
    serviceName: { type: String, required: true },
    area: { type: String, default: "" },
    pincode: { type: String, default: "" },
    proId: { type: String, default: null },
    proName: { type: String, default: null },
    detail: { type: String, required: true },
    acknowledgedAt: { type: Date },
    acknowledgedBy: { type: String },
    at: { type: Date, default: Date.now, index: true },
  },
  { versionKey: false },
);

/** One live alert of each kind per booking — a second overrun sweep must not stack duplicates. */
opsAlertSchema.index({ bookingId: 1, kind: 1 }, { unique: true });

export const OpsAlert = model<OpsAlertDoc>("OpsAlert", opsAlertSchema);
