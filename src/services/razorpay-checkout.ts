import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env";
import { ApiError, notConfigured } from "../error";

/**
 * Razorpay **Checkout** — customers paying CFC. A separate product and a
 * separate file from `services/razorpay.ts` (RazorpayX payouts, CFC paying
 * pros out): different APIs, different keys in general, and a stub in one
 * must never be mistaken for the other being ready.
 *
 * `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET` alone are enough for Checkout —
 * unlike payouts, there is no separate account number to activate.
 */

export function checkoutConfigured(): boolean {
  return env.razorpayKeyId !== "" && env.razorpayKeySecret !== "";
}

function authHeader(): string {
  const token = Buffer.from(`${env.razorpayKeyId}:${env.razorpayKeySecret}`).toString(
    "base64",
  );
  return `Basic ${token}`;
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
}

/**
 * Creates an order for the Checkout widget to open against.
 *
 * One request to `POST /v1/orders`, basic-auth'd with the key pair — the
 * same shape of call `services/razorpay.ts` documents for payouts. `receipt`
 * is CFC's own reference (a wallet top-up or booking id), so a dispute can
 * be traced from Razorpay's dashboard back to the row that caused it.
 */
export async function createOrder(input: {
  amountPaise: number;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<RazorpayOrder> {
  if (!checkoutConfigured()) {
    throw notConfigured("Online payment");
  }

  let response: Response;
  try {
    response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: authHeader(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency: "INR",
        receipt: input.receipt,
        notes: input.notes ?? {},
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // The gateway, not our own config — keys are present, Razorpay just
    // didn't answer. A 503 "not configured" would tell an operator to go
    // check keys that are fine.
    throw new ApiError(
      502,
      "Could not reach Razorpay. Please try again.",
      "RAZORPAY_UNREACHABLE",
    );
  }

  if (!response.ok) {
    // Razorpay's error body is `{ error: { description, code, ... } }` —
    // surfaced when present so "the order was rejected" has a reason.
    const reason = await response
      .json()
      .then((body: unknown) => (body as { error?: { description?: string } })?.error?.description)
      .catch(() => undefined);
    throw new ApiError(
      502,
      reason ?? "Razorpay could not create that order. Please try again.",
      "RAZORPAY_ORDER_FAILED",
    );
  }

  return (await response.json()) as RazorpayOrder;
}

/**
 * Verifies a completed Checkout payment belongs to the order it claims.
 *
 * Razorpay's documented check: HMAC-SHA256 of `order_id|payment_id`, keyed
 * with the key **secret**, must equal `razorpay_signature`. Timing-safe
 * compare — a signature is a secret-derived value, and a faster-fails
 * string compare is exactly the side channel that turns into a forged
 * payment.
 */
export function verifySignature(input: {
  orderId: string;
  paymentId: string;
  signature: string;
}): boolean {
  if (!checkoutConfigured()) return false;

  const expected = createHmac("sha256", env.razorpayKeySecret)
    .update(`${input.orderId}|${input.paymentId}`)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(input.signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
