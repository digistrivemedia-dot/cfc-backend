import { Router } from "express";
import type {
  MaterialRequestDetail,
  MaterialRequestStatus,
} from "@cfc/types";
import { badRequest, conflict, forbidden, notFound } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { Merchant, type MerchantDoc } from "../../models/merchant";
import {
  MaterialRequest,
  type MaterialRequestDoc,
  type MaterialRequestLineSub,
} from "../../models/material-request";
import { Booking, type BookingDoc } from "../../models/booking";
import { notify } from "../../models/notification";
import { Quotation, type QuotationDoc } from "../../models/quotation";
import { param } from "../../params";

/**
 * Merchant — the material request queue.
 *
 * Every route here reasons about **one merchant's own standing** on a shared
 * document — see `models/material-request.ts` for why there is one request
 * per job rather than one per shop. Nothing here ever reveals which other
 * shop holds a line a merchant did not get to first; it only says "open" or
 * "already taken".
 */
export const merchantRequestsRouter = Router();

merchantRequestsRouter.use(requireAuth, (req, _res, next) => {
  if (actorOf(req).role !== "merchant") {
    next(forbidden());
    return;
  }
  next();
});

async function loadMerchant(id: string): Promise<MerchantDoc> {
  const merchant = await Merchant.findById(id).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");
  return merchant;
}

function mine(line: MaterialRequestLineSub, merchantId: string): boolean {
  return line.claimedByMerchantId === merchantId;
}

function statusFor(
  lines: MaterialRequestLineSub[],
  merchantId: string,
): MaterialRequestStatus {
  const myLines = lines.filter((l) => mine(l, merchantId));
  if (myLines.length === 0) return "pending";
  if (myLines.every((l) => l.collectedAt !== null)) return "collected";
  if (myLines.every((l) => l.readyAt !== null)) return "ready";
  return "accepted";
}

/**
 * Whether this shop has any reason to see the request at all.
 *
 * A shop that claimed part of it keeps seeing it regardless of
 * `acceptingRequests` — pausing new requests must not strand a pickup the shop
 * already committed to.
 */
function visibleTo(
  doc: MaterialRequestDoc,
  merchant: MerchantDoc,
): boolean {
  if (doc.lines.some((l) => mine(l, merchant._id))) return true;
  if (!merchant.acceptingRequests) return false;
  const hasOpenLine = doc.lines.some((l) => l.claimedByMerchantId === null);
  const declined = doc.declinedBy.some((d) => d.merchantId === merchant._id);
  return hasOpenLine && !declined;
}

/**
 * Who the invoice is for. Name and id only — see `@cfc/types`'s module doc on
 * `merchant.ts` for why the rest of the customer's record stays out of this
 * app.
 */
function project(
  doc: MaterialRequestDoc,
  merchantId: string,
  customer: { id: string; name: string },
): MaterialRequestDetail {
  return {
    id: doc._id,
    bookingId: doc.bookingId,
    jobRef: doc.jobRef,
    serviceName: doc.serviceName,
    area: doc.area,
    proName: doc.proName,
    customerId: customer.id,
    customerName: customer.name,
    lineCount: doc.lines.length,
    status: statusFor(doc.lines, merchantId),
    receivedAt: doc.createdAt.toISOString(),
    proNotes: doc.proNotes,
    lines: doc.lines.map((l) => ({
      id: l.id,
      description: l.description,
      quantity: l.quantity,
      unit: l.unit,
      costPaise: l.costPaise,
      claim: l.claimedByMerchantId === null
        ? "open"
        : mine(l, merchantId)
          ? "you"
          : "other",
      merchantCostPaise: mine(l, merchantId) ? l.merchantCostPaise : null,
      // Loose check: a document written before this field existed has it
      // missing (`undefined`) rather than `null` on `.lean()`, and the two
      // must read the same way — "no proposal".
      priceProposal:
        l.proposedPriceByMerchantId == null
          ? null
          : {
              pricePaise: l.proposedPricePaise ?? 0,
              mine: l.proposedPriceByMerchantId === merchantId,
            },
      readyAt: mine(l, merchantId) && l.readyAt
        ? l.readyAt.toISOString()
        : null,
      collectedAt: mine(l, merchantId) && l.collectedAt
        ? l.collectedAt.toISOString()
        : null,
    })),
  };
}

