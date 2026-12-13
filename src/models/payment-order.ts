import { Schema, model } from "mongoose";
import type { PriceBreakdown } from "@cfc/types";
import type { AddressSub } from "./customer";

/**
 * A Razorpay Checkout order CFC created, and what to do once it's paid.
 *
 * Money is server-authoritative here the same way a booking's price is: the
 * amount is frozen on this row at order-creation time, from a figure the
 * server computed itself (never from the client), and verification settles
 * exactly that amount — never whatever the client claims it paid.
 */

/**
 * Everything `POST /consumer/bookings` needs to create the booking, frozen
 * at order-creation time.
 *
 * Only for `purpose: "booking_create"` — the booking does not exist yet when
 * this order opens (unlike `booking_pay`, which pays off a booking that
 * already does), so there is nothing to re-derive from at verify time. The
 * address and price breakdown are **snapshots**, the same reasoning a
 * booking's own frozen `address`/`breakdown` already uses: a customer
 * editing their address mid-Checkout must not change what a job the pro
 * already has instructions for actually points to.
 */
export interface PendingBookingDraft {
  serviceId: string;
  serviceName: string;
  variantId: string | null;
  variantName: string | null;
  addOnIds: string[];
  quantity: number;
  scheduledAt: Date;
  durationMinutes: number;
  address: AddressSub;
  breakdown: PriceBreakdown;
  couponCode: string | null;
  notes: string | null;
  customerName: string;
  customerPhone: string;
  /** Composite key already includes the customer id — see `POST /`'s own use of it. */
  idempotencyKey?: string;
}

export interface PaymentOrderDoc {
  _id: string;
  customerId: string;
  purpose: "wallet_topup" | "booking_pay" | "booking_create";
  amountPaise: number;
  razorpayOrderId: string;
  /** Set for `booking_pay` up front, and for `booking_create` once the booking exists. */
  bookingId?: string;
  /** Only for `purpose: "booking_create"`. */
  bookingDraft?: PendingBookingDraft;
  status: "created" | "paid" | "failed";
  razorpayPaymentId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const paymentOrderSchema = new Schema<PaymentOrderDoc>(
  {
    _id: { type: String },
    customerId: { type: String, required: true, index: true },
    purpose: {
      type: String,
      required: true,
      enum: ["wallet_topup", "booking_pay", "booking_create"],
    },
    amountPaise: { type: Number, required: true },
    razorpayOrderId: { type: String, required: true, unique: true },
    bookingId: { type: String },
    // Mixed rather than a mirrored sub-schema: this is written in exactly one
    // place (`POST /consumer/bookings/order`) from values already validated
    // against the real `AddressSub`/`PriceBreakdown` shapes there, so a
    // second schema here would only be one more place for the two to drift.
    bookingDraft: { type: Schema.Types.Mixed },
    status: {
      type: String,
      required: true,
      enum: ["created", "paid", "failed"],
      default: "created",
    },
    razorpayPaymentId: { type: String },
  },
  { timestamps: true, versionKey: false },
);

export const PaymentOrder = model<PaymentOrderDoc>("PaymentOrder", paymentOrderSchema);
