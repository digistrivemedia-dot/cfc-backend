import { Router } from "express";
import { env } from "../../env";
import { badRequest, conflict, forbidden, notFound } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { Booking, type BookingDoc } from "../../models/booking";
import { newId } from "../../models/id";
import { PaymentOrder, type PaymentOrderDoc } from "../../models/payment-order";
import { WalletEntry, walletBalance, type WalletEntryDoc } from "../../models/wallet";
import { createOrder, verifySignature } from "../../services/razorpay-checkout";

/**
 * Customer 36, 37 — the wallet and its statement.
 *
 * The balance is **derived from the ledger** on every read, never stored. See
 * the note on `models/wallet.ts` for why.
 */
export const consumerWalletRouter = Router();

consumerWalletRouter.use(requireAuth, (req, _res, next) => {
  if (actorOf(req).role !== "customer") {
    next(forbidden());
    return;
  }
  next();
});

type WalletFilter = "all" | "topup" | "booking" | "refund";

const FILTER_KINDS: Record<WalletFilter, WalletEntryDoc["kind"][]> = {
  all: ["topup", "booking", "refund", "cashback", "referral"],
  topup: ["topup"],
  booking: ["booking"],
  // Refunds and the credits that behave like them, which is what a customer
  // means when they look for "money back".
  refund: ["refund", "cashback", "referral"],
};

consumerWalletRouter.get("/balance", async (req, res) => {
  res.json(await walletBalance(actorOf(req).id));
});

/**
 * What a booking's `events` log calls each payment method, for a
 * synthesised row's label — matches `rupeesOf`-style labels written by
 * `settleTenders`/`completeJob` elsewhere, close enough for a statement line
 * rather than quoting the event verbatim.
 */
const METHOD_LABEL: Record<"cash" | "upi", string> = {
  cash: "Paid in cash",
  upi: "Paid online",
};

/**
 * Cash and online booking payments, synthesised into statement rows.
 *
 * **Why this exists.** The wallet ledger (`WalletEntry`) only ever records
 * money that moved through the wallet itself — a top-up, a wallet-method
 * booking, a wallet leg of a split final payment, a refund. Cash is
 * collected on site and online payments settle a booking directly; neither
 * ever touches the wallet, so neither ever produced a row here, and a
 * customer who always pays cash saw a permanently empty statement despite
 * having paid for real jobs.
 *
 * **One row per booking, not per tender.** A final payment can legitimately
 * split across cash and wallet in one call (`settleTenders`); the wallet
 * leg already has its own `WalletEntry` from that same call, so only the
 * non-wallet remainder belongs here — double-counting the wallet leg would
 * make the statement disagree with the balance above it. A pro closing a
 * cash job (`completeJob` in `job-lifecycle.ts`) flips `paid` straight to
 * `true` with no tender recorded at all — the customer never taps anything
 * — so the non-wallet amount is derived from what the booking says was
 * actually paid, not from `payTenders` alone.
 */
async function nonWalletBookingPayments(customerId: string) {
  // Not filtered by `paymentMethod` — a `wallet` booking that later picks up
  // quoted extra work can still settle *that* extra in cash at `/pay`, and
  // excluding every wallet-method booking here would miss exactly that cash
  // leg. The wallet-vs-not split happens per-paise below instead.
  const bookings = await Booking.find({
    customerId,
    paid: true,
  }).lean<BookingDoc[]>();

  const rows: {
    id: string;
    kind: "booking";
    label: string;
    amountPaise: number;
    at: string;
    bookingReference: string;
    balanceAfterPaise: null;
    status: "completed";
  }[] = [];

  for (const b of bookings) {
    // Loose on each of these: `payTenders`/`extraCharges`/`events` are all
    // schema-defaulted to `[]`, but that default applies to documents
    // *written* after the field existed — `.lean()` returns an older
    // booking's genuinely missing field as `undefined`, not `[]`. The same
    // lesson `materialSuppliersFor`'s own loose read already learned.
    const payTenders = b.payTenders ?? [];
    const events = b.events ?? [];
    const extras = (b.extraCharges ?? []).reduce((t, c) => t + c.amountPaise, 0);
    const amountPaidPaise = b.breakdown.totalPaise + extras + (b.quotedWorkPaise ?? 0);

    // The wallet's own share of this booking — already a real `WalletEntry`,
    // either the creation-time debit for a `wallet`-method booking or a
    // wallet leg of a split final payment — subtracted so it isn't shown
    // twice.
    const walletTenderPaise = payTenders
      .filter((t) => t.method === "wallet")
      .reduce((s, t) => s + t.amountPaise, 0);
    const walletCreationPaise = b.paymentMethod === "wallet" ? b.breakdown.totalPaise : 0;
    const nonWalletPaise = amountPaidPaise - walletTenderPaise - walletCreationPaise;
    if (nonWalletPaise <= 0) continue;

    // The method actually used for the non-wallet remainder — a tender row
    // when one was recorded (self-declared cash, or the Razorpay-verified
    // online leg at final payment), falling back to the booking's own
    // `paymentMethod` otherwise: a cash job the pro closed with no tender
    // ever written, or a booking paid online **at creation**
    // (`POST /consumer/bookings/order/:orderId/verify`, `paymentMethod:
    // "upi"`, `paid: true` from the moment it exists) where there's no
    // tender row either, since Checkout settled the whole thing up front.
    const tenderMethod = payTenders.find((t) => t.method !== "wallet")?.method;
    const method = tenderMethod === "upi" || b.paymentMethod === "upi" ? "upi" : "cash";

    // Newest payment-related event, so the row dates to when the money
    // actually moved rather than when the booking was first placed — except
    // for a booking paid online at creation, where that *is* when the money
    // moved, and the only matching event is "Booking placed" itself.
    // `b.createdAt` (never `scheduledAt`, a future slot time) is the fallback
    // for anything older still mid-flight with neither a "Paid" nor
    // "Job completed" event yet.
    const at =
      [...events].reverse().find((e) => e.label.startsWith("Paid") || e.label === "Job completed")
        ?.at ??
      (method === "upi" && b.paymentMethod === "upi" ? b.createdAt : undefined) ??
      b.completedAt ??
      b.createdAt;

    rows.push({
      // `b._id` is already `bkg_...` (`newId("bkg")`) — not re-prefixed.
      id: `pay_${b._id}`,
      kind: "booking",
      label: `${b.serviceName} — ${METHOD_LABEL[method]}`,
      amountPaise: -nonWalletPaise,
      at: at.toISOString(),
      bookingReference: b.reference,
      balanceAfterPaise: null,
      status: "completed",
    });
  }

  return rows;
}

