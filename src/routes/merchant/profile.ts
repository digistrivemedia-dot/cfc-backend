import fs from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import type { MerchantProfile } from "@cfc/types";
import { badRequest, conflict, forbidden, notFound } from "../../error";
import { actorOf, requireAuth } from "../../middleware/auth";
import { Merchant, MERCHANT_CATEGORIES, type MerchantDoc } from "../../models/merchant";
import { normalisePhone } from "../../auth/otp";
import { imageUpload, publicPathFor, verifyImageBytes } from "../../middleware/upload";
import { PUBLIC_ROOT } from "../../uploads";

/** Merchant — the shop's own profile. */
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
    logoUrl: m.logoPath ? publicPathFor(m.logoPath) : null,
    qrCodeUrl: m.qrCodePath ? publicPathFor(m.qrCodePath) : null,
  };
}

merchantProfileRouter.get("/", async (req, res) => {
  const merchant = await Merchant.findById(actorOf(req).id).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");
  res.json(project(merchant));
});

/**
 * What a shop may change about itself.
 *
 * Used to be `acceptingRequests` only — name, address and categories were set
 * once by the admin who added the shop and never touched again. The client
 * asked for the shop to be able to correct its own phone, address, hours and
 * supplied categories directly, so each is now accepted here if present,
 * validated on its own, and otherwise left alone.
 */
merchantProfileRouter.patch("/", async (req, res) => {
  const body = req.body as Record<string, unknown>;
  const set: Record<string, unknown> = {};

  if (typeof body["acceptingRequests"] === "boolean") {
    set["acceptingRequests"] = body["acceptingRequests"];
  }

  if (body["phone"] !== undefined) {
    const phone = normalisePhone(body["phone"]);
    const existing = await Merchant.findOne({
      phone,
      _id: { $ne: actorOf(req).id },
    }).lean();
    if (existing) {
      throw conflict("Another shop is already registered against that number.", "DUPLICATE_PHONE");
    }
    set["phone"] = phone;
  }

  for (const field of ["addressLine", "area", "city", "pincode"] as const) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "string" || (body[field] as string).trim() === "") {
      throw badRequest(`${field} cannot be empty.`, "BAD_FIELD");
    }
    set[field] = (body[field] as string).trim();
  }

  for (const field of ["openTime", "closeTime"] as const) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "string" || !/^\d{2}:\d{2}$/.test(body[field] as string)) {
      throw badRequest(`${field} must be an HH:MM time.`, "BAD_FIELD");
    }
    set[field] = body[field];
  }

  if (body["categoryIds"] !== undefined) {
    const raw = body["categoryIds"];
    const known = new Set(MERCHANT_CATEGORIES.map((c) => c.id));
    const categoryIds = Array.isArray(raw)
      ? raw.filter((c): c is string => typeof c === "string" && known.has(c))
      : [];
    if (categoryIds.length === 0) {
      throw badRequest("Choose at least one category you supply.", "NO_CATEGORIES");
    }
    set["categoryIds"] = categoryIds;
  }

  if (Object.keys(set).length === 0) {
    res.status(400).json({
      status: 400,
      message: "Nothing to update.",
      code: "EMPTY_PATCH",
    });
    return;
  }

  const merchant = await Merchant.findByIdAndUpdate(
    actorOf(req).id,
    { $set: set },
    { new: true },
  ).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");

  res.json(project(merchant));
});

async function loadSelf(id: string): Promise<MerchantDoc> {
  const merchant = await Merchant.findById(id).lean<MerchantDoc>();
  if (!merchant) throw notFound("That account no longer exists.");
  return merchant;
}

/**
 * The shop logo, shown on invoices. Optional, and public like a Pro's profile
 * photo — an invoice a customer or pro opens has to be able to load it.
 *
 * Mirrors `routes/pro/onboarding.ts`'s `/profile/photo` exactly: verify the
 * bytes, remove the old file on replace, store the bare filename.
 */
merchantProfileRouter.post(
  "/logo",
  imageUpload.single("file"),
  async (req, res) => {
    const merchant = await loadSelf(actorOf(req).id);
    if (!req.file) throw badRequest("No file was uploaded.", "NO_FILE");

    const ok = await verifyImageBytes(req.file.path);
    if (!ok) {
      await fs.unlink(req.file.path).catch(() => {});
      throw badRequest("That file is not a valid image. JPG, PNG or WebP.", "BAD_FILE_TYPE");
    }

    if (merchant.logoPath) {
      await fs.unlink(path.join(PUBLIC_ROOT, merchant.logoPath)).catch(() => {});
    }

    const filename = path.basename(req.file.path);
    await Merchant.updateOne({ _id: merchant._id }, { $set: { logoPath: filename } });

    res.status(201).json({ logoUrl: publicPathFor(filename) });
  },
);

/** The shop's own payment QR code, uploaded as a plain image. Same pattern as the logo. */
merchantProfileRouter.post(
  "/qr-code",
  imageUpload.single("file"),
  async (req, res) => {
    const merchant = await loadSelf(actorOf(req).id);
    if (!req.file) throw badRequest("No file was uploaded.", "NO_FILE");

    const ok = await verifyImageBytes(req.file.path);
    if (!ok) {
      await fs.unlink(req.file.path).catch(() => {});
      throw badRequest("That file is not a valid image. JPG, PNG or WebP.", "BAD_FILE_TYPE");
    }

    if (merchant.qrCodePath) {
      await fs.unlink(path.join(PUBLIC_ROOT, merchant.qrCodePath)).catch(() => {});
    }

    const filename = path.basename(req.file.path);
    await Merchant.updateOne({ _id: merchant._id }, { $set: { qrCodePath: filename } });

    res.status(201).json({ qrCodeUrl: publicPathFor(filename) });
  },
);
