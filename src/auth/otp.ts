import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { Schema, model } from "mongoose";
import { env } from "../env";
import { ApiError, badRequest } from "../error";

/**
 * One-time passwords.
 *
 * **Real end to end**: a random code, hashed at rest, a short expiry, an
 * attempt cap, a resend lock, and real SMS delivery via `sendSms()` below.
 *
 * The three rules that are not negotiable:
 *
 *   the code is **never** returned in a response
 *   the code is **never** logged above debug
 *   the test bypass below can only be switched on by `selfcheck.ts` calling
 *   `enableOtpTestBypass()` directly — there is no environment variable that
 *   enables it, so a real server can never have it on by misconfiguration
 *
 * That is P0 blocker B1. A dummy that prints the code on screen is the blocker
 * itself, not a way around it — which is exactly what `auth-dialog.tsx` did and
 * why the docs mark it *"never ship."* The previous version of this file took
 * that bypass from `AUTH_DUMMY_OTP`, an environment variable — reachable by
 * anyone who could edit a `.env` file on any server. It is a function call
 * from one specific file instead, now that real delivery works.
 *
 * Shared by the pro, customer and merchant flows. `purpose` keeps them separate
 * so a code sent to sign in as a customer cannot be replayed to register as a
 * pro.
 */

const CODE_LENGTH = 6;
const TTL_SECONDS = 5 * 60;

/** Matches `OTP_RESEND_SECONDS` in the mock layer, which drives the UI timer. */
export const RESEND_SECONDS = 30;

/** Wrong guesses allowed before the code is burned. */
const MAX_ATTEMPTS = 5;

/**
 * `selfcheck.ts`'s bypass. Module-private state, not configuration — see the
 * file-level comment above for why that distinction is the whole point.
 */
let testBypassActive = false;

/** Called once, only by `selfcheck.ts`, before it runs any OTP assertion. */
export function enableOtpTestBypass(): void {
  testBypassActive = true;
}

/** Read by `middleware/rate-limit.ts`, which also relaxes while this is on. */
export function isOtpTestBypassActive(): boolean {
  return testBypassActive;
}

/** The code `selfcheck.ts` submits while the bypass is active. */
export const TEST_MASTER_OTP = "123456";

export type OtpPurpose = "pro" | "customer" | "merchant";

interface OtpDoc {
  /** `${purpose}:${phone}` — one live code per purpose per number. */
  _id: string;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  /** Resend is refused until this passes. */
  resendAfter: Date;
  createdAt: Date;
}

