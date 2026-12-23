import { createHash } from "node:crypto";
import { env } from "../env";
import { ApiError, notConfigured } from "../error";

/**
 * RazorpayX payouts — **the only place in this codebase that moves CFC's money
 * out.**
 *
 * One file, one credential pair, so there is exactly one thing to audit, one
 * thing to key, and one thing to point a log at when a pro says a transfer
 * never arrived. Nothing else imports `razorpayxKeyId`/`razorpayxKeySecret`.
 *
 * ## The direction of money, which is the whole design
 *
 * Customers pay **into** CFC's RazorpayX account. A pro is paid **out of** that
 * same account when they withdraw. There is no path where a customer pays a
 * professional directly: the platform takes GST and its fee from the job
 * (`settle()`), an admin releases what is left into the pro's wallet
 * (`settlePro()`), and this is what finally sends it to their bank. So CFC's
 * balance is the float, and a payout is a debit against it.
 *
 * ## Three calls, not one
 *
 * RazorpayX cannot pay an arbitrary bank account or UPI handle directly — it
 * pays a **Fund Account**, which has to exist first and is itself owned by a
 * **Contact**. `ensureContact()` and `createFundAccount()` are two separate
 * exports rather than one combined call precisely so `services/payout.ts`
 * can persist the Contact id the moment it exists, before attempting the
 * Fund Account — a bad IFSC or a network blip failing the second call must
 * not throw away the first call's result along with the error, or every
 * retry creates another orphan Contact at RazorpayX. `send()` only ever
 * moves money once a fund account id already exists.
 * `services/payout.ts` caches both resulting ids on `Pro.bank` so a
 * returning pro's second withdrawal skips straight to `send()`.
 *
 * ## Unconfigured answers 503, and never pretends
 *
 * RazorpayX is activated separately from Razorpay Checkout, and this file
 * deliberately reads its own `RAZORPAYX_KEY_ID`/`RAZORPAYX_KEY_SECRET` rather
 * than the Checkout pair in `env.ts` — see that file's comment for why, even
 * if your dashboard happens to issue the same literal values for both. Until
 * every value (including the webhook secret — see `routes/webhooks.ts`) is
 * set, every exported call here throws a 503 that says so.
 *
 * Neither call here ever resolves to a fake success. A payout flipped to
 * `paid` with no transfer behind it is indistinguishable, a week later, from
 * one that genuinely went out — and the person it is taken from is the pro,
 * who then cannot prove they were not paid. `send()` returns exactly what
 * RazorpayX reports; `services/payout.ts` is the one that decides whether
 * that's reason to call it `paid` yet.
 */

const RAZORPAYX_BASE = "https://api.razorpay.com/v1";

/** Every credential present, including the webhook secret. Anything less is
 * not usable: a payout that can be sent but never confirmed is stuck. */
export function payoutsConfigured(): boolean {
  return (
    env.razorpayxKeyId !== "" &&
    env.razorpayxKeySecret !== "" &&
    env.razorpayPayoutAccount !== "" &&
    env.razorpayxWebhookSecret !== ""
  );
}

function authHeader(): string {
  const token = Buffer.from(
    `${env.razorpayxKeyId}:${env.razorpayxKeySecret}`,
  ).toString("base64");
  return `Basic ${token}`;
}

/**
 * One request to the RazorpayX API, with the error handling every call here
 * needs: a network failure is Razorpay's gateway, not our own config, so it
 * answers 502 rather than a misleading 503; a non-2xx surfaces Razorpay's own
 * `error.description` so a thrown reason is always something an operator or a
 * pro can actually read, matching `razorpay-checkout.ts`'s `createOrder`.
 */