consumerWalletRouter.get("/transactions", async (req, res) => {
  const actor = actorOf(req);
  const filter = (req.query["filter"] as WalletFilter) ?? "all";
  const kinds = FILTER_KINDS[filter] ?? FILTER_KINDS.all;

  const rows = await WalletEntry.find({
    customerId: actor.id,
    kind: { $in: kinds },
  })
    .sort({ at: -1 })
    .lean<WalletEntryDoc[]>();

  /**
   * `balanceAfterPaise` is computed by walking the ledger forward, so a
   * statement reconciles line by line.
   *
   * Computed rather than stored: a stored running balance is wrong on every
   * earlier row the moment a backdated entry is inserted, and there is no way
   * to notice.
   */
  const ordered = [...rows].reverse();
  let running = 0;
  const withBalance = ordered.map((t) => {
    if (t.status === "completed") running += t.amountPaise;
    return {
      id: t._id,
      kind: t.kind,
      label: t.label,
      amountPaise: t.amountPaise,
      at: t.at.toISOString(),
      bookingReference: t.bookingReference,
      balanceAfterPaise: running as number | null,
      status: t.status,
    };
  });

  const ledger = withBalance.reverse();

  // Cash/online booking payments stand outside the wallet ledger entirely —
  // `balanceAfterPaise` has no meaning for them, so they're only merged in
  // and re-sorted, never walked into the running balance above.
  const extra = kinds.includes("booking") ? await nonWalletBookingPayments(actor.id) : [];

  const merged = [...ledger, ...extra].sort(
    (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
  );

  res.json(merged);
});

/**
 * Customer 36 — "add money". Step 1: open a Razorpay order.
 *
 * Nothing is credited here — only once `/:orderId/verify` confirms a real
 * payment against this exact order and amount. Crediting on the strength of
 * a client-sent "it worked" would be real spendable balance against money
 * that may never have arrived.
 */
consumerWalletRouter.post("/topup", async (req, res) => {
  const customerId = actorOf(req).id;
  const amount = (req.body as { amountPaise?: unknown })?.amountPaise;
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0) {
    throw badRequest("Enter an amount to add.", "BAD_AMOUNT");
  }

  const order = await createOrder({
    amountPaise: amount,
    receipt: `topup_${customerId}_${Date.now()}`,
  });

  const doc = await PaymentOrder.create({
    _id: newId("pord"),
    customerId,
    purpose: "wallet_topup",
    amountPaise: amount,
    razorpayOrderId: order.id,
  });

  res.status(201).json({
    orderId: doc._id,
    razorpayOrderId: order.id,
    amountPaise: amount,
    keyId: env.razorpayKeyId,
  });
});

/**
 * Customer 36 — "add money". Step 2: verify the payment and credit it.
 *
 * Guarded on `status: "created"` in the write itself, so a double-fired
 * verify (a retried request, a webhook racing the app) credits the wallet
 * at most once per order.
 */
consumerWalletRouter.post("/topup/:orderId/verify", async (req, res) => {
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
    purpose: "wallet_topup",
  }).lean<PaymentOrderDoc>();
  if (!order) throw notFound("That payment could not be found.");

  if (order.status === "paid") {
    // Same answer as the first time — a retry is indistinguishable from a
    // success, which is the point of checking this before re-verifying.
    res.json({ balancePaise: await walletBalance(customerId) });
    return;
  }

  const verified = verifySignature({
    orderId: order.razorpayOrderId,
    paymentId,
    signature,
  });
  if (!verified) {
    // Left at `created`, not marked `failed` — a bad signature on this call
    // doesn't mean the order itself is dead. The client retries with the
    // same order (Razorpay Checkout's own retry, a flaky connection) and a
    // later call with the real pair must still be able to succeed. `failed`
    // is for a state only something that knows the order truly can't be
    // completed — a payment-failure webhook, say — should ever set.
    throw conflict("That payment could not be verified.", "BAD_SIGNATURE");
  }

  const settled = await PaymentOrder.findOneAndUpdate(
    { _id: order._id, status: "created" },
    { $set: { status: "paid", razorpayPaymentId: paymentId } },
    { new: true },
  );
  if (!settled) {
    // Lost the race to another verify of the same order — same answer either way.
    res.json({ balancePaise: await walletBalance(customerId) });
    return;
  }

  await WalletEntry.create({
    _id: newId("wtx"),
    customerId,
    kind: "topup",
    label: "Added via Razorpay",
    amountPaise: order.amountPaise,
    status: "completed",
  });

  res.json({ balancePaise: await walletBalance(customerId) });
});
