import { Schema, model } from "mongoose";
import type { MerchantApprovalStatus } from "@cfc/types";
import { MERCHANT_APPROVAL_STATUSES } from "@cfc/types";

/**
 * A merchant (material supplier) account.
 *
 * Created only by an admin — there is no self-service registration path on the
 * server, matching the product decision that a shop joins by CFC adding it, not
 * by signing up. A created merchant is immediately `approved`: the only status
 * change an admin makes afterwards is suspending one.
 */

/** A fixed, CFC-maintained taxonomy. See `MERCHANT_CATEGORIES` below. */
export interface MerchantCategorySub {
  id: string;
  name: string;
}

export interface MerchantDoc {
  _id: string;
  shopName: string;
  ownerName: string;
  /** The sign-in identity. Unique — one shop, one number. */
  phone: string;
  addressLine: string;
  /** Matched against a booking's own `address.area` to route requests here. */
  area: string;
  city: string;
  pincode: string;
  categoryIds: string[];
  openTime: string;
  closeTime: string;
  status: MerchantApprovalStatus;
  acceptingRequests: boolean;
  /** Shown on the shop's invoices. Optional — null until the shop uploads one. */
  logoPath: string | null;
  /** The shop's own payment QR, photographed/uploaded as-is. Optional. */
  qrCodePath: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const merchantSchema = new Schema<MerchantDoc>(
  {
    _id: { type: String },
    shopName: { type: String, required: true, trim: true },
    ownerName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, unique: true },
    addressLine: { type: String, required: true, trim: true },
    area: { type: String, required: true, index: true },
    city: { type: String, required: true, trim: true },
    pincode: { type: String, required: true, trim: true },
    categoryIds: { type: [String], default: [] },
    openTime: { type: String, default: "09:00" },
    closeTime: { type: String, default: "20:00" },
    status: {
      type: String,
      required: true,
      enum: MERCHANT_APPROVAL_STATUSES,
      default: "approved",
    },
    acceptingRequests: { type: Boolean, default: true },
    logoPath: { type: String, default: null },
    qrCodePath: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);

export const Merchant = model<MerchantDoc>("Merchant", merchantSchema);

/**
 * The fixed category list. Not admin-editable — the taxonomy a shop supplies
 * against does not change often enough to need a management screen, and one
 * shared constant is what both the admin "add a shop" form and the merchant's
 * own profile render from.
 */
export const MERCHANT_CATEGORIES: MerchantCategorySub[] = [
  { id: "electrical", name: "Electrical" },
  { id: "plumbing", name: "Plumbing" },
  { id: "hardware", name: "General hardware" },
  { id: "paint", name: "Paint & finishes" },
  { id: "sanitary", name: "Sanitary ware" },
  { id: "carpentry", name: "Carpentry & timber" },
  { id: "appliances", name: "AC & appliances" },
  { id: "tiles", name: "Tiles & flooring" },
];
