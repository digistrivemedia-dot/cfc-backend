import { Router } from "express";
import type { EarningsPeriod } from "@cfc/types";
import { EARNINGS_PERIODS, SETTLEMENT_DAYS } from "@cfc/types";
import { badRequest, forbidden } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { ProLedger, proBalance, type ProLedgerDoc } from "../../models/pro-ledger";
import { getSettings } from "../../models/settings";
import {
  earningsHistory,
  earningsSeries,
  earningsSummary,
  pendingSettlementPaise,
  unsettledJobs,
} from "../../services/earnings";
import {
  Payout,
  payoutDestinations,
  requestPayout,
  type PayoutDoc,
} from "../../services/payout";

/**
 * Pro 19–25 — earnings and payouts.
 *
 * **Net, never gross.** The figure on a pro's screen has to be the figure that
 * reaches their bank, or they feel short-changed every single time.
 *
 * Two deductions come off a pro's gross before it reaches their wallet: GST,
 * fixed at `PRO_GST_BPS`, and CFC's platform fee, at whatever rate the admin
 * has set (`Settings.platformFeeBps`). Both are shown on every figure here as
 * named, separate lines — never folded together — so a pro who thinks too
 * much was taken can see exactly what each deduction was on the job in
 * question, and raise it against that figure rather than a single number
 * they have to take on trust.
 */
export const proEarningsRouter = Router();

proEarningsRouter.use(requireAuth, (req, _res, next) => {
  if (actorOf(req).role !== "pro") {
    next(forbidden());
    return;
  }
  next();
});

function period(req: { query: Record<string, unknown> }): EarningsPeriod {
  const raw = req.query["period"];
  if (typeof raw !== "string" || !EARNINGS_PERIODS.includes(raw as EarningsPeriod)) {
    throw badRequest("Period must be today, week or month.", "BAD_PERIOD");
  }
  return raw as EarningsPeriod;
}

proEarningsRouter.get("/summary", async (req, res) => {
  res.json(await earningsSummary(actorOf(req).id, period(req)));
});

proEarningsRouter.get("/series", async (req, res) => {
  res.json(await earningsSeries(actorOf(req).id, period(req)));
});

proEarningsRouter.get("/history", async (req, res) => {
  res.json(await earningsHistory(actorOf(req).id));
});

/**
 * Pro 25 — completed jobs CFC has not paid yet.
 *
 * Read from the bookings, not the wallet: these jobs have no wallet row at
 * all until CFC releases them. `dueAt` is the quoted expectation and
 * `overdue` means it has passed — which is a real grievance the pro is
 * entitled to raise, so it is on the row rather than left for them to work
 * out from a date.
 *
 * **Oldest first, overdue at the top**, for the same reason.
 */
proEarningsRouter.get("/pending", async (req, res) => {
  const jobs = await unsettledJobs(actorOf(req).id);

  const rows = jobs.map((j) => ({
    bookingId: j.bookingId,
    bookingReference: j.bookingReference,
    // What is still owed on the job, which is not `netPaise` once a
    // part-settlement has been released against it.
    netPaise: j.owedPaise,
    grossPaise: j.grossPaise,
    gstPaise: j.gstPaise,
    cfcFeePaise: j.cfcFeePaise,
    completedAt: j.completedAt.toISOString(),
    dueAt: j.dueAt.toISOString(),
    overdue: j.matured,
    settlementDays: SETTLEMENT_DAYS,
  }));

  rows.sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    return Date.parse(a.completedAt) - Date.parse(b.completedAt);
  });

  res.json(rows);
});

/**
 * Pro 24 — the payout balance.
 *
 * Three figures, and the reason they are separate is that conflating any two
 * of them shows a pro money they cannot take:
 *
 *   `availablePaise`  in the wallet, withdrawable now
 *   `heldPaise`       in the wallet but still dated forward (legacy rows only)
 *   `pendingPaise`    **not in the wallet** — earned, owed, awaiting CFC
 *
 * The last one is the new one and the one most easily got wrong. It is not a
 * timer running down: CFC releases settlements by hand, so the screen says
 * "within N days" and never "available in N days".
 */
proEarningsRouter.get("/balance", async (req, res) => {
  const proId = actorOf(req).id;
  const [{ availablePaise, heldPaise }, pendingPaise, settings, inFlight] =
    await Promise.all([
      proBalance(proId),
      pendingSettlementPaise(proId),
      getSettings(),
      Payout.findOne({ proId, status: { $in: ["pending", "approved"] } }).lean(),
    ]);

  res.json({
    availablePaise,
    heldPaise,
    pendingPaise,
    settlementDays: SETTLEMENT_DAYS,
    // Zero means no threshold is shown, rather than one being invented. See
    // the note on the settings field.
    minimumPaise: settings.payoutMinimumPaise,
    canWithdraw:
      availablePaise > 0 &&
      availablePaise >= settings.payoutMinimumPaise &&
      inFlight === null,
    // So the screen can say "a payout is already on its way" rather than just
    // disabling the button with no explanation.
    requestInFlight: inFlight !== null,
  });
});

proEarningsRouter.get("/destinations", async (req, res) => {
  res.json(await payoutDestinations(actorOf(req).id));
});

/**
 * Pro 24 — request the payout.
 *
 * Answers **"requested"**, with an expected date. Never "paid": claiming a
 * completed transfer when it was only initiated costs more trust than the delay
 * itself.
 */
proEarningsRouter.post("/payout", async (req, res) => {
  const method = (req.body as { method?: unknown })?.method;
  if (method !== "bank" && method !== "upi") {
    throw badRequest("Choose where the payout should go.", "BAD_METHOD");
  }
  res.json(await requestPayout(actorOf(req).id, method));
});

/** The pro's own payout history. */
proEarningsRouter.get("/payouts", async (req, res) => {
  const rows = await Payout.find({ proId: actorOf(req).id })
    .sort({ requestedAt: -1 })
    .lean<PayoutDoc[]>();

  res.json(
    rows.map((p) => ({
      id: p._id,
      amountPaise: p.amountPaise,
      method: p.method,
      destinationLast4: p.destinationLast4,
      status: p.status,
      requestedAt: p.requestedAt.toISOString(),
      paidAt: p.paidAt?.toISOString() ?? null,
      failureReason: p.failureReason ?? null,
    })),
  );
});

/**
 * Admin 16's data, from the pro's own side — their wallet ledger.
 *
 * Every line, so a pro can reconcile their own statement rather than taking a
 * headline figure on trust.
 */
proEarningsRouter.get("/ledger", async (req, res) => {
  const rows = await ProLedger.find({ proId: actorOf(req).id })
    .sort({ at: -1 })
    .lean<ProLedgerDoc[]>();

  res.json(
    rows.map((r) => ({
      id: r._id,
      kind: r.kind,
      label: r.label,
      amountPaise: r.amountPaise,
      at: r.at.toISOString(),
      grossPaise: r.grossPaise,
      gstPaise: r.gstPaise,
      // A ₹0 CFC fee renders as ₹0 with its reason, never blank — a blank is
      // indistinguishable from data that failed to load.
      feePaise: r.feePaise,
      availableAt: r.availableAt.toISOString(),
      available: r.availableAt.getTime() <= Date.now(),
    })),
  );
});
