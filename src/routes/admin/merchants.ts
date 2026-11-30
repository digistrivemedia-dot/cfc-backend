import { Router } from "express";
import type { MerchantListItem } from "@cfc/types";
import { badRequest, conflict, notFound } from "../../error";
import { actorOf, requireAuth, requireSection } from "../../middleware/auth";
import { audit } from "../../models/audit";
import { newId } from "../../models/id";
import { Merchant, type MerchantDoc } from "../../models/merchant";
import { normalisePhone } from "../../auth/otp";
import { param } from "../../params";

/**
 * Admin — merchant accounts.
 *
 * There is no application queue here: a shop is added by an admin who has
 * already vetted it by phone or in person, and it can sign in and receive
 * requests from the moment it is created. The only thing this router changes
 * afterwards is whether a shop is suspended.
 */
export const adminMerchantsRouter = Router();

adminMerchantsRouter.use(requireAuth, requireSection("merchants"));

function toListItem(m: MerchantDoc): MerchantListItem {
  return {
    id: m._id,
    shopName: m.shopName,
    ownerName: m.ownerName,
    phone: m.phone,
    area: m.area,
    status: m.status,
    acceptingRequests: m.acceptingRequests,
    createdAt: m.createdAt.toISOString(),
  };
}

function str(body: unknown, field: string, label: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest(`${label} is required.`, "MISSING_FIELD");
  }
  return value.trim();
}

adminMerchantsRouter.get("/", async (req, res) => {
  const search =
    typeof req.query["search"] === "string" ? req.query["search"].trim() : "";

  const filter = search
    ? {
        $or: [
          { shopName: { $regex: search, $options: "i" } },
          { phone: { $regex: search, $options: "i" } },
          { area: { $regex: search, $options: "i" } },
        ],
      }
    : {};

  const rows = await Merchant.find(filter)
    .sort({ createdAt: -1 })
    .lean<MerchantDoc[]>();

  res.json(rows.map(toListItem));
});

/** Admin — add a shop. Created already approved, accepting requests. */
adminMerchantsRouter.post("/", async (req, res) => {
  const shopName = str(req.body, "shopName", "Shop name");
  const ownerName = str(req.body, "ownerName", "Owner name");
  const phone = normalisePhone((req.body as { phone?: unknown })?.phone);
  const addressLine = str(req.body, "addressLine", "Address");
  const area = str(req.body, "area", "Area");
  const city = str(req.body, "city", "City");
  const pincode = str(req.body, "pincode", "Pincode");

  const openTime =
    typeof (req.body as Record<string, unknown>)["openTime"] === "string"
      ? ((req.body as Record<string, unknown>)["openTime"] as string)
      : "09:00";
  const closeTime =
    typeof (req.body as Record<string, unknown>)["closeTime"] === "string"
      ? ((req.body as Record<string, unknown>)["closeTime"] as string)
      : "20:00";

  const rawCategoryIds = (req.body as Record<string, unknown>)["categoryIds"];
  const categoryIds = Array.isArray(rawCategoryIds)
    ? rawCategoryIds.filter((c): c is string => typeof c === "string")
    : [];

  const existing = await Merchant.findOne({ phone }).lean();
  if (existing) {
    throw conflict("A shop is already registered against that number.", "DUPLICATE");
  }

  const doc = await Merchant.create({
    _id: newId("mer"),
    shopName,
    ownerName,
    phone,
    addressLine,
    area,
    city,
    pincode,
    categoryIds,
    openTime,
    closeTime,
    status: "approved",
    acceptingRequests: true,
  });

  await audit(actorOf(req), "merchant.created", { subject: doc._id });
  res.status(201).json(toListItem(doc.toObject() as MerchantDoc));
});

/** Admin — suspend or reinstate a shop. */
adminMerchantsRouter.patch("/:id", async (req, res) => {
  const status = (req.body as { status?: unknown })?.status;
  if (status !== "approved" && status !== "suspended") {
    throw badRequest("Choose a valid status.", "BAD_STATUS");
  }

  const doc = await Merchant.findOneAndUpdate(
    { _id: param(req, "id") },
    { $set: { status } },
    { new: true },
  ).lean<MerchantDoc>();
  if (!doc) throw notFound("That shop could not be found.");

  await audit(actorOf(req), "merchant.status_changed", {
    subject: doc._id,
    detail: { status },
  });
  res.json(toListItem(doc));
});
