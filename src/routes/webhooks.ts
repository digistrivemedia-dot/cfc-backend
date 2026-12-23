import { createHmac, timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import { env } from "../env";
import { payoutsConfigured } from "../services/razorpay";
import { applyWebhookOutcome } from "../services/payout";
import { audit } from "../models/audit";
import { notConfigured } from "../error";
import type { Actor } from "@cfc/types";

/**
 * Inbound callbacks from third parties — no bearer token, because the caller
 * isn't a signed-in actor. Each route verifies its own signature instead.
 *
 * Mounted in `app.ts` **before** the global `express.json()` call, with its
 * own `express.raw()` scoped to this one path. Signature verification needs
 * the exact bytes the sender transmitted; running the global JSON parser
 * first would hand this route an already-reserialized object instead, and a
 * reserialized body doesn't reproduce the original signature.
 */
export const webhooksRouter = Router();

/** No real actor signed this request — RazorpayX did. Logged as one anyway,
 * because "who moved this payout" should never have a gap in the audit
 * trail just because the mover was a webhook rather than a person. There is
 * no "system" role in `@cfc/types`'s closed `Role` union, so this borrows
 * `super_admin` rather than widening that shared type for one caller. */
const RAZORPAYX_SYSTEM_ACTOR: Actor = {
  id: "system:razorpayx",
  name: "RazorpayX webhook",
  role: "super_admin",
};

/**
 * RazorpayX reports what finally happened to a payout — `payout.processed`,
 * `payout.failed`, `payout.rejected`, `payout.reversed`. Needed because
 * `services/razorpay.ts`'s `send()` only gets a synchronous acknowledgement
 * (usually `queued`/`processing`, rarely a terminal status outright); this is
 * how `services/payout.ts`'s `payPayout` ever learns the real outcome of the
 * common case.
 *
 * [VERIFY] the exact payload shape (`event`, `payload.payout.entity`) and the
 * signature header's name against a live sandbox delivery before this
 * carries real money — written from documentation, not yet exercised against
 * a real webhook.
 */
webhooksRouter.post(
  "/razorpayx",
  // Raw, not JSON — see the module comment on why this has to come before
  // the app's global body parser.
  express.raw({ type: "*/*", limit: "256kb" }),
  async (req, res) => {
    if (!payoutsConfigured()) {
      // Same honesty as every other unconfigured call in this integration —
      // never silently 200 a webhook this deployment can't actually verify.
      throw notConfigured("RazorpayX payouts");
    }

    const signature = req.header("x-razorpay-signature");
    const raw = req.body as Buffer;

    if (!signature || !verifySignature(raw, signature)) {
      res.status(400).json({ ok: false, error: "Invalid signature." });
      return;
    }

    let payload: {
      event?: string;
      payload?: { payout?: { entity?: Record<string, unknown> } };
    };
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      res.status(400).json({ ok: false, error: "Invalid JSON." });
      return;
    }

    const entity = payload.payload?.payout?.entity;
    const event = payload.event;

    if (!event || !entity || typeof entity.id !== "string") {
      // Recognised-but-unusable shape (a webhook for some other entity type,
      // or a format change) — still 200, so RazorpayX doesn't retry something
      // that will never parse differently.
      res.json({ ok: true, ignored: true });
      return;
    }

    const referenceId =
      typeof entity.reference_id === "string" ? entity.reference_id : entity.id;
    const providerStatus =
      typeof entity.status === "string" ? entity.status : "unknown";

    await applyWebhookOutcome(referenceId, entity.id, event, providerStatus);

    await audit(RAZORPAYX_SYSTEM_ACTOR, "payout.webhook", {
      subject: referenceId,
      detail: { event, providerStatus, providerPayoutId: entity.id },
    });

    // Always 200 once verified and handled — a non-2xx here makes RazorpayX
    // retry an event this deployment already successfully processed.
    res.json({ ok: true });
  },
);

function verifySignature(raw: Buffer, signature: string): boolean {
  const expected = createHmac("sha256", env.razorpayxWebhookSecret)
    .update(raw)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
