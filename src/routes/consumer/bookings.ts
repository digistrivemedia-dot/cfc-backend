import { Router } from "express";
import type { BookingStatus, PriceBreakdown } from "@cfc/types";
import { env } from "../../env";
import { badRequest, conflict, forbidden, notConfigured, notFound } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { Service, type ServiceDoc } from "../../models/catalog";
import { Customer, type AddressSub, type CustomerDoc } from "../../models/customer";
import {
  PaymentOrder,
  type PaymentOrderDoc,
  type PendingBookingDraft,
} from "../../models/payment-order";
import { createOrder, verifySignature } from "../../services/razorpay-checkout";
import {
  Booking,
  canTransition,
  newReference,
  type BookingDoc,
} from "../../models/booking";
import { Coupon, redeemCoupon, releaseCoupon, type CouponDoc } from "../../models/coupon";
import { WalletEntry, walletBalance } from "../../models/wallet";
import { Pro, ratingOf, type ProDoc } from "../../models/pro";
import { trackingFor } from "../../services/job-lifecycle";
import { newId } from "../../models/id";
import { durationMinutes, priceBooking } from "../../services/pricing";
import { dispatch } from "../../services/dispatch";
import { getSettings } from "../../models/settings";
import { Quotation, type QuotationDoc } from "../../models/quotation";
import { materialSuppliersFor } from "./quotations";
import { OpsAlert } from "../../models/ops-alert";

