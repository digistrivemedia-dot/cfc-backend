import { Router } from "express";
import { actorOf, requireAuth, requireSection, scopeArea } from "../../middleware/auth";
import { OpsAlert, type OpsAlertDoc } from "../../models/ops-alert";
import { sweepJobWatch } from "../../services/job-watch";

/**
 * The job-safety queue — jobs running well past their own estimate, and
 * customers who say a pro is still at their place after the job closed.
 *
 * Same shape as `admin/dispatch.ts`'s alert queue on purpose: one list of
 * unacknowledged rows, scoped by pincode the same way `/dispatch/live` is, so
 * an area admin sees only their own pincodes while a sub admin or the super
 * admin sees everything.
 */
export const adminAlertsRouter = Router();

adminAlertsRouter.use(requireAuth, requireSection("bookings"));

adminAlertsRouter.get("/", async (req, res) => {
  const pincodes = scopeArea(req);
  // The live queue (default) is unacknowledged work, oldest first — the one an
  // operator should pick up next. `history=1` is the notifications module's
  // full log, newest first, acknowledged rows included — a row is never
  // deleted on resolution (see the model), so this is the only place a past
  // alert is still readable once someone has acted on it.
  const history = req.query["history"] === "1";

  const rows = await OpsAlert.find({
    ...(history ? {} : { acknowledgedAt: { $exists: false } }),
    ...(pincodes ? { pincode: { $in: pincodes } } : {}),
  })
    .sort({ at: history ? -1 : 1 })
    .limit(200)
    .lean<OpsAlertDoc[]>();

  res.json(
    rows.map((a) => ({
      id: a._id,
      kind: a.kind,
      bookingId: a.bookingId,
      bookingReference: a.bookingReference,
      serviceName: a.serviceName,
      area: a.area,
      proName: a.proName,
      detail: a.detail,
      at: a.at.toISOString(),
      acknowledgedAt: a.acknowledgedAt ? a.acknowledgedAt.toISOString() : null,
      acknowledgedBy: a.acknowledgedBy ?? null,
    })),
  );
});

adminAlertsRouter.post("/:id/acknowledge", async (req, res) => {
  const actor = actorOf(req);
  await OpsAlert.updateOne(
    { _id: req.params.id, acknowledgedAt: { $exists: false } },
    { $set: { acknowledgedAt: new Date(), acknowledgedBy: actor.name } },
  );
  res.status(204).end();
});

/**
 * Runs the sweep now. The timer does this on its own every 10 seconds; this
 * exists so the self-check can assert on it without sleeping through real
 * wall-clock time, same reason `/dispatch/sweep` exists.
 */
adminAlertsRouter.post("/sweep", async (_req, res) => {
  res.json(await sweepJobWatch());
});
