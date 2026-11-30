import { Router } from "express";
import type { Actor } from "@cfc/types";
import { forbidden, notFound } from "../../error";
import { signToken } from "../../auth/token";
import { normalisePhone, sendOtp, verifyOtp } from "../../auth/otp";
import { Merchant, type MerchantDoc } from "../../models/merchant";
import { actorOf, requireAuth } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rate-limit";

/**
 * Merchant sign-in.
 *
 * Deliberately **not** the customer or pro shape: there is no registration
 * step here, because there is no self-service account to create. A shop
 * exists only once an admin has added it (`routes/admin/merchants.ts`), so
 * signing in means a phone number that is already a merchant record — anyone
 * else is told to contact CFC rather than walked through a form that does not
 * exist on this server.
 */
export const merchantAuthRouter = Router();

function refuse() {
  return notFound(
    "This number is not registered with CFC as a merchant. Contact CFC to be added.",
  );
}

async function loadActiveMerchant(phone: string): Promise<MerchantDoc> {
  const merchant = await Merchant.findOne({ phone }).lean<MerchantDoc>();
  if (!merchant) throw refuse();
  if (merchant.status === "suspended") {
    throw forbidden("This shop's account has been suspended. Contact CFC.");
  }
  return merchant;
}

merchantAuthRouter.post(
  "/otp/send",
  rateLimit({
    windowSeconds: 15 * 60,
    max: 5,
    relaxedWhenDummyOtp: true,
    keyOf: (req) => {
      const phone = (req.body as { phone?: unknown } | undefined)?.phone;
      return `${req.ip ?? "unknown"}|${typeof phone === "string" ? phone : ""}`;
    },
    message: "Too many code requests. Please wait before trying again.",
  }),
  async (req, res) => {
    const phone = normalisePhone((req.body as { phone?: unknown })?.phone);
    // Checked before sending, so a number nobody registered never burns a code
    // and the screen can say exactly why it cannot sign in.
    await loadActiveMerchant(phone);
    res.json(await sendOtp(phone, "merchant"));
  },
);

merchantAuthRouter.post(
  "/otp/verify",
  rateLimit({ windowSeconds: 15 * 60, max: 10, relaxedWhenDummyOtp: true }),
  async (req, res) => {
    const phone = normalisePhone((req.body as { phone?: unknown })?.phone);
    await verifyOtp(phone, "merchant", (req.body as { code?: unknown })?.code);

    const merchant = await loadActiveMerchant(phone);

    const actor: Actor = {
      id: merchant._id,
      name: merchant.shopName,
      role: "merchant",
    };

    res.json({ token: signToken(actor) });
  },
);

merchantAuthRouter.get("/me", requireAuth, async (req, res) => {
  const actor = actorOf(req);
  if (actor.role !== "merchant") throw forbidden();
  res.json({ id: actor.id, name: actor.name });
});
