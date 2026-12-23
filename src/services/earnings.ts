import type {
  EarningsPeriod,
  ProSettlementQueueRow,
  SettlementTransferResult,
} from "@cfc/types";
import { SETTLEMENT_DAYS } from "@cfc/types";
import { ProLedger, proBalance } from "../models/pro-ledger";
import { Booking, type BookingDoc } from "../models/booking";
import { Pro, type ProDoc } from "../models/pro";
import { notify } from "../models/notification";
import { newId } from "../models/id";

/**
 * Pro 19–25 and Admin 16 — what a pro earned, and when they are paid it.
 *
 * **One function owns each period's cutoff**, and that is the whole reason this
 * module exists rather than each route computing its own window.
 * `PRO-OPEN-ITEMS` 4.4 records the alternative: the summary counted from the
 * start of the calendar week while the chart walked back a fixed seven days,
 * so on a Wednesday the same screen showed a **₹1,205 disagreement about the
 * pro's own income.** Both windows were defensible, which was exactly the
 * problem. A chart that does not add up to the figure above it destroys trust
 * in both numbers.
 *
 * ## Earned is not paid
 *
 * The same rule applies to the two halves of this file, which must not be
 * confused. `earningsSummary` and friends read the **ledger** — money the pro
 * already holds. `unsettledJobs` and `settlementQueue` read the **bookings** —
 * money CFC owes and has not released. Completing a job moves nothing; an
 * admin releasing it does, through `settlePro`, and that is the only path
 * into the ledger for job money.
 */