/** One booking's customer, by id — name and id only, never the rest of the record. */
async function customerFor(bookingId: string): Promise<{ id: string; name: string }> {
  const booking = await Booking.findById(bookingId)
    .select({ customerId: 1, customerName: 1 })
    .lean<Pick<BookingDoc, "customerId" | "customerName">>();
  return { id: booking?.customerId ?? "", name: booking?.customerName ?? "" };
}

/** The same, batched for a list of requests rather than one `findById` each. */
async function customersFor(
  bookingIds: string[],
): Promise<Map<string, { id: string; name: string }>> {
  const bookings = await Booking.find({ _id: { $in: bookingIds } })
    .select({ customerId: 1, customerName: 1 })
    .lean<Pick<BookingDoc, "_id" | "customerId" | "customerName">[]>();
  return new Map(
    bookings.map((b) => [b._id, { id: b.customerId, name: b.customerName }]),
  );
}

/** Every request visible to this shop, newest first. */
async function visibleRequests(merchant: MerchantDoc): Promise<MaterialRequestDoc[]> {
  const rows = await MaterialRequest.find({
    // ponytail: area routing disabled — every shop sees every open request
    // regardless of `merchant.area` vs the booking's area, until the area
    // taxonomy is fixed. Restore `area: merchant.area` here once it is.
    lines: {
      $elemMatch: {
        $or: [{ claimedByMerchantId: null }, { claimedByMerchantId: merchant._id }],
      },
    },
  })
    .sort({ createdAt: -1 })
    .lean<MaterialRequestDoc[]>();

  return rows.filter((row) => visibleTo(row, merchant));
}

merchantRequestsRouter.get("/", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const status = typeof req.query["status"] === "string" ? req.query["status"] : "all";

  const rows = await visibleRequests(merchant);
  const customers = await customersFor(rows.map((r) => r.bookingId));
  const fallback = { id: "", name: "" };
  const projected = rows.map((r) =>
    project(r, merchant._id, customers.get(r.bookingId) ?? fallback),
  );
  const items =
    status === "all" ? projected : projected.filter((r) => r.status === status);

  res.json({ items, total: items.length, page: 1, pageSize: items.length, hasMore: false });
});

merchantRequestsRouter.get("/dashboard", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const visible = await visibleRequests(merchant);
  const customers = await customersFor(visible.map((r) => r.bookingId));
  const fallback = { id: "", name: "" };
  const rows = visible.map((r) =>
    project(r, merchant._id, customers.get(r.bookingId) ?? fallback),
  );

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  res.json({
    pending: rows.filter((r) => r.status === "pending").length,
    preparing: rows.filter((r) => r.status === "accepted").length,
    ready: rows.filter((r) => r.status === "ready").length,
    collectedToday: rows.filter(
      (r) =>
        r.status === "collected" &&
        r.lines.some(
          (l) => l.collectedAt !== null && new Date(l.collectedAt) >= startOfDay,
        ),
    ).length,
  });
});

async function loadVisible(
  id: string,
  merchant: MerchantDoc,
): Promise<MaterialRequestDoc> {
  // ponytail: same area-routing bypass as `visibleRequests` above.
  const doc = await MaterialRequest.findOne({
    _id: id,
  }).lean<MaterialRequestDoc>();
  if (!doc || !visibleTo(doc, merchant)) {
    throw notFound("That request could not be found.");
  }
  return doc;
}

merchantRequestsRouter.get("/:id", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const doc = await loadVisible(param(req, "id"), merchant);
  res.json(project(doc, merchant._id, await customerFor(doc.bookingId)));
});

/**
 * Claim one or more lines.
 *
 * Each line is claimed with its own atomic, conditional update — guarded on
 * `claimedByMerchantId: null` — so two shops racing for the same line cannot
 * both win it. `lostLineIds` tells the screen which of the ones it ticked
 * were taken by someone else between loading the page and tapping accept.
 *
 * Claiming also carves the line out of what CFC collects: the customer now
 * pays this shop directly (its own price, via its QR — `materialSuppliersFor`
 * in `routes/consumer/quotations.ts`), so CFC must stop expecting the
 * estimate it added to `Booking.quotedWorkPaise` at quotation-accept time.
 * The amount removed is that original estimate (`costPaise`), not the shop's
 * own price (`merchantCostPaise`) — CFC never held the shop's price, only its
 * own estimate, and that estimate is exactly what it's giving up.
 */