async function call<T>(
  path: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${RAZORPAYX_BASE}${path}`, {
      method: "POST",
      headers: {
        Authorization: authHeader(),
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ApiError(
      502,
      "Could not reach RazorpayX. Please try again.",
      "RAZORPAYX_UNREACHABLE",
    );
  }

  if (!response.ok) {
    const reason = await response
      .json()
      .then(
        (resBody: unknown) =>
          (resBody as { error?: { description?: string } })?.error?.description,
      )
      .catch(() => undefined);
    throw new ApiError(
      502,
      reason ?? "RazorpayX rejected that request. Please try again.",
      "RAZORPAYX_REQUEST_FAILED",
    );
  }

  return (await response.json()) as T;
}

export interface ContactInput {
  proId: string;
  beneficiaryName: string;
}

/**
 * Resolve-or-create the RazorpayX Contact that owns a pro's Fund Account(s).
 *
 * Split out from fund-account creation (below) rather than one combined
 * call, and deliberately the first thing `services/payout.ts`'s
 * `resolveDestination` persists — a Contact succeeding and the *following*
 * Fund Account call then failing (a bad IFSC, a network blip) must not throw
 * away the Contact id along with the error, or every retry creates another
 * orphan Contact at RazorpayX instead of reusing the one already made.
 */
export async function ensureContact(input: ContactInput): Promise<string> {
  if (!payoutsConfigured()) {
    throw notConfigured("RazorpayX payouts");
  }

  const contact = await call<{ id: string }>("/contacts", {
    name: input.beneficiaryName,
    type: "vendor",
    reference_id: input.proId,
  });
  return contact.id;
}

export interface FundAccountInput {
  contactId: string;
  beneficiaryName: string;
  mode: "bank" | "upi";
  /** Bank only. */
  accountNumber?: string | undefined;
  ifsc?: string | undefined;
  /** UPI only. */
  upiId?: string | undefined;
}

/**
 * Create a Fund Account under an existing Contact.
 *
 * No resolve-or-create half here, unlike `ensureContact` — a caller only
 * reaches this at all when `Pro.bank.razorpay{Bank,Upi}FundAccountId` is
 * already absent (checked by `services/payout.ts`'s `resolveDestination`),
 * so creating one is always the right thing to do.
 */
export async function createFundAccount(
  input: FundAccountInput,
): Promise<string> {
  if (!payoutsConfigured()) {
    throw notConfigured("RazorpayX payouts");
  }

  // [VERIFY] The `vpa` fund-account shape (`account_type: "vpa"`, `vpa:
  // {address}`) is RazorpayX's documented pattern for UPI destinations, but
  // wasn't directly confirmed against current docs while writing this —
  // check it against a real sandbox call before relying on it in production.
  const body =
    input.mode === "bank"
      ? {
          contact_id: input.contactId,
          account_type: "bank_account",
          bank_account: {
            name: input.beneficiaryName,
            ifsc: input.ifsc,
            account_number: input.accountNumber,
          },
        }
      : {
          contact_id: input.contactId,
          account_type: "vpa",
          vpa: { address: input.upiId },
        };

  const fundAccount = await call<{ id: string }>("/fund_accounts", body);
  return fundAccount.id;
}

export interface PayoutTransfer {
  /** CFC's own payout id. Sent as `reference_id` (max 40 chars — this is a
   * single id, well under that) and as the seed for the idempotency key. */
  reference: string;
  amountPaise: number;
  mode: "bank" | "upi";
  fundAccountId: string;
}

export interface PayoutTransferResult {
  /** RazorpayX's own payout id, kept so a dispute can be traced at their end. */
  providerPayoutId: string;
  /** Exactly what RazorpayX reports now: `queued`, `processing`, `processed`,
   * `rejected`, `cancelled`, … — often not yet terminal. `services/payout.ts`
   * decides what that means for `Payout.status`; this file does not. */
  providerStatus: string;
}

/**
 * A stable idempotency key for one (payout, destination) pair.
 *
 * Deterministic rather than random, so a retried request — a timeout, a
 * crashed process — reuses the exact same key and RazorpayX's own dedup takes
 * over, instead of two transfers landing for one payout. Changes automatically
 * if the destination changes (a different `fundAccountId`), which is exactly
 * the case where a fresh attempt is wanted. Shaped as a UUID because
 * RazorpayX's idempotency header is documented as one
 * (`X-Payout-Idempotency: {UUID}`) — the version/variant nibbles are forced so
 * it reads as a normal (if not truly random) UUID v4.
 */
function idempotencyKey(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ((parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  const h = hex.join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Send a payout to a professional's bank account or UPI handle.
 *
 * One request to `POST /v1/payouts`: `account_number` is CFC's own RazorpayX
 * account (the source), `fund_account_id` the beneficiary (resolved
 * separately, see above), `mode` fixed to `NEFT` for a bank transfer — no
 * practical per-transaction cap, and its same-day-to-next-day timing matches
 * the expectation `services/payout.ts` already sets for a pro, unlike `IMPS`'s
 * instant-but-capped alternative. `queue_if_low_balance: true` so a payout
 * that would otherwise bounce for CFC's own balance queues instead of failing
 * outright. [VERIFY] exact status strings and the idempotency header's name
 * against a live sandbox call before this carries real money.
 */
export async function send(
  transfer: PayoutTransfer,
): Promise<PayoutTransferResult> {
  if (!payoutsConfigured()) {
    // Named precisely, because "payments" would send someone to look at
    // Checkout keys, which are a different product and will not fix this.
    throw notConfigured("RazorpayX payouts");
  }

  const key = idempotencyKey(`${transfer.reference}:${transfer.fundAccountId}`);

  const result = await call<{ id: string; status: string }>(
    "/payouts",
    {
      account_number: env.razorpayPayoutAccount,
      fund_account_id: transfer.fundAccountId,
      amount: transfer.amountPaise,
      currency: "INR",
      mode: transfer.mode === "upi" ? "UPI" : "NEFT",
      purpose: "payout",
      queue_if_low_balance: true,
      reference_id: transfer.reference,
      narration: "CFC payout",
    },
    { "X-Payout-Idempotency": key },
  );

  return { providerPayoutId: result.id, providerStatus: result.status };
}