/** Paise as whole rupees, for a notification or a refusal a human reads. */
function rupees(paise: number): string {
  return `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
}

/**
 * The start of a period. **The single source.**
 *
 * Calendar-aligned, not rolling: "this week" means since Monday, because that
 * is what a pro means by it. Anything reading a period reads this.
 *
 * `undefined` for `"all"` — there is no cutoff, by definition — rather than
 * some arbitrarily early sentinel date. `settledJobs`'s `from` param is
 * already optional for exactly this case.
 */
export function cutoffFor(period: EarningsPeriod): Date | undefined {
  if (period === "all") return undefined;

  const d = new Date();
  d.setHours(0, 0, 0, 0);

  if (period === "today") return d;

  if (period === "week") {
    // Monday as the week's start. `getDay()` returns 0 for Sunday, which is
    // the end of the week here rather than the beginning.
    const day = d.getDay();
    const backToMonday = day === 0 ? 6 : day - 1;
    d.setDate(d.getDate() - backToMonday);
    return d;
  }

  d.setDate(1);
  return d;
}

/**
 * Jobs this pro finished, newest first, optionally since a cutoff.
 *
 * **The source for everything a pro is shown about their earnings.** Read
 * from the completed bookings, not the wallet, and that distinction is the
 * point: "you earned ₹8,000 this week" has to mean the work they did. Reading
 * the wallet would report ₹0 to a pro who finished six jobs an admin has not
 * released yet — their own screen calling them idle for the platform's
 * scheduling.
 *
 * It is also the only source that can be **per job** at all. A release covers
 * several jobs in one ledger row, so the transaction history (Pro 23) cannot
 * be built from the wallet without inventing a per-job split that nothing
 * recorded.
 */
export async function settledJobs(proId: string, from?: Date): Promise<BookingDoc[]> {
  return Booking.find({
    proId,
    status: "completed",
    settlement: { $ne: null },
    ...(from ? { completedAt: { $gte: from } } : {}),
  })
    .sort({ completedAt: -1 })
    .lean<BookingDoc[]>();
}

export async function earningsSummary(
  proId: string,
  period: EarningsPeriod,
): Promise<{
  grossPaise: number;
  gstPaise: number;
  cfcFeePaise: number;
  netPaise: number;
  jobCount: number;
}> {
  const rows = await settledJobs(proId, cutoffFor(period));

  return {
    grossPaise: rows.reduce((t, r) => t + (r.settlement?.grossPaise ?? 0), 0),
    gstPaise: rows.reduce((t, r) => t + (r.settlement?.gstPaise ?? 0), 0),
    cfcFeePaise: rows.reduce((t, r) => t + (r.settlement?.cfcFeePaise ?? 0), 0),
    netPaise: rows.reduce((t, r) => t + (r.settlement?.netPaise ?? 0), 0),
    jobCount: rows.length,
  };
}

/**
 * Pro 22 — a daily series for the chart.
 *
 * Built from the same rows and **the same cutoff** the summary sums, so the two
 * cannot disagree.
 *
 * Days with no work are kept as zero rather than skipped: a gap in a line reads
 * as missing data, a zero reads as a day off, and only one of those is true.
 *
 * `"all"` is bucketed by **month**, not day — a pro's whole history can span
 * years, and a one-bar-per-day axis back to their first job would be both
 * unreadable and a few thousand empty buckets. Still the same rows the
 * summary sums, so the two still cannot disagree; only the bucket width
 * changes.
 */
export async function earningsSeries(
  proId: string,
  period: EarningsPeriod,
): Promise<{ day: string; netPaise: number; jobs: number }[]> {
  const cutoff = cutoffFor(period);
  const rows = await settledJobs(proId, cutoff);

  if (period === "all") return monthlySeries(rows);

  // Every other period has a real cutoff — only `"all"`, handled above,
  // returns `undefined`.
  const buckets = new Map<string, { netPaise: number; jobs: number }>();
  const cursor = new Date(cutoff as Date);
  const end = new Date();
  while (cursor <= end) {
    buckets.set(cursor.toDateString(), { netPaise: 0, jobs: 0 });
    cursor.setDate(cursor.getDate() + 1);
  }

  for (const row of rows) {
    const when = row.completedAt ?? row.settlement?.at;
    if (!when) continue;
    const bucket = buckets.get(when.toDateString());
    if (bucket) {
      bucket.netPaise += row.settlement?.netPaise ?? 0;
      bucket.jobs += 1;
    }
  }

  // Weekday labels while the window is short enough for them to be unique; a
  // date once it is not. "Mon" five times down a month's axis is worse than no
  // label at all.
  const short = buckets.size <= 7;

  return [...buckets.entries()].map(([key, v]) => {
    const d = new Date(key);
    return {
      day: d.toLocaleDateString("en-IN", {
        ...(short ? { weekday: "short" as const } : {}),
        day: "numeric",
        ...(short ? {} : { month: "short" as const }),
      }),
      netPaise: v.netPaise,
      jobs: v.jobs,
    };
  });
}

/** One bucket per calendar month, from the pro's earliest settled job (or
 * this month, if they have none) through the current one. */
function monthlySeries(
  rows: BookingDoc[],
): { day: string; netPaise: number; jobs: number }[] {
  const now = new Date();
  const monthKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;

  const dated = rows
    .map((r) => r.completedAt ?? r.settlement?.at)
    .filter((d): d is Date => d !== undefined && d !== null);
  const earliest = dated.length > 0 ? new Date(Math.min(...dated.map((d) => d.getTime()))) : now;

  const buckets = new Map<string, { label: Date; netPaise: number; jobs: number }>();
  const cursor = new Date(earliest.getFullYear(), earliest.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth(), 1);
  while (cursor <= end) {
    buckets.set(monthKey(cursor), { label: new Date(cursor), netPaise: 0, jobs: 0 });
    cursor.setMonth(cursor.getMonth() + 1);
  }

  for (const row of rows) {
    const when = row.completedAt ?? row.settlement?.at;
    if (!when) continue;
    const bucket = buckets.get(monthKey(when));
    if (bucket) {
      bucket.netPaise += row.settlement?.netPaise ?? 0;
      bucket.jobs += 1;
    }
  }

  return [...buckets.values()].map((v) => ({
    // The year only when the span crosses one — "Jan" eleven times down a
    // single-year axis is plenty; a multi-year history needs it disambiguated.
    day: v.label.toLocaleDateString("en-IN", {
      month: "short",
      ...(buckets.size > 12 ? { year: "2-digit" as const } : {}),
    }),
    netPaise: v.netPaise,
    jobs: v.jobs,
  }));
}

/**
 * Every completed job, newest first. Pro 23.
 *
 * One row per job, which is only possible from the bookings: a release covers
 * several jobs in a single wallet row, so this read the wallet and would now
 * show one line per *transfer* on a screen whose whole purpose is per-job
 * reconciliation.
 *
 * `paid` is carried so the screen can distinguish work that has been settled
 * from work still owed, without a second request.
 */
export async function earningsHistory(proId: string): Promise<
  {
    bookingId: string;
    bookingReference: string;
    grossPaise: number;
    gstPaise: number;
    cfcFeePaise: number;
    cfcFeeBps: number;
    netPaise: number;
    completedAt: string;
    paid: boolean;
  }[]
> {
  const rows = await settledJobs(proId);

  return rows.map((r) => {
    const s = r.settlement;
    const gross = s?.grossPaise ?? 0;
    const fee = s?.cfcFeePaise ?? 0;
    const net = s?.netPaise ?? 0;
    return {
      bookingId: r._id,
      bookingReference: r.reference,
      grossPaise: gross,
      gstPaise: s?.gstPaise ?? 0,
      cfcFeePaise: fee,
      // The rate frozen on the job, so a historical row keeps what it was
      // actually charged even after an admin changes the setting.
      cfcFeeBps: s?.cfcFeeBps ?? (gross > 0 ? Math.round((fee / gross) * 10_000) : 0),
      netPaise: net,
      completedAt: (r.completedAt ?? s?.at ?? new Date()).toISOString(),
      paid: (s?.creditedPaise ?? 0) >= net && net > 0,
    };
  });
}

/** When a job's money is due, by the quoted expectation. */
function dueAt(completedAt: Date): Date {
  return new Date(completedAt.getTime() + SETTLEMENT_DAYS * 86_400_000);
}

/**
 * One completed job with money still owed on it.
 *
 * `owedPaise` is `netPaise` less whatever has already been released, so a job
 * part-paid by an edited-down transfer reports only the remainder.
 */
export interface UnsettledJob {
  bookingId: string;
  bookingReference: string;
  proId: string;
  netPaise: number;
  creditedPaise: number;
  owedPaise: number;
  grossPaise: number;
  gstPaise: number;
  cfcFeePaise: number;
  completedAt: Date;
  dueAt: Date;
  /** Past the quoted `SETTLEMENT_DAYS`. The pro is waiting longer than promised. */
  matured: boolean;
}

/**
 * Every completed job with money still owed, oldest first.
 *
 * **The single source for "what CFC owes".** The admin queue, the pro's
 * pending screen and the allocation inside `settlePro` all read this, so
 * there is no second definition of owed that could drift from it —
 * `PRO-OPEN-ITEMS` 4.4 records what that costs: two defensible windows showed
 * a ₹1,205 disagreement about one pro's own income on a single screen.
 *
 * Oldest first because that is both the fair order to pay in and the order
 * `settlePro` consumes when an admin releases less than the full amount.
 */
export async function unsettledJobs(proId?: string): Promise<UnsettledJob[]> {
  const rows = await Booking.find({
    ...(proId === undefined ? {} : { proId }),
    status: "completed",
    settlement: { $ne: null },
  })
    .sort({ completedAt: 1 })
    .lean<BookingDoc[]>();

  const now = Date.now();

  return rows
    .flatMap((b) => {
      const s = b.settlement;
      // A completed booking with no frozen settlement predates settlement
      // being recorded at all; there is no figure to owe against.
      if (!s || b.proId === null) return [];

      const credited = s.creditedPaise ?? 0;
      const owed = s.netPaise - credited;
      // Fully released, or released beyond the owed figure by a correction.
      if (owed <= 0) return [];

      const completedAt = b.completedAt ?? s.at;
      const due = dueAt(completedAt);

      return [
        {
          bookingId: b._id,
          bookingReference: b.reference,
          proId: b.proId,
          netPaise: s.netPaise,
          creditedPaise: credited,
          owedPaise: owed,
          grossPaise: s.grossPaise,
          gstPaise: s.gstPaise,
          cfcFeePaise: s.cfcFeePaise,
          completedAt,
          dueAt: due,
          matured: due.getTime() <= now,
        },
      ];
    })
    .sort((a, b) => a.completedAt.getTime() - b.completedAt.getTime());
}

/**
 * Admin — every pro CFC owes money to, worst-waited first.
 *
 * `maturedPaise` is split out from `pendingPaise` rather than filtered on,
 * because an admin working this queue needs both: the matured figure is what
 * is late against the quoted five days, and the total is what a Transfer
 * would actually release.
 */
export async function settlementQueue(): Promise<ProSettlementQueueRow[]> {
  const jobs = await unsettledJobs();
  if (jobs.length === 0) return [];

  const byPro = new Map<string, UnsettledJob[]>();
  for (const job of jobs) {
    const list = byPro.get(job.proId);
    if (list) list.push(job);
    else byPro.set(job.proId, [job]);
  }

  const pros = await Pro.find({ _id: { $in: [...byPro.keys()] } })
    .select({ name: 1 })
    .lean<Pick<ProDoc, "_id" | "name">[]>();
  const nameOf = new Map(pros.map((p) => [p._id, p.name]));

  const rows = await Promise.all(
    [...byPro.entries()].map(async ([proId, list]) => {
      const { availablePaise } = await proBalance(proId);
      return {
        proId,
        proName: nameOf.get(proId) ?? proId,
        pendingPaise: list.reduce((t, j) => t + j.owedPaise, 0),
        maturedPaise: list
          .filter((j) => j.matured)
          .reduce((t, j) => t + j.owedPaise, 0),
        jobCount: list.length,
        // `list` is oldest-first out of `unsettledJobs`.
        oldestCompletedAt: (list[0]?.completedAt ?? new Date()).toISOString(),
        walletAvailablePaise: availablePaise,
      };
    }),
  );

  // Longest wait at the top: that pro is the one with a grievance.
  return rows.sort(
    (a, b) => Date.parse(a.oldestCompletedAt) - Date.parse(b.oldestCompletedAt),
  );
}

/** What CFC owes one pro across every job, for their own screens. */
export async function pendingSettlementPaise(proId: string): Promise<number> {
  const jobs = await unsettledJobs(proId);
  return jobs.reduce((t, j) => t + j.owedPaise, 0);
}

export type SettleResult =
  | { ok: true; result: SettlementTransferResult }
  | { ok: false; reason: string };

/**
 * Admin — release money into a pro's wallet.
 *
 * **The only thing that pays a pro.** Completing a job freezes what it is
 * worth and nothing more; an operator decides when, and how much, actually
 * moves. `SETTLEMENT_DAYS` is the expectation quoted to the pro, not a gate —
 * an admin may release early, which is the whole reason the step is manual.
 *
 * ## Allocation, and why the amount is allowed to be short
 *
 * `amountPaise` defaults to everything owed but may be edited down. It is
 * consumed **oldest job first**, advancing each job's `creditedPaise` until
 * the amount runs out; whatever is left unpaid stays on the remaining jobs and
 * comes back in the next batch. So an edited-down transfer defers money, it
 * never writes it off — there is no path here that makes an owed rupee
 * disappear.
 *
 * ## Why each job is claimed conditionally
 *
 * Every increment is guarded on the `creditedPaise` the allocation was
 * computed against. Two operators working the queue at once, or one
 * double-tapping Transfer, therefore cannot release the same money twice: the
 * second write matches nothing and that job is skipped rather than paid again.
 * The ledger row is written for what was *actually* claimed, so the wallet can
 * never exceed what the jobs recorded.
 */
export async function settlePro(input: {
  proId: string;
  amountPaise: number;
  /** Admin name, for the pro's statement and the audit trail. */
  by: string;
}): Promise<SettleResult> {
  const { proId, amountPaise } = input;

  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    return { ok: false, reason: "Enter an amount greater than zero." };
  }

  const pro = await Pro.findById(proId).lean<ProDoc>();
  if (!pro) return { ok: false, reason: "That account no longer exists." };

  const jobs = await unsettledJobs(proId);
  const owed = jobs.reduce((t, j) => t + j.owedPaise, 0);

  if (owed <= 0) {
    return { ok: false, reason: "There is nothing outstanding for this pro." };
  }
  if (amountPaise > owed) {
    // Refused rather than clamped. An operator who typed one digit too many
    // should see that, not watch the platform quietly pay a different figure.
    return {
      ok: false,
      reason: `That is more than the ${rupees(owed)} outstanding.`,
    };
  }

  let remaining = amountPaise;
  let claimed = 0;
  let jobsCovered = 0;

  for (const job of jobs) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, job.owedPaise);

    // Guarded on the figure this allocation was computed against. A booking
    // settled before `creditedPaise` existed on the schema has the field
    // genuinely absent rather than 0 — `{ creditedPaise: 0 }` does not match
    // a missing field in Mongo, so without the `$exists` branch the guard
    // silently failed on every such row forever, and the loop fell through
    // to crediting a *later* job instead of the one actually being released.
    const updated = await Booking.updateOne(
      {
        _id: job.bookingId,
        ...(job.creditedPaise === 0
          ? {
              $or: [
                { "settlement.creditedPaise": 0 },
                { "settlement.creditedPaise": { $exists: false } },
              ],
            }
          : { "settlement.creditedPaise": job.creditedPaise }),
      },
      { $inc: { "settlement.creditedPaise": take } },
    );

    // Someone else released this job between the read and the write. Leave it
    // to them and move on; the amount simply covers fewer jobs.
    if (updated.modifiedCount !== 1) continue;

    remaining -= take;
    claimed += take;
    jobsCovered += 1;
  }

  if (claimed <= 0) {
    return {
      ok: false,
      reason: "Those jobs were just settled by someone else. Reload the queue.",
    };
  }

  /**
   * One row for the transfer, not one per job.
   *
   * It is a single decision moving a single sum, and the pro's statement
   * should read the way their bank will. The per-job breakdown stays on the
   * bookings, which the admin settlement view reads.
   */
  await ProLedger.create({
    _id: newId("ple"),
    proId,
    kind: "credit",
    label:
      jobsCovered === 1
        ? `Settlement — 1 job, released by ${input.by}`
        : `Settlement — ${jobsCovered} jobs, released by ${input.by}`,
    amountPaise: claimed,
    // Released means released. Holding it further would be two waits for one
    // decision — see the note on `availableAt`.
    availableAt: new Date(),
    at: new Date(),
  });

  await notify({
    role: "pro",
    to: proId,
    kind: "payout",
    title: "Earnings credited",
    body: `${rupees(claimed)} has been added to your wallet${
      jobsCovered === 1 ? "" : ` for ${jobsCovered} jobs`
    }. You can withdraw it now.`,
    href: "/earnings",
  });

  return {
    ok: true,
    result: {
      proId,
      creditedPaise: claimed,
      jobsCovered,
      remainingPaise: owed - claimed,
    },
  };
}