merchantRequestsRouter.post("/:id/accept", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const id = param(req, "id");
  const doc = await loadVisible(id, merchant);

  const body = req.body as { lineIds?: unknown; prices?: unknown };
  const lineIds = Array.isArray(body.lineIds)
    ? body.lineIds.filter((v): v is string => typeof v === "string")
    : [];
  if (lineIds.length === 0) {
    throw badRequest("Choose at least one item to supply.", "NO_LINES");
  }

  const prices = (body.prices ?? {}) as Record<string, unknown>;

  const claimedLineIds: string[] = [];
  const lostLineIds: string[] = [];

  for (const lineId of lineIds) {
    const price = prices[lineId];
    if (typeof price !== "number" || !Number.isInteger(price) || price <= 0) {
      throw badRequest("Set a price for every item you are claiming.", "BAD_PRICE");
    }

    // ponytail: same area-routing bypass as `visibleRequests` above.
    const updated = await MaterialRequest.findOneAndUpdate(
      {
        _id: id,
        lines: { $elemMatch: { id: lineId, claimedByMerchantId: null } },
      },
      {
        $set: {
          "lines.$[line].claimedByMerchantId": merchant._id,
          "lines.$[line].merchantCostPaise": price,
          // Claiming at the listed price wins the race outright — any
          // pending counter-price (this shop's or another's) is moot now.
          "lines.$[line].proposedPriceByMerchantId": null,
          "lines.$[line].proposedPricePaise": null,
          "lines.$[line].proposedAt": null,
        },
      },
      { arrayFilters: [{ "line.id": lineId, "line.claimedByMerchantId": null }] },
    );

    if (updated) {
      claimedLineIds.push(lineId);
      const original = doc.lines.find((l) => l.id === lineId)?.costPaise ?? 0;
      if (original > 0) {
        await Booking.updateOne(
          { _id: doc.bookingId },
          { $inc: { quotedWorkPaise: -original } },
        );
      }
    } else {
      lostLineIds.push(lineId);
    }
  }

  if (claimedLineIds.length === 0) {
    throw conflict(
      "Those items were just taken by another shop. Refresh and try again.",
      "RACE_LOST",
    );
  }

  const fresh = await loadVisible(id, merchant);
  res.json({
    ...project(fresh, merchant._id, await customerFor(fresh.bookingId)),
    claimedLineIds,
    lostLineIds,
  });
});

/**
 * Counter-offer a different price on one open line, instead of claiming it
 * outright at the listed `costPaise`.
 *
 * Does not claim anything. It parks a proposal for the customer to approve or
 * decline (`consumer/quotations.ts`) — only then does this shop actually end
 * up holding the line. Only one shop's proposal can be pending on a line at a
 * time; the line stays open at the listed price in the meantime, so any shop
 * — including this one — can still just claim it outright and that wins.
 */
merchantRequestsRouter.post("/:id/propose-price", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const id = param(req, "id");
  const doc = await loadVisible(id, merchant);

  const body = req.body as { lineId?: unknown; pricePaise?: unknown };
  const lineId = typeof body.lineId === "string" ? body.lineId : "";
  const price = body.pricePaise;
  if (!lineId) throw badRequest("Choose an item.", "NO_LINE");
  if (typeof price !== "number" || !Number.isInteger(price) || price <= 0) {
    throw badRequest("Enter a price.", "BAD_PRICE");
  }

  const line = doc.lines.find((l) => l.id === lineId);
  if (!line) throw notFound("That item could not be found.");

  const updated = await MaterialRequest.findOneAndUpdate(
    {
      _id: id,
      lines: {
        $elemMatch: {
          id: lineId,
          claimedByMerchantId: null,
          proposedPriceByMerchantId: null,
        },
      },
    },
    {
      $set: {
        "lines.$[line].proposedPriceByMerchantId": merchant._id,
        "lines.$[line].proposedPricePaise": price,
        "lines.$[line].proposedAt": new Date(),
      },
    },
    {
      arrayFilters: [
        {
          "line.id": lineId,
          "line.claimedByMerchantId": null,
          "line.proposedPriceByMerchantId": null,
        },
      ],
      new: true,
    },
  ).lean<MaterialRequestDoc>();

  if (!updated) {
    throw conflict(
      "That item already has a price request pending, or has been claimed.",
      "ALREADY_PENDING",
    );
  }

  const quote = await Quotation.findById(doc.quotationId).lean<QuotationDoc>();
  if (quote) {
    await notify({
      role: "customer",
      to: quote.customerId,
      kind: "quotation",
      title: "A shop proposed a different price",
      body: `A shop asked ₹${Math.round(price / 100).toLocaleString("en-IN")} instead of ₹${Math.round(line.costPaise / 100).toLocaleString("en-IN")} for "${line.description}" on ${doc.jobRef}. Review and decide.`,
      href: `/quotes/${doc.quotationId}`,
    });
    await notify({
      role: "pro",
      to: doc.proId,
      kind: "quotation",
      title: "A shop proposed a different material price",
      body: `A shop asked a different price for "${line.description}" on ${doc.jobRef}. The customer will decide.`,
      href: `/jobs/${doc.bookingId}/quote/status`,
    });
  }

  res.json(project(updated, merchant._id, await customerFor(updated.bookingId)));
});

