import { Router } from "express";
import { badRequest, conflict, notFound } from "../../error";
import {
  actorOf,
  requireAuth,
  requirePermission,
  requireSection,
} from "../../middleware/auth";
import { ProLedger, proBalance, type ProLedgerDoc } from "../../models/pro-ledger";
import { Pro, type ProDoc } from "../../models/pro";
import { audit } from "../../models/audit";
import { newId } from "../../models/id";
import { param } from "../../params";
import {
  Payout,
  approvePayouts,
  payPayout,
  rejectPayout,
  type PayoutDoc,
} from "../../services/payout";
import {
  pendingSettlementPaise,
  settlePro,
  settlementQueue,
  unsettledJobs,
} from "../../services/earnings";
import { payoutsConfigured } from "../../services/razorpay";

/**
 * Admin 16, 18 — the pro wallet, the settlement queue and the payout queue.
 *
 * Gated on `payments.approve_payout`, which the agreement gives to the Super
 * Admin alone: this is money leaving the platform.
 *
 * ## Two queues, and they are not the same queue
 *
 * **Settlement** puts money *into* a pro's wallet. A completed job records
 * what it is worth and nothing more; an operator releases it here. That is
 * the deliberate manual step — no job pays itself.
 *
 * **Payout** takes money *out* of the wallet to a bank account, after the pro
 * asks for it. Approving commits CFC; a separate send actually transfers.
 *
 * A pro therefore cannot be paid anything an operator did not release, and an
 * operator cannot accidentally wire money a pro never requested.
 */
export const adminPayoutsRouter = Router();

adminPayoutsRouter.use(requireAuth, requireSection("payments"));

adminPayoutsRouter.get("/", async (req, res) => {
  const status = typeof req.query["status"] === "string" ? req.query["status"] : "all";
  const filter = status === "all" ? {} : { status };

  const rows = await Payout.find(filter)
    .sort({ requestedAt: 1 })
    .lean<PayoutDoc[]>();

  res.json(
    rows.map((p) => ({
      id: p._id,
      proId: p.proId,
      proName: p.proName,
      amountPaise: p.amountPaise,
      method: p.method,
      destinationLast4: p.destinationLast4,
      requestedAt: p.requestedAt.toISOString(),
      status: p.status,
      failureReason: p.failureReason ?? null,
      paidAt: p.paidAt?.toISOString() ?? null,
      /**
       * How long the pro has been waiting, in hours.
       *
       * On the row because a withdrawal request is a pro waiting on CFC with
       * nothing they can do about it, and the longest wait is the one an
       * operator should clear first.
       */
      waitingHours: Math.round((Date.now() - p.requestedAt.getTime()) / 3_600_000),
    })),
  );
});

/**
 * Admin — every pro CFC owes money to. **The settlement queue.**
 *
 * This is the screen the manual settlement model exists for: how many pros are
 * owed, how much each, and how much of it is already past the quoted window.
 * Longest wait first.
 *
 * `transferable` says whether RazorpayX could actually pay a withdrawal
 * afterwards. Releasing a settlement does not need it — that only moves money
 * inside CFC's own books — so it is reported rather than enforced, which lets
 * an operator keep settling honestly while the keys are still outstanding.
 */
adminPayoutsRouter.get("/settlements/pending", async (_req, res) => {
  const rows = await settlementQueue();

  res.json({
    rows,
    totalPendingPaise: rows.reduce((t, r) => t + r.pendingPaise, 0),
    totalMaturedPaise: rows.reduce((t, r) => t + r.maturedPaise, 0),
    proCount: rows.length,
    transferable: payoutsConfigured(),
  });
});

/** Admin — the individual jobs behind one pro's pending figure. */
adminPayoutsRouter.get("/settlements/:proId/jobs", async (req, res) => {
  const proId = param(req, "proId");
  const pro = await Pro.findById(proId).lean<ProDoc>();
  if (!pro) throw notFound("Pro not found.");

  const jobs = await unsettledJobs(proId);

  res.json(
    jobs.map((j) => ({
      bookingId: j.bookingId,
      bookingReference: j.bookingReference,
      grossPaise: j.grossPaise,
      gstPaise: j.gstPaise,
      cfcFeePaise: j.cfcFeePaise,
      netPaise: j.netPaise,
      creditedPaise: j.creditedPaise,
      owedPaise: j.owedPaise,
      completedAt: j.completedAt.toISOString(),
      dueAt: j.dueAt.toISOString(),
      matured: j.matured,
    })),
  );
});

