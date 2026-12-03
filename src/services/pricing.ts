import type { PriceBreakdown } from "@cfc/types";
import type { ServiceDoc } from "../models/catalog";

/**
 * What a customer pays, itemised.
 *
 * ## The platform fee and its GST are no longer added to the customer's bill
 *
 * They used to be: `service.platformFeePaise` plus CGST 9% + SGST 9% on it
 * were added on top of the service price, so a ₹599 service became ₹656.82.
 * The client's instruction is that the quoted price is what the customer
 * pays, full stop — CFC's commission comes out the other end instead, when
 * the pro is settled.
 *
 * **It already does.** `grossFor()` in `job-lifecycle.ts` computes the pro's
 * gross from `servicePaise` alone — it never included the platform fee or its
 * GST, even before this change — and `settle()` deducts GST (`PRO_GST_BPS`,
 * fixed at 18%) and the admin's platform fee (`Settings.platformFeeBps`) from
 * *that* gross before anything is credited to the pro's wallet. So on a ₹599
 * booking: the customer pays ₹599, and the pro's settlement is ₹599 less 18%
 * GST less the platform fee — the deduction happens once, on the pro's side,
 * not twice.
 *
 * `platformFeePaise`, `cgstPaise` and `sgstPaise` stay on `PriceBreakdown`
 * only so every existing reader — the invoice screen, the admin GST report,
 * the revenue reports — keeps its shape. They are always zero for a booking
 * priced from here now. A booking priced before this change keeps whatever
 * was actually charged on it, frozen on the booking the same way a settled
 * job keeps the commission rate it was settled at — this only changes what
 * new bookings compute.
 *
 * The rules that still apply:
 *
 * - **The discount comes off the work.** A coupon discounts the service and
 *   its add-ons.
 * - **A discount never exceeds the work it applies to**, or the total goes
 *   negative and the customer is owed money for booking.
 * - **Quantity multiplies only the work.** The visit charge covers getting a
 *   pro to the door; it does not happen twice because someone asked for two
 *   bathrooms cleaned in one visit.
 * - **Add-ons are charged once per booking, not per unit.** Someone booking
 *   three ACs and one deep-clean wants one deep clean.
 */

export interface PriceInput {
  service: Pick<
    ServiceDoc,
    "basePricePaise" | "platformFeePaise" | "visitChargePaise" | "variants" | "addOns"
  >;
  /** The chosen variant, or null for the service's default. */
  variantId?: string | null;
  /** Ids of the chosen add-ons. */
  addOnIds?: string[];
  discountPaise?: number;
  quantity?: number;
  /** Set when a city override applies. Replaces the base price. */
  overrideBasePricePaise?: number | undefined;
}

export function priceBooking(input: PriceInput): PriceBreakdown {
  const { service } = input;

  const base = input.overrideBasePricePaise ?? service.basePricePaise;
  const visitChargePaise = service.visitChargePaise;

  // No variant chosen falls back to the one marked default, which is how the
  // customer's screen pre-selects it — so an unspecified variant prices the
  // same as the one they are looking at.
  const variant =
    service.variants.find((v) => v.id === input.variantId) ??
    service.variants.find((v) => v.isDefault);
  const variantDeltaPaise = variant?.priceDeltaPaise ?? 0;

  const chosenIds = new Set(input.addOnIds ?? []);
  const addOnsPaise = service.addOns
    .filter((a) => chosenIds.has(a.id) && a.active)
    .reduce((sum, a) => sum + a.pricePaise, 0);

  const units = Math.max(1, Math.floor(input.quantity ?? 1));
  const servicePaise = (base + variantDeltaPaise) * units;
  const extrasPaise = Math.max(0, addOnsPaise);

  const capped = Math.min(
    Math.max(0, input.discountPaise ?? 0),
    servicePaise + extrasPaise,
  );

  return {
    servicePaise,
    addOnsPaise: extrasPaise,
    visitChargePaise,
    // No longer charged to the customer — see the file header. Kept at zero
    // rather than dropped from the shape, so the invoice screen and the admin
    // reports that still read these fields do not need their own change.
    platformFeePaise: 0,
    discountPaise: capped,
    cgstPaise: 0,
    sgstPaise: 0,
    totalPaise: servicePaise + extrasPaise - capped + visitChargePaise,
  };
}

/**
 * The duration a visit is expected to take, for the slot grid and the pro.
 *
 * Variant duration plus every chosen add-on's extra time. An add-on that adds
 * thirty minutes has to move the arrival window, or the next booking overlaps.
 */
export function durationMinutes(input: PriceInput): number {
  const { service } = input;
  const variant =
    service.variants.find((v) => v.id === input.variantId) ??
    service.variants.find((v) => v.isDefault);

  const chosenIds = new Set(input.addOnIds ?? []);
  const extra = service.addOns
    .filter((a) => chosenIds.has(a.id) && a.active)
    .reduce((sum, a) => sum + a.durationMinutes, 0);

  return (variant?.durationMinutes ?? 60) + extra;
}
