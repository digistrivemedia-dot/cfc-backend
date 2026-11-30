import { Router } from "express";
import type { MerchantProfile } from "@cfc/types";
import { forbidden, notFound } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { Merchant, MERCHANT_CATEGORIES, type MerchantDoc } from "../../models/merchant";

/** Merchant — the shop's own profile. Mostly read-only; see the comment below. */
export const merchantProfileRouter = Router();

merchantProfileRouter.use(requireAuth, (req, _res, next) => {
  if (actorOf(req).role !== "merchant") {
    next(forbidden());
    return;
  }
  next();
});

function project(m: MerchantDoc): MerchantProfile {
  const categoryById = new Map(MERCHANT_CATEGORIES.map((c) => [c.id, c]));
  return {
    id: m._id,
    shopName: m.shopName,
    ownerName: m.ownerName,
    phone: m.phone,
    addressLine: m.addressLine,
    area: m.area,
    city: m.city,
    pincode: m.pincode,
    categories: m.categoryIds
      .map((id) => categoryById.get(id))
      .filter((c): c is (typeof MERCHANT_CATEGORIES)[number] => c !== undefined),
    openTime: m.openTime,
    closeTime: m.closeTime,
    status: m.status,
    acceptingRequests: m.acceptingRequests,
  };
}

merchantProfileRouter.get("/", async (req, res) => {
  const merchant = await Merchant.findById(actorOf(req).id).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");
  res.json(project(merchant));
});

/**
 * The two switches a shop may change itself.
 *
 * Everything else on the profile — name, address, categories — is set by the
 * admin who added the shop (`routes/admin/merchants.ts`) and verified at that
 * point; `acceptingRequests` is operational, used daily, and safe to change
 * without a human reviewing it.
 */
merchantProfileRouter.patch("/", async (req, res) => {
  const body = req.body as { acceptingRequests?: unknown };
  if (typeof body.acceptingRequests !== "boolean") {
    res.status(400).json({
      status: 400,
      message: "Nothing to update.",
      code: "EMPTY_PATCH",
    });
    return;
  }

  const merchant = await Merchant.findByIdAndUpdate(
    actorOf(req).id,
    { $set: { acceptingRequests: body.acceptingRequests } },
    { new: true },
  ).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");

  res.json(project(merchant));
});