/**
 * Admin — release money into one pro's wallet.
 *
 * `amountPaise` defaults on the screen to everything owed but may be sent
 * lower; the remainder stays owed and returns in the next batch, so an edited
 * figure defers money rather than writing it off. More than is owed is
 * **refused, not clamped** — an operator who typed an extra digit should be
 * told, not watch a different number get paid.
 *
 * Audited, because this is the one action that decides what a professional is
 * actually paid and when.
 */
adminPayoutsRouter.post(
  "/settlements/:proId/transfer",
  requirePermission("payments.approve_payout"),
  async (req, res) => {
    const proId = param(req, "proId");
    const body = (req.body ?? {}) as { amountPaise?: unknown };

    if (
      typeof body.amountPaise !== "number" ||
      !Number.isInteger(body.amountPaise)
    ) {
      throw badRequest("An amount must be a whole number of paise.", "BAD_AMOUNT");
    }

    const actor = actorOf(req);
    const outcome = await settlePro({
      proId,
      amountPaise: body.amountPaise,
      by: actor.name,
    });

    if (!outcome.ok) throw conflict(outcome.reason, "SETTLE_FAILED");

    await audit(actor, "pro.settlement.released", {
      subject: proId,
      detail: {
        creditedPaise: outcome.result.creditedPaise,
        jobsCovered: outcome.result.jobsCovered,
        remainingPaise: outcome.result.remainingPaise,
        // Recorded when the operator released less than was owed, because
        // that is the decision worth being able to look up later.
        editedDown: outcome.result.remainingPaise > 0,
      },
    });

    res.json(outcome.result);
  },
);

/**
 * Admin 18 — approve, individually or in a **batch**.
 *
 * One endpoint takes a list, because approving fourteen payouts one request at
 * a time is how an operator ends up with seven approved and seven not after a
 * dropped connection. Each is still guarded individually, so a partial batch is
 * reported rather than silently half-applied.
 */
adminPayoutsRouter.post(
  "/approve",
  requirePermission("payments.approve_payout"),
  async (req, res) => {
    const ids = (req.body as { payoutIds?: unknown })?.payoutIds;
    if (!Array.isArray(ids) || ids.some((i) => typeof i !== "string") || ids.length === 0) {
      throw badRequest("Which payouts?", "MISSING_IDS");
    }

    const actor = actorOf(req);
    const result = await approvePayouts(ids as string[], actor.name);

    await audit(actor, "payout.approved", {
      detail: { approved: result.approved, skipped: result.skipped },
    });

    res.json(result);
  },
);

/**
 * Admin 18 — send an approved payout to the pro's bank. **Money leaves here.**
 *
 * Separate from approval on purpose: approval is a reviewable decision, a
 * transfer is not reversible. `services/razorpay.ts` is the only thing that
 * touches the gateway, and it answers 503 until RazorpayX is keyed — so this
 * endpoint reports honestly that the transfer could not be sent rather than
 * marking a payout paid against a transfer that never happened.
 */
adminPayoutsRouter.post(
  "/:id/pay",
  requirePermission("payments.approve_payout"),
  async (req, res) => {
    const payoutId = param(req, "id");
    const actor = actorOf(req);

    const result = await payPayout(payoutId);

    if (!result.ok) {
      // Audited even on failure: an attempt to move money is worth a record
      // whether or not it succeeded.
      await audit(actor, "payout.transfer_failed", {
        subject: payoutId,
        detail: { reason: result.reason },
      });
      throw conflict(result.reason, "TRANSFER_FAILED");
    }

    // RazorpayX payouts are usually asynchronous — `payPayout` only reports
    // `status: "paid"` once RazorpayX itself confirms it synchronously, which
    // is uncommon. The more usual outcome is `"approved"`: the transfer was
    // accepted and is on its way, confirmed later by the webhook
    // (`routes/webhooks.ts`). The audit action and response both say which.
    await audit(
      actor,
      result.status === "paid" ? "payout.paid" : "payout.transfer_initiated",
      {
        subject: payoutId,
        detail: {
          providerPayoutId: result.providerPayoutId,
          providerStatus: result.providerStatus,
        },
      },
    );

    res.json({
      ok: true,
      status: result.status,
      providerPayoutId: result.providerPayoutId,
    });
  },
);