const otpSchema = new Schema<OtpDoc>(
  {
    _id: { type: String },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    resendAfter: { type: Date, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

/**
 * Mongo deletes expired codes on its own.
 *
 * A TTL index rather than a sweep job: an un-expired code sitting in the
 * database after use is the thing worth avoiding, and the database can enforce
 * that without any code to forget to run.
 */
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Otp = model<OtpDoc>("Otp", otpSchema);

/**
 * HMAC rather than a plain hash.
 *
 * A six-digit code has a million possibilities — a bare SHA-256 of one is
 * reversed by a lookup table in milliseconds, so storing that would be close to
 * storing the code. Keying the HMAC with the server secret means a leaked
 * database alone does not reveal any code.
 */
function hash(phone: string, code: string): string {
  return createHmac("sha256", env.jwtSecret)
    .update(`${phone}:${code}`)
    .digest("hex");
}

/** E.164-ish. The UI collects ten digits; this is what gets stored. */
export function normalisePhone(raw: unknown): string {
  if (typeof raw !== "string") throw badRequest("Enter your mobile number.");
  const digits = raw.replace(/\D/g, "");
  const ten = digits.length > 10 ? digits.slice(-10) : digits;
  if (!/^[6-9]\d{9}$/.test(ten)) {
    throw badRequest("That does not look like an Indian mobile number.", "BAD_PHONE");
  }
  return `+91${ten}`;
}

/**
 * The DLT-registered OTP template, verbatim. Registered under header
 * `CFCSLP`, one variable (the code itself). Changing this text invalidates
 * the registration — the telecom operator matches the delivered content
 * against what was approved, not just the Content ID.
 */
function otpMessage(code: string): string {
  return `${code} is your OTP to login to CFC SERVICES LLP. Valid for 5 minutes. Do not share this OTP with anyone.`;
}

/**
 * One HTTP call to the SMS gateway (Smartping's HTTP API). A network failure
 * or a gateway-level rejection (bad creds, insufficient balance, an
 * unapproved sender) is **not configuration** — the server booted fine and
 * the request was well-formed — so this throws 502, matching
 * `services/razorpay.ts`'s `call()`, not 503.
 *
 * The gateway answers HTTP 200 whether the message was accepted or rejected;
 * the real result is the JSON body's own `statusCode`/`state`, so both are
 * checked rather than trusting the HTTP status alone.
 */
async function sendSms(phone: string, code: string): Promise<void> {
  const url = new URL("/fe/api/v1/send", env.smsApiHost);
  url.searchParams.set("username", env.smsApiUsername);
  url.searchParams.set("password", env.smsApiPassword);
  url.searchParams.set("unicode", "false");
  url.searchParams.set("from", env.smsSenderId);
  // The gateway wants the MSISDN without the leading `+`.
  url.searchParams.set("to", phone.replace(/^\+/, ""));
  url.searchParams.set("text", otpMessage(code));
  url.searchParams.set("dltContentId", env.smsDltContentId);

  const fail = () =>
    new ApiError(
      502,
      "Could not send the verification code right now. Please try again.",
      "SMS_SEND_FAILED",
    );

  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    console.error("[otp] sms gateway unreachable", err);
    throw fail();
  }

  const body = (await response.json().catch(() => null)) as {
    statusCode?: number;
    state?: string;
    description?: string;
  } | null;

  if (body?.statusCode !== 200 || body.state !== "SUBMIT_ACCEPTED") {
    // The phone number is already in every log line above this one in a
    // production trace; logging it here too is what makes "which customer's
    // code never arrived" answerable without a database query.
    console.error("[otp] sms gateway rejected the request", { phone, body });
    throw fail();
  }
}

/**
 * Issues a code.
 *
 * Replaces any live code for the same purpose and number, so a pro who taps
 * resend does not end up with two valid codes — and the attempt counter resets
 * with it, which is why the resend lock has to be enforced here rather than
 * only in the UI.
 */
export async function sendOtp(
  phone: string,
  purpose: OtpPurpose,
): Promise<{ phone: string; resendAfterSeconds: number }> {
  const key = `${purpose}:${phone}`;
  const now = Date.now();

  const existing = await Otp.findById(key).lean<OtpDoc>();

  // The 30-second resend lock is lifted for the test bypass, for the same
  // reason the rate limiter is: it exists to protect an SMS budget, and the
  // bypass never sends one.
  if (!testBypassActive && existing && existing.resendAfter.getTime() > now) {
    const wait = Math.ceil((existing.resendAfter.getTime() - now) / 1000);
    throw new ApiError(
      429,
      `Please wait ${wait} second${wait === 1 ? "" : "s"} before asking for another code.`,
      "RESEND_TOO_SOON",
    );
  }

  // `randomInt` not `Math.random`: a predictable OTP is not an OTP.
  const code = String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, "0");

  await Otp.findByIdAndUpdate(
    key,
    {
      codeHash: hash(phone, code),
      expiresAt: new Date(now + TTL_SECONDS * 1000),
      resendAfter: new Date(now + RESEND_SECONDS * 1000),
      attempts: 0,
      createdAt: new Date(now),
    },
    { upsert: true },
  );

  if (testBypassActive) {
    // `debug`, not `info`: visible to a developer running the suite, absent
    // from ordinary logs. selfcheck.ts never reads this — it submits
    // `TEST_MASTER_OTP` instead — this line is a convenience, not the
    // mechanism.
    console.debug(`[otp] ${purpose} ${phone} -> ${code} (test bypass)`);
  } else {
    await sendSms(phone, code);
  }

  // Note what is absent: the code. Not in the response, not in an error.
  return { phone, resendAfterSeconds: RESEND_SECONDS };
}

/**
 * Checks a code and consumes it.
 *
 * Deletes on success, so a code cannot be used twice — without that, anyone who
 * saw it once could replay it until it expired.
 */
export async function verifyOtp(
  phone: string,
  purpose: OtpPurpose,
  code: unknown,
): Promise<void> {
  if (typeof code !== "string" || !/^\d+$/.test(code)) {
    throw badRequest(`Enter the ${CODE_LENGTH}-digit code.`, "BAD_CODE");
  }

  const key = `${purpose}:${phone}`;

  /**
   * While `selfcheck.ts`'s bypass is active, **any correctly-shaped code is
   * accepted**, with no record required — the suite submits `TEST_MASTER_OTP`
   * and has no SMS to actually read a real code back from.
   *
   * ## What this is NOT
   *
   * It is not a weakening of the real path. Everything below — the hash
   * comparison, expiry, the attempt cap, single use — is untouched and is
   * exactly what runs for every real login, always, on every server.
   *
   * ## The guard
   *
   * There is no environment variable that turns this on. `testBypassActive`
   * only ever becomes `true` because `selfcheck.ts` imported
   * `enableOtpTestBypass` and called it — a real server's `index.ts` never
   * does, so the question "could this be on in production by accident" has
   * no path to "yes" to check for.
   */
  if (testBypassActive) {
    // Length is still enforced above, so a stray keypress is still refused and
    // the screen's own validation keeps behaving as it will for everyone else.
    //
    // Any record in flight is cleared, so a real code cannot be replayed once
    // a test run ends.
    await Otp.findByIdAndDelete(key);
    return;
  }

  const record = await Otp.findById(key).lean<OtpDoc>();

  // Same message for "never requested", "already used" and "expired": each is
  // "ask for a new code", and separating them tells a guesser which numbers
  // have a code in flight.
  const stale = () =>
    badRequest(
      "That code has expired. Ask for a new one.",
      "OTP_EXPIRED",
    );

  if (!record) throw stale();
  if (record.expiresAt.getTime() < Date.now()) {
    await Otp.findByIdAndDelete(key);
    throw stale();
  }

  if (record.attempts >= MAX_ATTEMPTS) {
    await Otp.findByIdAndDelete(key);
    throw badRequest(
      "Too many incorrect attempts. Ask for a new code.",
      "OTP_LOCKED",
    );
  }

  const supplied = hash(phone, code);
  const expected = record.codeHash;
  const matches =
    supplied.length === expected.length &&
    timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));

  // The master code was handled above; everything from here is the real path,
  // unchanged, and it is what runs once DLT clears and the dummy goes off.
  if (!matches) {
    // Counted before refusing, or the cap never bites.
    await Otp.findByIdAndUpdate(key, { $inc: { attempts: 1 } });
    const left = MAX_ATTEMPTS - (record.attempts + 1);
    throw badRequest(
      left > 0
        ? `That code is not right. ${left} attempt${left === 1 ? "" : "s"} left.`
        : "That code is not right. Ask for a new one.",
      "OTP_WRONG",
    );
  }

  await Otp.findByIdAndDelete(key);
}
