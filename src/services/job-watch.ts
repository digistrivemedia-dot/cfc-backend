import { Booking, type BookingDoc } from "../models/booking";
import { notify } from "../models/notification";
import { OpsAlert } from "../models/ops-alert";
import { Pro, type ProDoc } from "../models/pro";
import { newId } from "../models/id";

/**
 * Two independent safety checks on a running or just-finished job, each on
 * its own timer-driven sweep rather than anything a client reports about
 * itself — see `sweepDispatch` for why this is a sweep and not a request
 * handler.
 *
 * 1. **A job running 30% past the pro's own estimate** raises an alert to
 *    the admins who cover that pincode. The estimate is typed by the pro at
 *    the same moment as the start OTP (`startJob`), so it is honest about
 *    what they expected, not something they can backdate once running late.
 * 2. **Ten minutes after completion**, the customer is asked whether the
 *    pro has actually left. Their answer — not the completion event itself —
 *    is what can surface a pro who lingers after the job is closed.
 */

/** 30% over the pro's own estimate. From the owner's own number — not a config value yet. */
const OVERRUN_FACTOR = 1.3;
const DEPARTURE_CHECK_DELAY_MS = 10 * 60 * 1000;

export async function sweepJobWatch(): Promise<{
  overrunAlerted: number;
  departureAsked: number;
}> {
  const now = new Date();

  // -- 1. Jobs running well past their own estimate --------------------------
  const running = await Booking.find({
    status: "in_progress",
    estimatedMinutes: { $ne: null },
    startedAt: { $ne: null },
  }).lean<BookingDoc[]>();

  let overrunAlerted = 0;
  for (const booking of running) {
    if (!booking.startedAt || booking.estimatedMinutes === null) continue;

    const elapsedMinutes = (now.getTime() - booking.startedAt.getTime()) / 60_000;
    if (elapsedMinutes <= booking.estimatedMinutes * OVERRUN_FACTOR) continue;

    const existing = await OpsAlert.findOne({
      bookingId: booking._id,
      kind: "job_overrun",
    }).lean();
    if (existing) continue;

    const pro = booking.proId
      ? await Pro.findById(booking.proId).select({ name: 1 }).lean<Pick<ProDoc, "name">>()
      : null;

    await OpsAlert.create({
      _id: newId("alr"),
      kind: "job_overrun",
      bookingId: booking._id,
      bookingReference: booking.reference,
      serviceName: booking.serviceName,
      area: booking.address.area,
      pincode: booking.address.pincode,
      proId: booking.proId,
      proName: pro?.name ?? null,
      detail: `Estimated ${booking.estimatedMinutes} min — now ${Math.round(elapsedMinutes)} min and still in progress.`,
      at: now,
    });
    overrunAlerted += 1;
  }

  // -- 2. Ten minutes after completion, ask the customer ----------------------
  const cutoff = new Date(now.getTime() - DEPARTURE_CHECK_DELAY_MS);
  const justFinished = await Booking.find({
    status: "completed",
    completedAt: { $lte: cutoff },
    "departureCheck.askedAt": { $exists: false },
  }).lean<BookingDoc[]>();

  let departureAsked = 0;
  for (const booking of justFinished) {
    await Booking.updateOne(
      { _id: booking._id, "departureCheck.askedAt": { $exists: false } },
      { $set: { departureCheck: { askedAt: now } } },
    );
    await notify({
      role: "customer",
      to: booking.customerId,
      kind: "departure_check",
      title: "Has the professional left?",
      body: `${booking.serviceName} is marked done — let us know if they're still at your place.`,
      href: `/bookings/${booking.reference}`,
    });
    departureAsked += 1;
  }

  return { overrunAlerted, departureAsked };
}