adminPayoutsRouter.post(
  "/:id/reject",
  requirePermission("payments.approve_payout"),
  async (req, res) => {
    const reason = (req.body as { reason?: unknown })?.reason;
    if (typeof reason !== "string" || reason.trim().length < 3) {
      // The pro reads this, and their money has just been sent back.
      throw badRequest("A reason is required.", "REASON_REQUIRED");
    }

    const actor = actorOf(req);
    const result = await rejectPayout(param(req, "id"), actor.name, reason.trim());
    if (!result.ok) throw conflict(result.reason ?? "Could not reject.", "REJECT_FAILED");

    await audit(actor, "payout.rejected", {
      subject: param(req, "id"),
      detail: { reason: reason.trim() },
    });

    res.json({ ok: true });
  },
);

/**
 * Admin 16 — one pro's wallet, row by row.
 *
 * `pendingSettlementPaise` is reported alongside the balance but is **not
 * part of it**: it is money CFC owes and has not released, so it has no
 * ledger row yet. Summing the two would show an operator a wallet figure the
 * pro cannot see and cannot withdraw.
 */
adminPayoutsRouter.get("/wallet/:proId", async (req, res) => {
  const proId = param(req, "proId");
  const pro = await Pro.findById(proId).lean<ProDoc>();
  if (!pro) throw notFound("Pro not found.");

  const [rows, balance, pendingSettlement] = await Promise.all([
    ProLedger.find({ proId }).sort({ at: -1 }).lean<ProLedgerDoc[]>(),
    proBalance(proId),
    pendingSettlementPaise(proId),
  ]);

  res.json({
    proId,
    proName: pro.name,
    ...balance,
    /** Earned, owed, awaiting release. Never added to the balance above. */
    pendingSettlementPaise: pendingSettlement,
    entries: rows.map((r) => ({
      id: r._id,
      proId: r.proId,
      kind: r.kind,
      label: r.label,
      amountPaise: r.amountPaise,
      at: r.at.toISOString(),
      grossPaise: r.grossPaise,
      gstPaise: r.gstPaise,
      feePaise: r.feePaise,
    })),
  });
});

/**
 * Admin 16 — a manual wallet adjustment.
 *
 * For corrections an operator has to make: a disputed penalty reversed, a
 * credit missed because of a failure elsewhere. **A new row, never an edit** —
 * the ledger is append-only, so a correction is a compensating entry and the
 * original stays visible.
 *
 * A reason is required and audited. An unexplained adjustment to someone's pay
 * is the single most questionable row in this system.
 */
adminPayoutsRouter.post(
  "/wallet/:proId/adjust",
  requirePermission("payments.approve_payout"),
  async (req, res) => {
    const proId = param(req, "proId");
    const body = (req.body ?? {}) as { amountPaise?: unknown; reason?: unknown };

    if (typeof body.amountPaise !== "number" || !Number.isInteger(body.amountPaise)) {
      throw badRequest("An amount must be a whole number of paise.", "BAD_AMOUNT");
    }
    if (body.amountPaise === 0) {
      throw badRequest("An adjustment of zero does nothing.", "BAD_AMOUNT");
    }
    if (typeof body.reason !== "string" || body.reason.trim().length < 3) {
      throw badRequest("A reason is required.", "REASON_REQUIRED");
    }

    const pro = await Pro.findById(proId).lean<ProDoc>();
    if (!pro) throw notFound("Pro not found.");

    const negative = body.amountPaise < 0;
    await ProLedger.create({
      _id: newId("ple"),
      proId,
      // A negative adjustment is recorded as a penalty, which is what it is
      // from the pro's side — and it keeps the two readable apart on their
      // statement.
      kind: negative ? "penalty" : "adjustment",
      label: body.reason.trim(),
      amountPaise: body.amountPaise,
      availableAt: new Date(),
      at: new Date(),
    });

    const actor = actorOf(req);
    await audit(actor, negative ? "pro.penalty.applied" : "pro.wallet.adjusted", {
      subject: proId,
      detail: { amountPaise: body.amountPaise, reason: body.reason.trim() },
    });

    res.status(201).json(await proBalance(proId));
  },
);