/** Paise as plain rupees, for a timeline label. */
function rupeesOf(paise: number): string {
  return `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
}
import { PUBLIC_PREFIX } from "../../uploads";

/**
 * Customer 18–30 — pricing a booking, placing it, and the customer's own list.
 *
 * The rule that shapes this whole file: **money is server-authoritative.** The
 * client prices a draft for display, and the server recomputes and uses its own
 * number. A total sent by a browser is never trusted — it is the one field
 * someone has a direct financial reason to tamper with.
 */
export const consumerBookingRouter = Router();

consumerBookingRouter.use(requireAuth, (req, _res, next) => {
  if (actorOf(req).role !== "customer") {
    next(forbidden());
    return;
  }
  next();
});

async function loadCustomer(id: string): Promise<CustomerDoc> {
  const found = await Customer.findById(id).lean<CustomerDoc>();
  if (!found) throw notFound("That account no longer exists.");
  return found;
}

async function loadService(id: unknown): Promise<ServiceDoc> {
  if (typeof id !== "string" || id === "") {
    throw badRequest("Which service?", "MISSING_SERVICE");
  }
  const found = await Service.findById(id).lean<ServiceDoc>();
  if (!found) throw notFound("That service is not available.");
  if (!found.active) throw notFound("That service is not available.");
  return found;
}

function strList(body: unknown, field: string): string[] {
  const raw = (body as Record<string, unknown> | undefined)?.[field];
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

/**
 * The city override, if one applies to this customer's chosen address.
 *
 * Admin 28 allows one city to override a service's base price. Read here rather
 * than in the pricing function so the pricing stays a pure calculation.
 */
function overrideFor(
  service: ServiceDoc,
  address: AddressSub | undefined,
): number | undefined {
  if (!service.cityOverride || !address) return undefined;
  return service.cityOverride.city.toLowerCase() === address.city.toLowerCase()
    ? service.cityOverride.basePricePaise
    : undefined;
}

// -- Pricing (Customer 18) ----------------------------------------------------

/**
 * Prices a draft. Customer 18.
 *
 * The client calls this to show a summary; `POST /` recomputes from the same
 * function before writing anything, so the two cannot disagree and the
 * displayed figure is the one charged.
 */
consumerBookingRouter.post("/price", async (req, res) => {
  const customer = await loadCustomer(actorOf(req).id);
  const service = await loadService((req.body as { serviceId?: unknown })?.serviceId);

  const addressId = (req.body as { addressId?: unknown })?.addressId;
  const address = customer.addresses.find((a) => a.id === addressId);

  const couponCode = (req.body as { couponCode?: unknown })?.couponCode;
  const discountPaise =
    typeof couponCode === "string" && couponCode.trim() !== ""
      ? (await evaluateCoupon(couponCode, customer, service, req.body)).discountPaise
      : 0;

  const breakdown = priceBooking({
    service,
    variantId: (req.body as { variantId?: unknown })?.variantId as string | null,
    addOnIds: strList(req.body, "addOnIds"),
    quantity: Number((req.body as { quantity?: unknown })?.quantity) || 1,
    discountPaise,
    overrideBasePricePaise: overrideFor(service, address),
  });

  res.json(breakdown);
});

// -- Coupons (Customer 19) ----------------------------------------------------

type CouponFailure =
  | "unknown"
  | "expired"
  | "exhausted"
  | "min-order"
  | "service"
  | "area"
  | "first-booking"
  | "per-customer";

/**
 * Checks a code against a draft, and says **why** when it fails.
 *
 * Every restriction is enforced and the reason is named, because "invalid code"
 * is the least useful message a checkout can give: a customer told they are
 * ₹200 short of the minimum will add something, a customer told "invalid"
 * leaves. The six original reasons are preserved and two added for the
 * restrictions Admin 36 allows.
 */
async function evaluateCoupon(
  code: string,
  customer: CustomerDoc,
  service: ServiceDoc,
  body: unknown,
): Promise<{
  ok: boolean;
  reason?: CouponFailure;
  discountPaise: number;
  coupon?: CouponDoc;
}> {
  const found = await Coupon.findOne({
    code: code.trim().toUpperCase(),
    active: true,
  }).lean<CouponDoc>();

  if (!found) return { ok: false, reason: "unknown", discountPaise: 0 };
  if (found.expiresAt.getTime() < Date.now()) {
    return { ok: false, reason: "expired", discountPaise: 0, coupon: found };
  }
  if (found.maxUses > 0 && found.usedCount >= found.maxUses) {
    return { ok: false, reason: "exhausted", discountPaise: 0, coupon: found };
  }

  // Priced without a discount first, so the minimum-order test runs against
  // what the customer would actually pay rather than the headline price.
  const addressId = (body as { addressId?: unknown })?.addressId;
  const address = customer.addresses.find((a) => a.id === addressId);
  const undiscounted = priceBooking({
    service,
    variantId: (body as { variantId?: unknown })?.variantId as string | null,
    addOnIds: strList(body, "addOnIds"),
    quantity: Number((body as { quantity?: unknown })?.quantity) || 1,
    overrideBasePricePaise: overrideFor(service, address),
  });

  // The work, not the total: a coupon discounts the service and its add-ons.
  const workPaise = undiscounted.servicePaise + undiscounted.addOnsPaise;

  const r = found.restrictions;
  if (r.minOrderPaise > 0 && undiscounted.totalPaise < r.minOrderPaise) {
    return { ok: false, reason: "min-order", discountPaise: 0, coupon: found };
  }
  if (r.serviceIds.length > 0 && !r.serviceIds.includes(service._id)) {
    return { ok: false, reason: "service", discountPaise: 0, coupon: found };
  }
  if (r.areas.length > 0 && (!address || !r.areas.includes(address.area))) {
    return { ok: false, reason: "area", discountPaise: 0, coupon: found };
  }

  if (found.firstBookingOnly) {
    const previous = await Booking.countDocuments({
      customerId: customer._id,
      status: { $ne: "cancelled" },
    });
    if (previous > 0) {
      return { ok: false, reason: "first-booking", discountPaise: 0, coupon: found };
    }
  }

  if (r.perCustomerLimit > 0) {
    const used = await Booking.countDocuments({
      customerId: customer._id,
      couponCode: found.code,
      status: { $ne: "cancelled" },
    });
    if (used >= r.perCustomerLimit) {
      return { ok: false, reason: "per-customer", discountPaise: 0, coupon: found };
    }
  }

  const raw =
    found.discountType === "percent"
      ? Math.round((workPaise * found.discountValue) / 100)
      : found.discountValue;

  // A percentage coupon can carry a rupee ceiling — "20% off up to ₹300".
  const capped = r.maxDiscountPaise > 0 ? Math.min(raw, r.maxDiscountPaise) : raw;

  return {
    ok: true,
    // Never more than the work it applies to, or the total goes negative.
    discountPaise: Math.min(capped, workPaise),
    coupon: found,
  };
}

consumerBookingRouter.post("/coupon", async (req, res) => {
  const customer = await loadCustomer(actorOf(req).id);
  const service = await loadService((req.body as { serviceId?: unknown })?.serviceId);
  const code = (req.body as { code?: unknown })?.code;

  if (typeof code !== "string" || code.trim() === "") {
    throw badRequest("Enter a code.", "MISSING_CODE");
  }

  const result = await evaluateCoupon(code, customer, service, req.body);

  res.json({
    ok: result.ok,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.ok ? { discountPaise: result.discountPaise } : {}),
    ...(result.coupon
      ? {
          coupon: {
            id: result.coupon._id,
            code: result.coupon.code,
            discountType: result.coupon.discountType,
            discountValue: result.coupon.discountValue,
            maxUses: result.coupon.maxUses,
            usedCount: result.coupon.usedCount,
            expiresAt: result.coupon.expiresAt.toISOString(),
            firstBookingOnly: result.coupon.firstBookingOnly,
            restrictions: {
              areas: result.coupon.restrictions.areas,
              serviceNames: [],
              minOrderPaise: result.coupon.restrictions.minOrderPaise,
              maxDiscountPaise: result.coupon.restrictions.maxDiscountPaise,
              perCustomerLimit: result.coupon.restrictions.perCustomerLimit,
            },
            active: result.coupon.active,
          },
        }
      : {}),
  });
});

/** Coupons a customer can see and tap, rather than having to know the code. */
consumerBookingRouter.get("/coupons", async (_req, res) => {
  const rows = await Coupon.find({
    active: true,
    expiresAt: { $gt: new Date() },
    $expr: {
      $or: [{ $eq: ["$maxUses", 0] }, { $lt: ["$usedCount", "$maxUses"] }],
    },
  }).lean<CouponDoc[]>();

  res.json(
    rows.map((c) => ({
      id: c._id,
      code: c.code,
      discountType: c.discountType,
      discountValue: c.discountValue,
      maxUses: c.maxUses,
      usedCount: c.usedCount,
      expiresAt: c.expiresAt.toISOString(),
      firstBookingOnly: c.firstBookingOnly,
      restrictions: {
        areas: c.restrictions.areas,
        serviceNames: [],
        minOrderPaise: c.restrictions.minOrderPaise,
        maxDiscountPaise: c.restrictions.maxDiscountPaise,
        perCustomerLimit: c.restrictions.perCustomerLimit,
      },
      active: c.active,
    })),
  );
});

// -- Placing a booking (Customer 20, 21) --------------------------------------

/** The composite idempotency key used everywhere a booking is created from one. */
function idempotencyKeyFor(customerId: string, body: Record<string, unknown>): string | undefined {
  return typeof body["idempotencyKey"] === "string" && body["idempotencyKey"] !== ""
    ? `${customerId}:${body["idempotencyKey"]}`
    : undefined;
}

/**
 * Parses and validates everything about a booking request that doesn't
 * depend on *how* it's paid for — service, address, slot, add-ons, coupon.
 *
 * Shared by the direct cash/wallet path below and the Razorpay order-based
 * online path, so the two cannot drift on what counts as a valid booking
 * request. Neither redeems the coupon here — that happens once, at the
 * point money is actually about to move (synchronously below, or at
 * `/order/:orderId/verify` for the online path), for the same reason
 * `evaluateCoupon` vs `redeemCoupon` are already two different calls on
 * `/price`.
 */
async function resolveBookingDraft(customer: CustomerDoc, body: Record<string, unknown>) {
  const service = await loadService(body["serviceId"]);

  const addressId = body["addressId"];
  const address = customer.addresses.find((a) => a.id === addressId);
  if (!address) {
    throw badRequest("Choose an address for this booking.", "MISSING_ADDRESS");
  }

  const startsAtRaw = body["startsAt"];
  if (typeof startsAtRaw !== "string" || Number.isNaN(Date.parse(startsAtRaw))) {
    throw badRequest("Choose an arrival time.", "MISSING_SLOT");
  }
  const scheduledAt = new Date(startsAtRaw);
  if (scheduledAt.getTime() < Date.now()) {
    // A slot in the past is a stale screen, and accepting it produces a booking
    // no pro can ever attend.
    throw badRequest("That arrival time has passed. Pick another.", "SLOT_PAST");
  }

  const settings = await getSettings();
  const horizonDays = settings.bookingHorizonDays;
  if (
    scheduledAt.getTime() >
    Date.now() + horizonDays * 24 * 60 * 60 * 1000
  ) {
    throw badRequest(
      `Bookings can be made up to ${horizonDays} days ahead.`,
      "SLOT_TOO_FAR",
    );
  }

  const addOnIds = strList(body, "addOnIds");
  const variantId =
    typeof body["variantId"] === "string" ? body["variantId"] : null;
  const quantity = Math.max(1, Math.floor(Number(body["quantity"]) || 1));

  const couponCode =
    typeof body["couponCode"] === "string" && body["couponCode"].trim() !== ""
      ? body["couponCode"].trim().toUpperCase()
      : null;

  return { service, address, scheduledAt, addOnIds, variantId, quantity, couponCode };
}

/**
 * Places the booking.
 *
 * **Idempotent on a client key.** A double-tap on a slow connection must not
 * create two bookings, and a customer charged twice for one job is the worst
 * bug this flow can have. The key is unique in the database, so the second
 * request loses a race rather than being caught by a check that can itself race.
 *
 * Cash and wallet only — both settle (or don't need to) in this same request.
 * `upi` goes through `/order` + `/order/:orderId/verify` instead, because a
 * Razorpay payment has to complete *before* the booking can exist: unlike
 * wallet, there's no balance to check up front, only a payment to wait on.
 */
consumerBookingRouter.post("/", async (req, res) => {
  const customer = await loadCustomer(actorOf(req).id);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const idempotencyKey = idempotencyKeyFor(customer._id, body);

  if (idempotencyKey) {
    const already = await Booking.findOne({ idempotencyKey }).lean<BookingDoc>();
    if (already) {
      // The same answer as the first time, so a retry is indistinguishable from
      // a success — which is the whole point of idempotency.
      res.status(200).json({
        reference: already.reference,
        startsAt: already.scheduledAt.toISOString(),
      });
      return;
    }
  }

  const method = body["paymentMethod"];
  if (method === "upi" || method === "card") {
    // Real now, but through the two-step order flow, not this endpoint —
    // there's no payment to wait on here, only cash/wallet.
    throw badRequest(
      "Use the online payment flow for this method.",
      "USE_ONLINE_FLOW",
    );
  }
  if (method !== "cash" && method !== "wallet") {
    throw badRequest("Choose how you would like to pay.", "BAD_PAYMENT_METHOD");
  }

  const { service, address, scheduledAt, addOnIds, variantId, quantity, couponCode } =
    await resolveBookingDraft(customer, body);

  let discountPaise = 0;
  if (couponCode) {
    const evaluated = await evaluateCoupon(couponCode, customer, service, body);
    if (!evaluated.ok) {
      throw conflict(
        "That coupon is no longer valid for this booking.",
        "COUPON_INVALID",
      );
    }
    // Claimed atomically here, not at the point it was displayed: a coupon that
    // ran out between the summary screen and this request must not be honoured.
    const claimed = await redeemCoupon(couponCode);
    if (!claimed) {
      throw conflict("That coupon has just run out.", "COUPON_EXHAUSTED");
    }
    discountPaise = evaluated.discountPaise;
  }

  try {
    // Recomputed server-side. Whatever total the client displayed, this is the
    // one that is charged and the one frozen onto the record.
    const breakdown: PriceBreakdown = priceBooking({
      service,
      variantId,
      addOnIds,
      quantity,
      discountPaise,
      overrideBasePricePaise: overrideFor(service, address),
    });

    // A client-sent total is compared, not used. A mismatch means the price
    // moved while they were deciding, and they should see the new one before
    // being charged rather than after.
    const claimedTotal = body["expectedTotalPaise"];
    if (
      typeof claimedTotal === "number" &&
      claimedTotal !== breakdown.totalPaise
    ) {
      throw conflict(
        "The price has changed since you started. Please review it again.",
        "PRICE_CHANGED",
      );
    }

    if (method === "wallet") {
      const balance = await walletBalance(customer._id);
      if (balance < breakdown.totalPaise) {
        throw conflict(
          "Your wallet does not have enough balance for this booking.",
          "INSUFFICIENT_BALANCE",
        );
      }
    }

    const variant =
      service.variants.find((v) => v.id === variantId) ??
      service.variants.find((v) => v.isDefault);

    const booking = await Booking.create({
      _id: newId("bkg"),
      reference: newReference(),
      customerId: customer._id,
      customerName: customer.name,
      customerPhone: customer.phone,
      serviceId: service._id,
      serviceName: service.name,
      variantId: variant?.id ?? null,
      // §4.5 — the chosen variant was being dropped entirely.
      variantName: variant?.name ?? null,
      addOnIds,
      quantity,
      scheduledAt,
      durationMinutes: durationMinutes({ service, variantId, addOnIds }),
      address,
      breakdown,
      couponCode,
      status: "pending",
      events: [
        {
          at: new Date(),
          label: "Booking placed",
          // A nameless customer is ordinary on a first booking, so the event
          // says "Customer" rather than leaving the actor blank.
          actor: customer.name || "Customer",
        },
      ],
      paymentMethod: method,
      // Cash is collected on site; a wallet booking is paid the moment it is
      // placed, because the money has already moved.
      paid: method === "wallet",
      proId: null,
      completionOtp: null,
      notes: typeof body["notes"] === "string" ? body["notes"].trim() : null,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    if (method === "wallet") {
      // A debit is negative, so the balance stays a sum. Written after the
      // booking exists, so there is never a debit with nothing behind it.
      await WalletEntry.create({
        _id: newId("wtx"),
        customerId: customer._id,
        kind: "booking",
        label: service.name,
        amountPaise: -breakdown.totalPaise,
        bookingReference: booking.reference,
        status: "completed",
      });
    }

    /**
     * Dispatch starts immediately, and the response does not wait for it.
     *
     * The booking is already saved, so a dispatch failure must not fail the
     * request — the customer booked successfully, and the job going unassigned
     * is an operational problem the 2-minute alert exists to surface.
     */
    void dispatch(booking._id).catch((err: unknown) => {
      console.error(`[dispatch] failed for ${booking.reference}`, err);
    });

    res.status(201).json({
      reference: booking.reference,
      startsAt: booking.scheduledAt.toISOString(),
    });
  } catch (err) {
    // The coupon was claimed before the booking was written, so a failure here
    // has to give the use back or a campaign silently loses redemptions.
    if (couponCode) await releaseCoupon(couponCode);
    throw err;
  }
});

/**
 * Online booking creation, step 1: price the draft and open a Razorpay order.
 *
 * No coupon redemption and no booking yet — both wait for `/verify`, because
 * nothing about this booking is real until the payment is. The draft
 * (service, address, breakdown — everything `/verify` needs) is frozen onto
 * the order now, the same way a booking's own `address`/`breakdown` are
 * frozen at creation: if the customer edits their address or the catalogue
 * price moves while Checkout is open, `/verify` still creates exactly the
 * job that was priced and shown here.
 */
consumerBookingRouter.post("/order", async (req, res) => {
  const customer = await loadCustomer(actorOf(req).id);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const idempotencyKey = idempotencyKeyFor(customer._id, body);
  if (idempotencyKey) {
    const already = await Booking.findOne({ idempotencyKey }).lean<BookingDoc>();
    if (already) {
      res.status(200).json({
        alreadyBooked: true,
        reference: already.reference,
        startsAt: already.scheduledAt.toISOString(),
      });
      return;
    }
  }

  const { service, address, scheduledAt, addOnIds, variantId, quantity, couponCode } =
    await resolveBookingDraft(customer, body);

  // Evaluated, not redeemed — see `resolveBookingDraft`'s own comment on why.
  let discountPaise = 0;
  if (couponCode) {
    const evaluated = await evaluateCoupon(couponCode, customer, service, body);
    if (!evaluated.ok) {
      throw conflict(
        "That coupon is no longer valid for this booking.",
        "COUPON_INVALID",
      );
    }
    discountPaise = evaluated.discountPaise;
  }

  const breakdown: PriceBreakdown = priceBooking({
    service,
    variantId,
    addOnIds,
    quantity,
    discountPaise,
    overrideBasePricePaise: overrideFor(service, address),
  });

  const claimedTotal = body["expectedTotalPaise"];
  if (typeof claimedTotal === "number" && claimedTotal !== breakdown.totalPaise) {
    throw conflict(
      "The price has changed since you started. Please review it again.",
      "PRICE_CHANGED",
    );
  }

  const variant =
    service.variants.find((v) => v.id === variantId) ??
    service.variants.find((v) => v.isDefault);

  const draft: PendingBookingDraft = {
    serviceId: service._id,
    serviceName: service.name,
    variantId: variant?.id ?? null,
    variantName: variant?.name ?? null,
    addOnIds,
    quantity,
    scheduledAt,
    durationMinutes: durationMinutes({ service, variantId, addOnIds }),
    address,
    breakdown,
    couponCode,
    notes: typeof body["notes"] === "string" ? body["notes"].trim() : null,
    customerName: customer.name,
    customerPhone: customer.phone,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };

  const order = await createOrder({
    amountPaise: breakdown.totalPaise,
    receipt: `bkgcreate_${customer._id}_${Date.now()}`,
  });

  const doc = await PaymentOrder.create({
    _id: newId("pord"),
    customerId: customer._id,
    purpose: "booking_create",
    amountPaise: breakdown.totalPaise,
    razorpayOrderId: order.id,
    bookingDraft: draft,
  });

  res.status(201).json({
    orderId: doc._id,
    razorpayOrderId: order.id,
    amountPaise: breakdown.totalPaise,
    keyId: env.razorpayKeyId,
  });
});

/**
 * Online booking creation, step 2: verify the payment and create the booking.
 *
 * Deduplicated on the same `idempotencyKey` the direct path uses — not a new
 * mechanism, the existing one. That matters here specifically because this
 * handler, unlike the pay-later verify endpoints, *creates* a record rather
 * than settling one that already exists: two concurrent calls for the same
 * order (a retried request racing the first) must not create two bookings
 * for one Razorpay payment, and checking for an existing booking by this key
 * before creating another is what stops that.
 */
consumerBookingRouter.post("/order/:orderId/verify", async (req, res) => {
  const customer = await loadCustomer(actorOf(req).id);
  const body = (req.body ?? {}) as {
    razorpay_payment_id?: unknown;
    razorpay_signature?: unknown;
  };
  const paymentId = body.razorpay_payment_id;
  const signature = body.razorpay_signature;
  if (typeof paymentId !== "string" || typeof signature !== "string") {
    throw badRequest("That payment could not be verified.", "BAD_PAYMENT");
  }

  const order = await PaymentOrder.findOne({
    _id: req.params.orderId,
    customerId: customer._id,
    purpose: "booking_create",
  }).lean<PaymentOrderDoc>();
  if (!order || !order.bookingDraft) throw notFound("That payment could not be found.");

  const draft = order.bookingDraft;

  // Already settled — including by a concurrent call that's still mid-flight
  // below, in which case this looks it up by the same key it was created
  // under rather than racing to create a second one.
  const dedupeFilter = order.bookingId
    ? { _id: order.bookingId }
    : draft.idempotencyKey
      ? { idempotencyKey: draft.idempotencyKey }
      : null;

  if (order.status === "paid" || dedupeFilter) {
    const existing = dedupeFilter ? await Booking.findOne(dedupeFilter).lean<BookingDoc>() : null;
    if (existing) {
      res.status(200).json({ reference: existing.reference, startsAt: existing.scheduledAt.toISOString() });
      return;
    }
    if (order.status === "paid") {
      // Paid, but genuinely nothing to show — shouldn't happen; the booking
      // is written before the order is ever marked paid below.
      throw conflict("That payment is still being processed. Please try again shortly.", "PROCESSING");
    }
  }

  const verified = verifySignature({
    orderId: order.razorpayOrderId,
    paymentId,
    signature,
  });
  if (!verified) {
    // Left at `created`, not marked `failed` — same reasoning as the other
    // two verify endpoints: a bad signature on this call must not block a
    // later, genuinely valid one for the same order.
    throw conflict("That payment could not be verified.", "BAD_SIGNATURE");
  }

  // Claimed atomically, redeemed only now that payment is confirmed. If it's
  // run out in the meantime, the booking is created anyway — Razorpay has
  // already captured the discounted amount this draft was priced at, and a
  // paid customer is never turned away over a coupon counter. The discount
  // already baked into `draft.breakdown` stands either way; this only
  // decides whether the campaign's usage count also reflects it.
  if (draft.couponCode) await redeemCoupon(draft.couponCode);

  const booking = await Booking.create({
    _id: newId("bkg"),
    reference: newReference(),
    customerId: customer._id,
    customerName: draft.customerName,
    customerPhone: draft.customerPhone,
    serviceId: draft.serviceId,
    serviceName: draft.serviceName,
    variantId: draft.variantId,
    variantName: draft.variantName,
    addOnIds: draft.addOnIds,
    quantity: draft.quantity,
    scheduledAt: draft.scheduledAt,
    durationMinutes: draft.durationMinutes,
    address: draft.address,
    breakdown: draft.breakdown,
    couponCode: draft.couponCode,
    status: "pending",
    events: [
      {
        at: new Date(),
        label: "Booking placed",
        actor: draft.customerName || "Customer",
      },
    ],
    paymentMethod: "upi",
    paid: true,
    proId: null,
    completionOtp: null,
    notes: draft.notes,
    ...(draft.idempotencyKey ? { idempotencyKey: draft.idempotencyKey } : {}),
  });

  await PaymentOrder.updateOne(
    { _id: order._id, status: "created" },
    { $set: { status: "paid", razorpayPaymentId: paymentId, bookingId: booking._id } },
  );

  void dispatch(booking._id).catch((err: unknown) => {
    console.error(`[dispatch] failed for ${booking.reference}`, err);
  });

  res.status(201).json({ reference: booking.reference, startsAt: booking.scheduledAt.toISOString() });
});

// -- The customer's own bookings (Customer 25–29) -----------------------------

type BookingTab = "upcoming" | "ongoing" | "completed" | "cancelled";

/**
 * Which statuses each tab collects.
 *
 * The four tabs do not map one-to-one onto the five statuses: "Upcoming" covers
 * both a booking with no pro yet and one with a pro travelling. That grouping
 * belongs here rather than being reimplemented on the screen.
 */
const TAB_STATUSES: Record<BookingTab, BookingStatus[]> = {
  upcoming: ["pending", "assigned"],
  ongoing: ["in_progress"],
  completed: ["completed"],
  cancelled: ["cancelled"],
};

/**
 * One booking, as the customer who placed it sees it.
 *
 * Deliberately **not** the admin's shape. It carries the pro's name and phone
 * but none of their financial or disciplinary record — a consumer screen handed
 * the whole pro object would leak it the moment someone opened the network tab.
 */
function projectBooking(b: BookingDoc) {
  return {
    id: b._id,
    reference: b.reference,
    serviceName: b.serviceName,
    variantName: b.variantName,
    status: b.status,
    scheduledAt: b.scheduledAt.toISOString(),
    address: {
      id: b.address.id,
      label: b.address.label,
      line1: b.address.line1,
      line2: b.address.line2,
      landmark: b.address.landmark,
      area: b.address.area,
      city: b.address.city,
      state: b.address.state,
      pincode: b.address.pincode,
      point: { lat: b.address.lat, lng: b.address.lng },
      isDefault: b.address.isDefault,
    },
    totalPaise: b.breakdown.totalPaise,
    /** §4.1 — the frozen breakdown. The invoice reads this, not live pricing. */
    breakdown: b.breakdown,
    paymentMethod: b.paymentMethod,
    // Filled in by `attachPro`. Null while dispatch is still looking, which
    // the screens already render as "finding a professional".
    pro: null as AssignedPro | null,
    startOtp: b.startOtp,
    completionOtp: b.completionOtp,
    // Filled in by `attachPro`, which has the pro's last ping.
    etaMinutes: null as number | null,
    proPosition: null as { x: number; y: number } | null,
    proPoint: null as { lat: number; lng: number } | null,
    beforePhotoUrls: b.beforePhotoPaths.map((p) => `${PUBLIC_PREFIX}/${p}`),
    afterPhotoUrls: b.afterPhotoPaths.map((p) => `${PUBLIC_PREFIX}/${p}`),
    events: b.events.map((e) => ({ at: e.at.toISOString(), label: e.label })),
    rated: b.rated,

    /**
     * Charges added on site, and work added by an accepted quotation.
     *
     * **`totalPaise` above is the frozen booking total and always was.** That
     * is right for the tax invoice and wrong for the only question a customer
     * actually asks on this screen: *what do I owe?* Neither an on-site extra
     * charge nor an accepted quotation appeared anywhere in this projection, so
     * a customer who agreed to a ₹250 valve and a ₹5,000 repair was still shown
     * the original booking total as their total.
     *
     * Sent as their own figures rather than folded into `totalPaise`, because
     * the invoice reads that one and a tax document must not move.
     */
    extraChargesPaise: b.extraCharges.reduce((t, c) => t + c.amountPaise, 0),
    extraCharges: b.extraCharges.map((c) => ({
      label: c.label,
      amountPaise: c.amountPaise,
    })),
    quotedWorkPaise: b.quotedWorkPaise ?? 0,

    /**
     * The "has the pro left?" check, ten minutes after completion.
     *
     * `asked` and not yet `responded` is what tells the app to show the
     * prompt — see `sweepJobWatch`. Never re-asked once answered.
     */
    departureCheck: {
      asked: Boolean(b.departureCheck?.askedAt),
      responded: Boolean(b.departureCheck?.respondedAt),
    },

    /**
     * What the whole job comes to, and what is still outstanding.
     *
     * Arithmetic, not a new money rule: the booking as invoiced, plus what was
     * agreed on site, less what has already been taken. GST stays on the
     * platform fee only — quoted work is the pro's labour and materials, and
     * `PLATFORM-FACTS` is explicit that GST never attaches to those.
     */
    amountPayablePaise:
      b.breakdown.totalPaise +
      b.extraCharges.reduce((t, c) => t + c.amountPaise, 0) +
      (b.quotedWorkPaise ?? 0),
    /**
     * What has already been taken.
     *
     * `paid` is a boolean over the **whole booking**: a cash job is settled in
     * one go at the door, quoted work included, and a wallet booking paid its
     * own total when it was placed. So a paid booking owes nothing, and an
     * unpaid one owes everything except what a wallet already covered.
     */
    amountPaidPaise: b.paid
      ? b.breakdown.totalPaise +
        b.extraCharges.reduce((t, c) => t + c.amountPaise, 0) +
        (b.quotedWorkPaise ?? 0)
      : b.paymentMethod === "wallet"
        ? b.breakdown.totalPaise
        : 0,
    /** Filled in by `attachQuotation`. */
    quotation: null as ConsumerBookingQuotation | null,
    /** Filled in by `attachMaterialSuppliers`. Who to pay directly, and how much. */
    materialSuppliers: [] as ConsumerMaterialSupplier[],
  };
}

interface ConsumerMaterialSupplier {
  merchantId: string;
  shopName: string;
  qrCodeUrl: string | null;
  payablePaise: number;
}

/**
 * Fills in which shop(s) this booking's accepted quotation(s) have claimed
 * materials to, and what is owed to each — the same figure that has already
 * been carved out of `quotedWorkPaise` (`routes/merchant/requests.ts`'s
 * `/accept`), so `amountPayablePaise` above and this list are two views of
 * one consistent state, never two sources that can disagree.
 */
async function attachMaterialSuppliers<
  T extends { id: string; materialSuppliers: ConsumerMaterialSupplier[] },
>(rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;
  const out: T[] = [];
  for (const row of rows) {
    out.push({
      ...row,
      materialSuppliers: await materialSuppliersFor({ bookingId: row.id }),
    });
  }
  return out;
}

/**
 * The quotation on a booking, as the customer who must decide on it sees it.
 *
 * It lives on the booking because that is where the customer looks. The
 * quotation had its own screen and its own notification and **nothing else** —
 * so a customer who opened their booking instead of the notification saw no
 * sign that a professional was standing in their house waiting on a ₹5,000
 * decision, and no way to reach the screen that would let them make it.
 */
interface ConsumerBookingQuotation {
  id: string;
  status: string;
  totalPaise: number;
  /** What the pro found, so the booking page can say why this exists. */
  proNotes: string;
  /** The code to read out. Null before they confirm, null again once spent. */
  startOtp: string | null;
  workStarted: boolean;
  /** Set when the office sent it back, so the customer is not left guessing. */
  rejectionReason: string | null;
}

/**
 * Attaches each booking's latest quotation, and finishes the money.
 *
 * One query for the whole page.
 */
async function attachQuotation<
  T extends {
    id: string;
    amountPaidPaise: number;
    quotation: ConsumerBookingQuotation | null;
  },
>(rows: T[]): Promise<T[]> {
  if (rows.length === 0) return rows;

  const quotes = await Quotation.find({
    bookingId: { $in: rows.map((r) => r.id) },
    status: { $in: VISIBLE_TO_CUSTOMER },
  })
    // Newest first, so the first per booking is the one that counts: a rejected
    // quote can be revised and what matters is where things stand now.
    .sort({ createdAt: -1 })
    .lean<QuotationDoc[]>();

  const byBooking = new Map<string, QuotationDoc>();
  for (const q of quotes) {
    if (!byBooking.has(q.bookingId)) byBooking.set(q.bookingId, q);
  }

  return rows.map((row) => {
    const q = byBooking.get(row.id);
    if (!q) return row;

    return {
      ...row,
      quotation: {
        id: q._id,
        status: q.status,
        totalPaise: q.totalPaise,
        proNotes: q.proNotes,
        startOtp: q.startOtp,
        workStarted: q.workStartedAt !== undefined,
        rejectionReason: q.rejectionReason ?? null,
      },
    };
  });
}

/**
 * What a customer may see of a quotation: **everything**.
 *
 * `pending` used to be excluded because it meant "waiting on the office". It
 * now means the customer's own decision is outstanding, which is precisely
 * what this booking page has to tell them. `approved` survives only on rows
 * taken under the old approval flow.
 */
const VISIBLE_TO_CUSTOMER = [
  "pending",
  "approved",
  "rejected",
  "customer_accepted",
  "customer_declined",
];

/**
 * The pro, as the customer who booked them sees it.
 *
 * Deliberately **not** `ProDetail`. That shape carries bank last-four, IFSC,
 * UPI id, total earnings, pending payout and warning count — a professional's
 * financial record and disciplinary history. None of it is a customer's
 * business, and handing the whole object to a consumer screen would leak it the
 * moment someone opened the network tab.
 *
 * The phone **is** included, unlike on a public profile: a customer with a pro
 * on the way needs to reach them. That is the difference between a booking and
 * a profile.
 */
interface AssignedPro {
  id: string;
  name: string;
  phone: string;
  rating: number;
  jobsCompleted: number;
}

/**
 * Fills in the assigned pro, and the fields that only make sense with one.
 *
 * The completion OTP is released **only once the pro is on the way or on site**
 * — `ConsumerBooking.completionOtp` is documented as null before that, because
 * a code visible for days is a code that leaks.
 */
async function attachPro<
  T extends {
    status: string;
    startOtp: string | null;
    completionOtp: string | null;
    proPoint: { lat: number; lng: number } | null;
    proPosition: { x: number; y: number } | null;
    etaMinutes: number | null;
  },
>(
  rows: T[],
  bookings: BookingDoc[],
): Promise<T[]> {
  const proIds = [...new Set(bookings.map((b) => b.proId).filter(Boolean))];
  if (proIds.length === 0) {
    return rows.map((r) => ({ ...r, startOtp: null, completionOtp: null }));
  }

  const pros = await Pro.find({ _id: { $in: proIds } }).lean<ProDoc[]>();
  const byId = new Map(pros.map((p) => [p._id, p]));

  // Tracking is resolved per booking rather than in the loop, because it is an
  // async read and only live bookings need one.
  const tracking = await Promise.all(
    bookings.map(async (b) =>
      b.proId && (b.status === "assigned" || b.status === "in_progress")
        ? trackingFor(b)
        : { proPoint: null, proPosition: null, etaMinutes: null },
    ),
  );

  return rows.map((row, i) => {
    const booking = bookings[i];
    const pro = booking?.proId ? byId.get(booking.proId) : undefined;
    const onTheWay =
      booking?.status === "assigned" || booking?.status === "in_progress";
    const track = tracking[i];

    return {
      ...row,
      pro: pro
        ? {
            id: pro._id,
            name: pro.name,
            phone: pro.phone,
            rating: ratingOf(pro),
            jobsCompleted: pro.jobsCompleted,
          }
        : null,
      /**
       * Released as soon as a professional is assigned, unlike the completion
       * code which waits until they are on the way.
       *
       * The start code is the first thing that happens at the door, and a
       * customer hunting for it while somebody stands waiting is worse than it
       * sitting on their booking screen for a day.
       */
      startOtp: booking?.startOtp ?? null,
      completionOtp: onTheWay ? (booking?.completionOtp ?? null) : null,
      proPoint: track?.proPoint ?? null,
      proPosition: track?.proPosition ?? null,
      etaMinutes: track?.etaMinutes ?? null,
    };
  });
}

consumerBookingRouter.get("/", async (req, res) => {
  const actor = actorOf(req);
  const tab = req.query["tab"] as BookingTab | undefined;

  const filter: Record<string, unknown> = { customerId: actor.id };
  if (tab && tab in TAB_STATUSES) {
    filter["status"] = { $in: TAB_STATUSES[tab] };
  }

  // Newest first: someone opening this is looking for the booking they just
  // made or the one happening now, not their oldest.
  const rows = await Booking.find(filter)
    .sort({ scheduledAt: -1 })
    .lean<BookingDoc[]>();

  res.json(
    await attachQuotation(await attachPro(rows.map(projectBooking), rows)),
  );
});

consumerBookingRouter.get("/counts", async (req, res) => {
  const actor = actorOf(req);
  const rows = await Booking.find({ customerId: actor.id })
    .select({ status: 1 })
    .lean<{ status: BookingStatus }[]>();

  const counts: Record<BookingTab, number> = {
    upcoming: 0,
    ongoing: 0,
    completed: 0,
    cancelled: 0,
  };
  for (const row of rows) {
    for (const tab of Object.keys(TAB_STATUSES) as BookingTab[]) {
      if (TAB_STATUSES[tab].includes(row.status)) counts[tab] += 1;
    }
  }
  res.json(counts);
});

/**
 * The one booking worth putting at the top of the home screen.
 *
 * A customer with a pro on the way does not want to browse a catalogue. A job
 * in progress outranks one merely assigned — the pro is on site now — and
 * within a status the soonest wins.
 */
consumerBookingRouter.get("/active", async (req, res) => {
  const actor = actorOf(req);
  const live = await Booking.find({
    customerId: actor.id,
    status: { $in: ["pending", "assigned", "in_progress"] },
  }).lean<BookingDoc[]>();

  if (live.length === 0) {
    res.json(null);
    return;
  }

  const rank: Record<string, number> = {
    in_progress: 0,
    assigned: 1,
    pending: 2,
  };
  const [first] = [...live].sort((a, b) => {
    const byStatus = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    if (byStatus !== 0) return byStatus;
    return a.scheduledAt.getTime() - b.scheduledAt.getTime();
  });

  if (!first) {
    res.json(null);
    return;
  }
  const [withPro] = await attachMaterialSuppliers(
    await attachQuotation(await attachPro([projectBooking(first)], [first])),
  );
  res.json(withPro ?? null);
});

/**
 * Services this customer has booked before, for "Book again".
 *
 * Completed only — offering to re-book something cancelled, or happening right
 * now, is noise. De-duplicated by service so a monthly clean appears once.
 */
consumerBookingRouter.get("/rebookable", async (req, res) => {
  const actor = actorOf(req);
  const rows = await Booking.find({
    customerId: actor.id,
    status: "completed",
  })
    .sort({ scheduledAt: -1 })
    .lean<BookingDoc[]>();

  const seen = new Set<string>();
  const out: { serviceName: string; lastBookedAt: string; totalPaise: number }[] =
    [];
  for (const b of rows) {
    if (seen.has(b.serviceName)) continue;
    seen.add(b.serviceName);
    out.push({
      serviceName: b.serviceName,
      lastBookedAt: b.scheduledAt.toISOString(),
      totalPaise: b.breakdown.totalPaise,
    });
  }

  res.json(out);
});

/**
 * One booking. Accepts an id or a reference.
 *
 * Scoped to the caller: a booking belonging to someone else is a 404, not a
 * 403. Telling an attacker "that exists but is not yours" is more than they
 * need to know.
 */
consumerBookingRouter.get("/:id", async (req, res) => {
  const actor = actorOf(req);
  const { id } = req.params;

  const found = await Booking.findOne({
    customerId: actor.id,
    $or: [{ _id: id }, { reference: id }],
  }).lean<BookingDoc>();

  if (!found) throw notFound("That booking could not be found.");
  const [withPro] = await attachMaterialSuppliers(
    await attachQuotation(await attachPro([projectBooking(found)], [found])),
  );
  res.json(withPro);
});

/**
 * Cancels a booking. Customer 26.
 *
 * **No cancellation fee is charged**, because the agreement documents no
 * cancellation policy — `CONSUMER-OPEN-ITEMS.md` 1.1 and §7.2 both record it as
 * outstanding. A fee invented here would be a developer setting commercial
 * terms. A wallet booking is refunded in full for the same reason.
 */
/** A tender, as posted to `/:id/pay`. */
interface Tender {
  method: "cash" | "upi" | "wallet";
  amountPaise: number;
}

/**
 * Reads and validates the tenders in the request body.
 *
 * Accepts the old single-`paymentMethod` shape too, folded into one tender of
 * the whole due amount — the point of adding a second leg is that a customer
 * *may* split the payment, not that every caller now has to.
 */
function readTenders(body: unknown, duePaise: number): Tender[] {
  const b = (body ?? {}) as { paymentMethod?: unknown; tenders?: unknown };

  const isMethod = (v: unknown): v is Tender["method"] =>
    v === "cash" || v === "upi" || v === "wallet";

  if (Array.isArray(b.tenders)) {
    if (b.tenders.length === 0 || b.tenders.length > 2) {
      throw badRequest("Split a payment between at most two methods.", "BAD_TENDERS");
    }
    const tenders = b.tenders.map((t) => {
      const row = (t ?? {}) as { method?: unknown; amountPaise?: unknown };
      if (!isMethod(row.method)) {
        throw badRequest("Choose how you would like to pay.", "BAD_PAYMENT_METHOD");
      }
      if (
        typeof row.amountPaise !== "number" ||
        !Number.isInteger(row.amountPaise) ||
        row.amountPaise <= 0
      ) {
        throw badRequest("Each part of the payment needs a whole-rupee amount.", "BAD_AMOUNT");
      }
      return { method: row.method, amountPaise: row.amountPaise };
    });

    const methods = new Set(tenders.map((t) => t.method));
    if (methods.size !== tenders.length) {
      throw badRequest("Use each payment method once.", "DUPLICATE_METHOD");
    }
    const sum = tenders.reduce((s, t) => s + t.amountPaise, 0);
    if (sum !== duePaise) {
      throw badRequest(
        `The split has to add up to ${rupeesOf(duePaise)}.`,
        "TENDERS_DONT_ADD_UP",
      );
    }
    return tenders;
  }

  const method = b.paymentMethod;
  if (method === "upi" || method === "card") throw notConfigured("Online payment");
  if (!isMethod(method)) {
    throw badRequest("Choose how you would like to pay.", "BAD_PAYMENT_METHOD");
  }
  return [{ method, amountPaise: duePaise }];
}

/**
 * Customer 29 → 30 — settle the job once it is finished.
 *
 * ## Why this exists
 *
 * There was **no way for a customer to pay anything after booking**. A cash
 * booking was marked paid by the completion itself, a wallet booking paid its
 * total up front, and the two online methods refused at checkout — so nothing
 * ever needed a payment step. Quoted work broke that: it is agreed *during* the
 * job and, with the 50% advance removed, every rupee of it falls due at
 * completion. A wallet customer who approved ₹3,700 of extra work had an
 * outstanding balance and no button.
 *
 * ## Splitting the payment
 *
 * A pro who fronted a merchant's bill out of pocket is sometimes paid back
 * partly in cash and partly by UPI straight to them — a real pattern this
 * single-method endpoint could not record. `tenders` accepts **up to two**
 * entries across `cash`, `upi` and `wallet`, which must sum to exactly what is
 * due. Both `cash` and the `upi` leg here are **self-declared, the same
 * honesty-first pattern cash already was** — this is a record of how the
 * customer says they settled up, not a payment gateway charge. Standalone
 * online payment (`paymentMethod: "upi" | "card"`, one method, no split) is
 * unchanged and still a 503: Razorpay has no keys in this deployment.
 *
 * `wallet` is still debited for real, and still refused outright if the
 * balance is short rather than silently covering part of its own leg.
 *
 * Only on a **completed** job. Before that there is nothing to settle: the
 * quoted work may still be cancelled, and the agreement is to pay when the
 * work is done.
 */
/** What's still owed on a completed job — the whole job, less what's already in. */
function dueAmountFor(booking: BookingDoc): number {
  const extras = booking.extraCharges.reduce((t, c) => t + c.amountPaise, 0);
  const payable =
    booking.breakdown.totalPaise + extras + (booking.quotedWorkPaise ?? 0);
  // A wallet booking already paid its own total when it was placed.
  const alreadyPaid =
    booking.paymentMethod === "wallet" ? booking.breakdown.totalPaise : 0;
  return payable - alreadyPaid;
}

/**
 * Settles a completed job's due amount against one or more tenders.
 *
 * Shared by the direct `/:id/pay` (cash/wallet/split, self-declared) and the
 * Razorpay-verified online leg below — one place that writes `paid`,
 * `payTenders` and the wallet debit, so the two paths cannot record a
 * payment two different ways.
 */
async function settleTenders(
  booking: BookingDoc,
  customerId: string,
  tenders: Tender[],
): Promise<{ settled: BookingDoc; walletLeg: Tender | undefined }> {
  const walletLeg = tenders.find((t) => t.method === "wallet");
  if (walletLeg) {
    const balance = await walletBalance(customerId);
    if (balance < walletLeg.amountPaise) {
      throw conflict(
        "Your wallet does not have enough balance for this. Add money, or pay the rest another way.",
        "INSUFFICIENT_BALANCE",
      );
    }
  }

  const label = (t: Tender) =>
    t.method === "wallet"
      ? `Paid ${rupeesOf(t.amountPaise)} from wallet`
      : t.method === "cash"
        ? `Paid ${rupeesOf(t.amountPaise)} in cash to the professional`
        : `Paid ${rupeesOf(t.amountPaise)} by UPI`;

  const settled = await Booking.findOneAndUpdate(
    // Guarded on `paid`, so a double-tap cannot debit a wallet twice.
    { _id: booking._id, customerId, paid: false },
    {
      $set: { paid: true },
      $push: {
        payTenders: { $each: tenders.map((t) => ({ ...t, at: new Date() })) },
        events: { $each: tenders.map((t) => ({ at: new Date(), label: label(t), actor: "Customer" })) },
      },
    },
    { new: true },
  ).lean<BookingDoc>();

  if (!settled) throw conflict("This job has already been paid for.", "ALREADY_PAID");

  if (walletLeg) {
    // A debit is negative, so the balance stays a sum. Written after the
    // booking is settled, so there is never a debit with nothing behind it.
    await WalletEntry.create({
      _id: newId("wtx"),
      customerId,
      kind: "booking",
      label: `${booking.serviceName} — final payment`,
      amountPaise: -walletLeg.amountPaise,
      bookingReference: booking.reference,
      status: "completed",
    });
  }

  return { settled, walletLeg };
}

consumerBookingRouter.post("/:id/pay", async (req, res) => {
  const customerId = actorOf(req).id;

  // Checked before anything else loads: a bare `paymentMethod: "upi" | "card"`
  // (no split) answers honestly regardless of the booking's own state, rather
  // than a developer learning "online payment doesn't work" only after also
  // learning something about a booking that was beside the point. Online
  // payment for this leg goes through `/:id/pay/order` + `/verify` instead.
  const bareMethod = (req.body as { tenders?: unknown; paymentMethod?: unknown })
    ?.tenders === undefined
    ? (req.body as { paymentMethod?: unknown })?.paymentMethod
    : undefined;
  if (bareMethod === "upi" || bareMethod === "card") {
    throw notConfigured("Online payment");
  }

  const booking = await Booking.findOne({
    _id: req.params.id,
    customerId,
  }).lean<BookingDoc>();
  if (!booking) throw notFound("That booking could not be found.");

  if (booking.status !== "completed") {
    throw conflict(
      "You can pay once the professional has finished the job.",
      "NOT_COMPLETED",
    );
  }
  if (booking.paid) {
    throw conflict("This job has already been paid for.", "ALREADY_PAID");
  }

  const duePaise = dueAmountFor(booking);

  if (duePaise <= 0) {
    // Nothing outstanding. Marked settled rather than left looking unpaid.
    await Booking.updateOne({ _id: booking._id }, { $set: { paid: true } });
    res.json({ paid: true, duePaise: 0 });
    return;
  }

  const tenders = readTenders(req.body, duePaise);
  await settleTenders(booking, customerId, tenders);

  res.json({ paid: true, duePaise, tenders });
});

/**
 * The online leg of `/:id/pay`, step 1: open a Razorpay order for exactly
 * what's due. The amount is frozen on the order at this moment — the same
 * figure Razorpay is told, so the two cannot disagree by the time step 2
 * settles it.
 */
consumerBookingRouter.post("/:id/pay/order", async (req, res) => {
  const customerId = actorOf(req).id;

  const booking = await Booking.findOne({
    _id: req.params.id,
    customerId,
  }).lean<BookingDoc>();
  if (!booking) throw notFound("That booking could not be found.");

  if (booking.status !== "completed") {
    throw conflict(
      "You can pay once the professional has finished the job.",
      "NOT_COMPLETED",
    );
  }
  if (booking.paid) {
    throw conflict("This job has already been paid for.", "ALREADY_PAID");
  }

  const duePaise = dueAmountFor(booking);
  if (duePaise <= 0) {
    throw conflict("Nothing is due on this booking.", "NOTHING_DUE");
  }

  /**
   * Reuse a still-open order for the same amount rather than mint another.
   *
   * Without this, tapping "Pay Online" twice (the app backgrounded mid-
   * Checkout, a retry after what looked like a stall) opens two Razorpay
   * orders for the same booking. If the first one's payment actually went
   * through quietly in the background, the second `/verify` call finds
   * `booking.paid` already true and returns early — leaving a genuinely
   * captured Razorpay payment on the second order with nothing in this
   * booking's ledger pointing at it. Reusing the order when the due amount
   * hasn't moved removes the common case of that entirely; it's created
   * fresh only when none is open or the due amount changed underneath it
   * (e.g. the pro added an extra charge between attempts).
   */
  const existing = await PaymentOrder.findOne({
    customerId,
    purpose: "booking_pay",
    bookingId: booking._id,
    status: "created",
    amountPaise: duePaise,
  }).lean<PaymentOrderDoc>();

  if (existing) {
    res.status(200).json({
      orderId: existing._id,
      razorpayOrderId: existing.razorpayOrderId,
      amountPaise: existing.amountPaise,
      keyId: env.razorpayKeyId,
    });
    return;
  }

  const order = await createOrder({
    amountPaise: duePaise,
    receipt: `bkgpay_${booking._id}_${Date.now()}`,
  });

  const doc = await PaymentOrder.create({
    _id: newId("pord"),
    customerId,
    purpose: "booking_pay",
    amountPaise: duePaise,
    razorpayOrderId: order.id,
    bookingId: booking._id,
  });

  res.status(201).json({
    orderId: doc._id,
    razorpayOrderId: order.id,
    amountPaise: duePaise,
    keyId: env.razorpayKeyId,
  });
});

/** The online leg of `/:id/pay`, step 2: verify and settle. */
consumerBookingRouter.post("/:id/pay/order/:orderId/verify", async (req, res) => {
  const customerId = actorOf(req).id;
  const body = (req.body ?? {}) as {
    razorpay_payment_id?: unknown;
    razorpay_signature?: unknown;
  };
  const paymentId = body.razorpay_payment_id;
  const signature = body.razorpay_signature;
  if (typeof paymentId !== "string" || typeof signature !== "string") {
    throw badRequest("That payment could not be verified.", "BAD_PAYMENT");
  }

  const order = await PaymentOrder.findOne({
    _id: req.params.orderId,
    customerId,
    purpose: "booking_pay",
    bookingId: req.params.id,
  }).lean<PaymentOrderDoc>();
  if (!order) throw notFound("That payment could not be found.");

  const booking = await Booking.findOne({
    _id: req.params.id,
    customerId,
  }).lean<BookingDoc>();
  if (!booking) throw notFound("That booking could not be found.");

  if (order.status === "paid" || booking.paid) {
    // Same answer as the first time — a retry is indistinguishable from a
    // success, which is the point of checking this before re-verifying.
    res.json({ paid: true, duePaise: 0 });
    return;
  }

  const verified = verifySignature({
    orderId: order.razorpayOrderId,
    paymentId,
    signature,
  });
  if (!verified) {
    // Left at `created`, not marked `failed` — see the identical comment in
    // `routes/consumer/wallet.ts`'s `/topup/:orderId/verify`. A bad signature
    // on this call must not permanently block a later, genuinely valid one.
    throw conflict("That payment could not be verified.", "BAD_SIGNATURE");
  }

  const claimed = await PaymentOrder.findOneAndUpdate(
    { _id: order._id, status: "created" },
    { $set: { status: "paid", razorpayPaymentId: paymentId } },
    { new: true },
  );
  if (!claimed) {
    // Lost the race to another verify of the same order — same answer either way.
    res.json({ paid: true, duePaise: 0 });
    return;
  }

  // The online leg is recorded as a `upi` tender regardless of which
  // instrument the customer actually used inside Razorpay's own widget —
  // the booking's `Tender` shape has no separate "card" method, and nothing
  // downstream distinguishes them.
  await settleTenders(booking, customerId, [{ method: "upi", amountPaise: order.amountPaise }]);

  res.json({ paid: true, duePaise: 0 });
});

consumerBookingRouter.post("/:id/cancel", async (req, res) => {
  const actor = actorOf(req);
  const { id } = req.params;

  const booking = await Booking.findOne({
    customerId: actor.id,
    $or: [{ _id: id }, { reference: id }],
  }).lean<BookingDoc>();
  if (!booking) throw notFound("That booking could not be found.");

  if (!canTransition(booking.status, "cancelled")) {
    throw conflict(
      booking.status === "cancelled"
        ? "That booking is already cancelled."
        : "A completed booking cannot be cancelled.",
      "BAD_TRANSITION",
    );
  }

  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        status: "cancelled",
        // A code for a job that is not happening is a code that leaks.
        startOtp: null,
        completionOtp: null,
      },
      $push: {
        events: {
          at: new Date(),
          label: "Cancelled by you",
          actor: booking.customerName || "Customer",
        },
      },
    },
  );

  // Paid from the wallet, so the money goes back. A compensating credit, never
  // an edit of the original debit — see models/wallet.ts.
  if (booking.paymentMethod === "wallet" && booking.paid) {
    await WalletEntry.create({
      _id: newId("wtx"),
      customerId: actor.id,
      kind: "refund",
      label: `Refund — ${booking.serviceName}`,
      amountPaise: booking.breakdown.totalPaise,
      bookingReference: booking.reference,
      status: "completed",
    });
  }

  if (booking.couponCode) await releaseCoupon(booking.couponCode);

  res.status(204).end();
});

/**
 * Answers the "has the pro left?" check `sweepJobWatch` raised ten minutes
 * after completion.
 *
 * `stillThere: true` is the one answer that matters operationally — it means
 * a pro is at a customer's home after the job they were there for is already
 * closed, which is exactly the thing an admin needs to know about. The reason
 * is required in that case for the same reason an admin's status override
 * requires one: "still there" with nothing else is not actionable.
 */
consumerBookingRouter.post("/:id/departure-response", async (req, res) => {
  const actor = actorOf(req);
  const { id } = req.params;
  const body = (req.body ?? {}) as { stillThere?: unknown; reason?: unknown };

  if (typeof body.stillThere !== "boolean") {
    throw badRequest("Say whether the professional has left.", "MISSING_ANSWER");
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (body.stillThere && reason.length < 3) {
    throw badRequest("Say why they're still there.", "MISSING_REASON");
  }

  const booking = await Booking.findOne({
    customerId: actor.id,
    $or: [{ _id: id }, { reference: id }],
  }).lean<BookingDoc>();
  if (!booking) throw notFound("That booking could not be found.");

  if (!booking.departureCheck?.askedAt) {
    throw conflict("Nothing to answer on this booking yet.", "NOT_ASKED");
  }
  if (booking.departureCheck.respondedAt) {
    throw conflict("You already answered this.", "ALREADY_ANSWERED");
  }

  const respondedAt = new Date();
  await Booking.updateOne(
    { _id: booking._id },
    {
      $set: {
        "departureCheck.respondedAt": respondedAt,
        "departureCheck.stillThere": body.stillThere,
        ...(body.stillThere ? { "departureCheck.reason": reason } : {}),
      },
    },
  );

  if (body.stillThere) {
    const pro = booking.proId
      ? await Pro.findById(booking.proId).select({ name: 1 }).lean<Pick<ProDoc, "name">>()
      : null;
    await OpsAlert.create({
      _id: newId("alr"),
      kind: "pro_overstay",
      bookingId: booking._id,
      bookingReference: booking.reference,
      serviceName: booking.serviceName,
      area: booking.address.area,
      pincode: booking.address.pincode,
      proId: booking.proId,
      proName: pro?.name ?? null,
      detail: `Customer says the professional is still there, 10+ min after completion — "${reason}"`,
      at: respondedAt,
    });
  }

  res.status(204).end();
});