/** Decline — only meaningful before claiming anything. Hides it from this shop's queue. */
merchantRequestsRouter.post("/:id/reject", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const id = param(req, "id");
  const doc = await loadVisible(id, merchant);

  if (doc.lines.some((l) => mine(l, merchant._id))) {
    throw conflict(
      "You have already claimed part of this request — there is nothing left to decline.",
      "ALREADY_CLAIMED",
    );
  }

  const reason = (req.body as { reason?: unknown })?.reason;
  await MaterialRequest.updateOne(
    { _id: id },
    {
      $push: {
        declinedBy: {
          merchantId: merchant._id,
          reason: typeof reason === "string" ? reason.trim() : "",
          at: new Date(),
        },
      },
      // A shop that just said "no" should not leave the customer able to
      // approve a price it already declined to honour.
      $set: {
        "lines.$[mine].proposedPriceByMerchantId": null,
        "lines.$[mine].proposedPricePaise": null,
        "lines.$[mine].proposedAt": null,
      },
    },
    { arrayFilters: [{ "mine.proposedPriceByMerchantId": merchant._id }] },
  );

  res.json({ ok: true });
});

/** Mark every line this shop claimed, and has not yet marked ready, ready. */
merchantRequestsRouter.post("/:id/ready", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const id = param(req, "id");
  const doc = await loadVisible(id, merchant);

  const mineNotReady = doc.lines.filter(
    (l) => mine(l, merchant._id) && l.readyAt === null,
  );
  if (mineNotReady.length === 0) {
    throw conflict("Nothing of yours on this request is waiting to be marked ready.", "NOTHING_TO_READY");
  }

  await MaterialRequest.updateOne(
    { _id: id },
    { $set: { "lines.$[line].readyAt": new Date() } },
    {
      arrayFilters: [
        { "line.claimedByMerchantId": merchant._id, "line.readyAt": null },
      ],
    },
  );

  const fresh = await loadVisible(id, merchant);
  res.json(project(fresh, merchant._id, await customerFor(fresh.bookingId)));
});

/** Mark every ready line this shop claimed as collected by the pro. */
merchantRequestsRouter.post("/:id/collect", async (req, res) => {
  const merchant = await loadMerchant(actorOf(req).id);
  const id = param(req, "id");
  const doc = await loadVisible(id, merchant);

  const mineReadyNotCollected = doc.lines.filter(
    (l) => mine(l, merchant._id) && l.readyAt !== null && l.collectedAt === null,
  );
  if (mineReadyNotCollected.length === 0) {
    throw conflict("Nothing of yours here is ready and waiting to be collected.", "NOTHING_TO_COLLECT");
  }

  await MaterialRequest.updateOne(
    { _id: id },
    { $set: { "lines.$[line].collectedAt": new Date() } },
    {
      arrayFilters: [
        {
          "line.claimedByMerchantId": merchant._id,
          "line.readyAt": { $ne: null },
          "line.collectedAt": null,
        },
      ],
    },
  );

  const fresh = await loadVisible(id, merchant);
  res.json(project(fresh, merchant._id, await customerFor(fresh.bookingId)));
});
