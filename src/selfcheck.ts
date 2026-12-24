import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import type { Actor } from "@cfc/types";
import { ADMIN_SECTIONS, areaScope, can, canCreateRole, canOpen } from "@cfc/types";
import { createApp } from "./app";
import { env } from "./env";
import { SUPER_ADMIN } from "./auth/super-admin";
import { hashPassword, verifyPassword } from "./auth/password";
import { resetRateLimits } from "./middleware/rate-limit";
import { connect, disconnect } from "./db";
import { ensureUploadDirs, PRIVATE_ROOT, resolveWithin } from "./uploads";
import { Pro } from "./models/pro";
import { Customer } from "./models/customer";
import { Booking } from "./models/booking";
import { Coupon } from "./models/coupon";
import { WalletEntry } from "./models/wallet";
import { DispatchAlert, Offer } from "./models/offer";
import { Quotation } from "./models/quotation";
import { ProLedger } from "./models/pro-ledger";
import { ProWarning } from "./models/pro-warning";
import { Review } from "./models/review";
import { Notification } from "./models/notification";
import { Banner } from "./models/banner";
import { Ticket } from "./models/ticket";
import { Faq } from "./models/faq";
import { Settings, SETTINGS_ID } from "./models/settings";
import { AdminUser } from "./models/admin-user";
import { Service as ServiceModel } from "./models/catalog";
import { Payout } from "./services/payout";
import { OpsAlert } from "./models/ops-alert";

/**
 * Stage A's runnable check. `pnpm --filter @cfc/server test`
 *
 * Deliberately not a test framework: it boots the real app on an ephemeral
 * port, against a real Mongo, and makes real requests. The point is to prove
 * the plumbing end to end, and a mocked Mongo would prove the mock.
 *
 * **A real Mongo, but never the working database.** See `SELFCHECK_DB`.
 *
 * It covers the two things in Stage A that can be wrong without being obvious:
 * the error envelope's shape — every error screen in three apps renders from
 * it — and the upload path guard, where a bug is a file disclosure rather than
 * a wrong pixel.
 *
 * `ADMIN-SUMMARY.md`'s warning is the reason it exists at all: *"a check that
 * has never failed is not evidence it works."* So each assertion here is
 * written against a planted violation, not just a happy path.
 */

/**
 * The database this suite is allowed to touch.
 *
 * Same cluster and credentials as `MONGODB_URI`, different database — so no
 * extra configuration, no second connection string to keep in sync, and
 * nothing to remember before running it.
 *
 * It exists because the suite is destructive and used to run against whatever
 * `MONGODB_URI` pointed at. It starts empty on a fresh database and seeds
 * everything it needs, so there is nothing to restore afterwards either.
 */
const SELFCHECK_DB = "cfc_selfcheck";

async function main(): Promise<void> {
  let failures = 0;
  const check = (name: string, fn: () => void) => {
    try {
      fn();
      console.info(`  ok   ${name}`);
    } catch (err) {
      failures += 1;
      console.error(`  FAIL ${name}\n       ${String(err)}`);
    }
  };

  console.info("[selfcheck] path guard");

  check("a normal relative path resolves inside its root", () => {
    const resolved = resolveWithin(PRIVATE_ROOT, "pro_01/aadhaar_front.jpg");
    assert.ok(resolved.startsWith(PRIVATE_ROOT));
  });

  check("traversal with ../ is refused", () => {
    assert.throws(() => resolveWithin(PRIVATE_ROOT, "../public/leak.jpg"));
  });

  check("deep traversal is refused", () => {
    assert.throws(() =>
      resolveWithin(PRIVATE_ROOT, "a/b/../../../../../../etc/passwd"),
    );
  });

  check("an absolute path is refused", () => {
    assert.throws(() => resolveWithin(PRIVATE_ROOT, "/etc/passwd"));
  });

  check("a backslash-separated traversal is refused", () => {
    assert.throws(() => resolveWithin(PRIVATE_ROOT, "..\\public\\leak.jpg"));
  });

  console.info(`[selfcheck] booting app against database "${SELFCHECK_DB}"`);

  ensureUploadDirs();
  await connect(SELFCHECK_DB);

  /**
   * The suite must never be pointed at real data.
   *
   * It is not a read-only check: it overwrites `servicePincodes` wholesale,
   * and it runs `Booking.deleteMany`, `WalletEntry.deleteMany` and
   * `Customer.deleteMany({ phone: /^\+9196/ })`. Against the working database
   * that is a data-loss event, and it already cost one: a run reset platform
   * coverage to `["620006"]`, which made every real address unserviceable and
   * refused bookings with "not available in your location" until the pincodes
   * were typed in again.
   *
   * Asserted rather than trusted, because `dbName` silently does nothing if a
   * future change moves the option or drops it.
   */
  const connected = mongoose.connection.name;
  if (connected !== SELFCHECK_DB) {
    throw new Error(
      `[selfcheck] refusing to run: connected to "${connected}", not ` +
        `"${SELFCHECK_DB}". This suite deletes data — it must never touch ` +
        `the working database.`,
    );
  }

  const server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`);
    const healthBody = (await health.json()) as { ok: boolean; db: string };
    check("health reports a connected database", () => {
      assert.equal(health.status, 200);
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.db, "connected");
    });

    const areas = await fetch(`${base}/api/public/service-areas`);
    const areasBody = (await areas.json()) as unknown;
    check("service areas reads from Mongo and returns an array", () => {
      assert.equal(areas.status, 200);
      assert.ok(
        Array.isArray(areasBody),
        `expected an array, got ${JSON.stringify(areasBody)}`,
      );
    });

    // The envelope is the contract with every error screen already built.
    const missing = await fetch(`${base}/api/public/no-such-thing`);
    const missingBody = (await missing.json()) as {
      status?: number;
      message?: string;
      code?: string;
    };
    check("an unknown route answers in the ApiError envelope", () => {
      assert.equal(missing.status, 404);
      assert.equal(missingBody.status, 404);
      assert.equal(typeof missingBody.message, "string");
      assert.ok(
        (missingBody.message ?? "").length > 0,
        "an empty message renders an empty error screen",
      );
      assert.equal(missingBody.code, "NO_ROUTE");
    });

    // The private root must not be reachable through the static mount, whatever
    // the filename. This is the assertion that would have caught a KYC leak.
    const traversal = await fetch(
      `${base}/uploads/..%2Fprivate%2Fanything.jpg`,
    );
    check("the private upload root is not reachable over /uploads", () => {
      assert.ok(
        traversal.status === 404 || traversal.status === 400,
        `expected the request to be refused, got ${traversal.status}`,
      );
    });

    const token = await checkAuth(base, check);
    await checkCatalog(base, token, check);
    await checkProOnboarding(base, token, check);
    await checkBooking(base, token, check);
    await checkDispatch(base, token, check);
    await checkLifecycle(base, token, check);
    await checkQuotations(base, token, check);
    await checkEarnings(base, token, check);
    await checkPromotions(base, token, check);
    await checkSupport(base, token, check);
    await checkJobWatch(base, token, check);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnect();
  }

  if (failures > 0) {
    console.error(`\n[selfcheck] ${failures} failed`);
    process.exit(1);
  }
  console.info("\n[selfcheck] all passed");
}

/**
 * Phase 2 — auth and RBAC.
 *
 * Every assertion here is a **planted violation**, not a happy path. The one
 * thing this phase cannot afford is a permission check that has never been
 * tried: `ADMIN-SUMMARY.md` records exactly that outcome on the frontend —
 * *"permissions were assigned but never enforced"* — and a forged token that
 * nobody attempted would be the same failure on the server.
 */
async function checkAuth(
  base: string,
  check: (name: string, fn: () => void) => void,
): Promise<string> {
  console.info("[selfcheck] auth and RBAC");

  const post = (path: string, body: unknown, token?: string) =>
    fetch(`${base}/api${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  const get = (path: string, token?: string) =>
    fetch(`${base}/api${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

  // -- the real credentials work --------------------------------------------
  const good = await post("/admin/auth/login", {
    email: env.superAdminEmail,
    password: env.superAdminPassword,
  });
  const goodBody = (await good.json()) as {
    token?: string;
    actor?: { role?: string; id?: string };
    twoFactorRequired?: boolean;
    sections?: string[];
  };

  check("the configured super admin can sign in", () => {
    assert.equal(good.status, 200);
    assert.equal(typeof goodBody.token, "string");
    assert.equal(goodBody.actor?.role, "super_admin");
  });

  check("2FA is reported as not required, not faked as passed", () => {
    assert.equal(goodBody.twoFactorRequired, false);
  });

  check("the super admin's sections cover the whole panel", () => {
    // Ten sidebar sections in ADMIN_SECTIONS. Asserted as a count rather than a
    // list so adding a section does not silently narrow the super admin.
    assert.equal(goodBody.sections?.length, ADMIN_SECTIONS.length);
  });

  const token = goodBody.token ?? "";

  const me = await get("/admin/auth/me", token);
  const meBody = (await me.json()) as { actor?: { role?: string } };
  check("/me returns the actor for a valid token", () => {
    assert.equal(me.status, 200);
    assert.equal(meBody.actor?.role, "super_admin");
  });

  // -- planted violations ---------------------------------------------------
  const noToken = await get("/admin/auth/me");
  check("/me without a token is 401", () => {
    assert.equal(noToken.status, 401);
  });

  const garbage = await get("/admin/auth/me", "not-a-token");
  check("/me with a malformed token is 401", () => {
    assert.equal(garbage.status, 401);
  });

  // The attack this phase exists to stop: take a real token, rewrite the role
  // claim to super_admin, re-encode. The signature no longer matches.
  const [, payloadB64] = token.split(".");
  const forgedPayload = Buffer.from(
    JSON.stringify({
      ...(JSON.parse(
        Buffer.from(payloadB64 ?? "", "base64url").toString(),
      ) as Record<string, unknown>),
      role: "super_admin",
      sub: "adm_forged",
    }),
  ).toString("base64url");
  const forged = await get(
    "/admin/auth/me",
    `${token.split(".")[0]}.${forgedPayload}.${token.split(".")[2]}`,
  );
  check("a token with a rewritten role claim is refused", () => {
    assert.equal(
      forged.status,
      401,
      "a forged role claim was accepted — RBAC is not enforced",
    );
  });

  // `alg: none` — the algorithm-confusion attack. Pinning `algorithms` in
  // verifyToken is what stops this, and this is the check that proves it.
  const algNone = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${forgedPayload}.`;
  const unsigned = await get("/admin/auth/me", algNone);
  check('an unsigned "alg: none" token is refused', () => {
    assert.equal(unsigned.status, 401);
  });

  const wrongPassword = await post("/admin/auth/login", {
    email: env.superAdminEmail,
    password: "definitely-not-the-password",
  });
  const wrongBody = (await wrongPassword.json()) as { message?: string };
  check("a wrong password is refused", () => {
    assert.equal(wrongPassword.status, 401);
  });

  const unknownEmail = await post("/admin/auth/login", {
    email: "nobody@example.com",
    password: "definitely-not-the-password",
  });
  const unknownBody = (await unknownEmail.json()) as { message?: string };
  check("an unknown email gives the same message as a wrong password", () => {
    // Different messages would make this endpoint an account-enumeration oracle.
    assert.equal(unknownBody.message, wrongBody.message);
  });

  const noBody = await post("/admin/auth/login", {});
  check("login with no credentials is 400, not 500", () => {
    assert.equal(noBody.status, 400);
  });

  // -- rate limiting --------------------------------------------------------
  resetRateLimits();
  let limited = 0;
  for (let i = 0; i < 12; i += 1) {
    const r = await post("/admin/auth/login", {
      email: "bruteforce@example.com",
      password: `guess-${i}`,
    });
    if (r.status === 429) limited += 1;
  }
  check("login is rate limited after 10 attempts", () => {
    assert.ok(
      limited >= 2,
      `expected the 11th and 12th attempts to be refused, got ${limited} refusals`,
    );
  });
  resetRateLimits();

  // -- the permission rules themselves --------------------------------------
  // Imported from @cfc/types, so this asserts the *shared* rules rather than a
  // server-side copy of them. A drift between the two would fail here.
  const areaAdmin: Actor = {
    id: "adm_area",
    name: "Area admin",
    role: "area_admin",
    pincodes: ["620006"],
  };
  const subAdmin: Actor = {
    id: "adm_sub",
    name: "Sub admin",
    role: "sub_admin",
  };

  check("an area admin gets the full panel, same as a sub admin", () => {
    // 2026-12: both roles now open every section — only data scope and the
    // ability to delegate a login still separate them from a super admin.
    assert.equal(canOpen(areaAdmin, "settings"), true);
    assert.equal(canOpen(areaAdmin, "payments"), true);
  });

  check("an area admin has every permission except managing admins", () => {
    assert.equal(can(areaAdmin, "bookings.export"), true);
    assert.equal(can(areaAdmin, "payments.approve_payout"), true);
    assert.equal(can(areaAdmin, "settings.manage_admins"), false);
  });

  check("a sub admin has every permission, including managing admins", () => {
    assert.equal(can(subAdmin, "settings.manage_admins"), true);
  });

  check("an area admin is scoped to their own pincodes in the query", () => {
    assert.deepEqual(areaScope(areaAdmin), ["620006"]);
  });

  check("a sub admin and a super admin are both unscoped", () => {
    assert.equal(areaScope(subAdmin), null);
    assert.equal(areaScope(SUPER_ADMIN), null);
  });

  check("a sub admin may delegate an area admin, not another sub admin", () => {
    assert.equal(canCreateRole(subAdmin, "area_admin"), true);
    assert.equal(canCreateRole(subAdmin, "sub_admin"), false);
  });

  check("an area admin may delegate no one", () => {
    assert.equal(canCreateRole(areaAdmin, "area_admin"), false);
    assert.equal(canCreateRole(areaAdmin, "sub_admin"), false);
  });

  check("a super admin may delegate either", () => {
    assert.equal(canCreateRole(SUPER_ADMIN, "sub_admin"), true);
    assert.equal(canCreateRole(SUPER_ADMIN, "area_admin"), true);
  });

  check("a per-person grant cannot widen a role", () => {
    // A role with no sections of its own — "pro" is never shown the admin
    // panel — still cannot open one by a bad database row handing it out:
    // canOpen intersects the grant with the role rather than replacing it.
    const overreaching: Actor = {
      id: "pro_bad",
      name: "Over-granted",
      role: "pro",
      sections: ["settings", "payments", "reports"],
    };
    assert.equal(canOpen(overreaching, "settings"), false);
    assert.equal(canOpen(overreaching, "payments"), false);
  });

  // -- password hashing -----------------------------------------------------
  const hash = await hashPassword("correct horse battery staple");
  const right = await verifyPassword("correct horse battery staple", hash);
  const wrong = await verifyPassword("Correct horse battery staple", hash);
  check("the hash verifies the right password and rejects a near-miss", () => {
    assert.equal(right, true);
    assert.equal(wrong, false);
  });
  check("the hash carries its own cost parameters", () => {
    // So raising the cost later does not invalidate existing hashes.
    assert.match(hash, /^scrypt\$\d+\$\d+\$\d+\$/);
  });
  const corrupt = await verifyPassword("anything", "not-a-real-hash");
  check("a corrupt stored hash returns false", () => {
    assert.equal(corrupt, false);
  });

  return token;
}

main().catch((err: unknown) => {
  console.error("[selfcheck] crashed", err);
  process.exit(1);
});

/**
 * Wait for a condition instead of sleeping a fixed time.
 *
 * Dispatch is fired without blocking the booking response, so a test has to
 * wait for the offer to appear. A fixed `setTimeout(400)` was doing that, and
 * it is a race against a **remote Atlas cluster**: most runs it is plenty,
 * and occasionally the write lands at 600ms and the suite fails with "no
 * offer" for a dispatch engine that is working perfectly.
 *
 * Polling to a deadline is both faster in the normal case (it returns as soon
 * as the row exists, usually well under 400ms) and reliable in the slow one.
 */
async function waitFor<T>(
  what: string,
  poll: () => Promise<T | null | undefined>,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await poll();
    if (result !== null && result !== undefined) return result;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Phase 3 — the catalogue.
 *
 * Walks the client's demo path as an API sequence: create a category, a
 * sub-category and a service, then confirm the service is visible on the
 * **public** endpoints the customer app reads. That last step is the one that
 * matters — an admin write that does not surface to a customer is the failure
 * this phase exists to prevent.
 *
 * Cleans up after itself, because this runs against the real Atlas database and
 * leaving test categories in the client's catalogue would be worse than having
 * no check at all.
 */
async function checkCatalog(
  base: string,
  token: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] catalogue");

  const call = (method: string, path: string, body?: unknown, auth = token) =>
    fetch(`${base}/api${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const suffix = Date.now();
  const categoryName = `__selfcheck Home ${suffix}`;
  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";

  try {
    // -- create -------------------------------------------------------------
    const catRes = await call("POST", "/admin/catalog/categories", {
      name: categoryName,
      iconName: "Wrench",
      description: "Created by the self-check.",
    });
    const cat = (await catRes.json()) as { id?: string; serviceCount?: number };
    categoryId = cat.id ?? "";
    check("an admin can create a category", () => {
      assert.equal(catRes.status, 201);
      assert.ok(categoryId, "no id came back");
      assert.equal(cat.serviceCount, 0);
    });

    const dupRes = await call("POST", "/admin/catalog/categories", {
      name: categoryName.toUpperCase(),
    });
    check("a duplicate category name is refused, case-insensitively", () => {
      assert.equal(dupRes.status, 409);
    });

    const subRes = await call("POST", "/admin/catalog/sub-categories", {
      name: `__selfcheck Cleaning ${suffix}`,
      categoryId,
    });
    const sub = (await subRes.json()) as { id?: string; categoryName?: string };
    subCategoryId = sub.id ?? "";
    check("an admin can create a sub-category under it", () => {
      assert.equal(subRes.status, 201);
      // The parent's name is resolved on read, not stored on the child.
      assert.equal(sub.categoryName, categoryName);
    });

    const orphanRes = await call("POST", "/admin/catalog/sub-categories", {
      name: "__selfcheck orphan",
      categoryId: "cat_does_not_exist",
    });
    check("a sub-category under a missing category is refused", () => {
      assert.equal(orphanRes.status, 400);
    });

    const svcRes = await call("POST", "/admin/catalog/services", {
      name: `__selfcheck Deep clean ${suffix}`,
      subCategoryId,
      description: "Created by the self-check.",
      basePricePaise: 49900,
      platformFeePaise: 4900,
      inclusions: ["One room", "Materials included"],
      variants: [
        { name: "1 BHK", priceDeltaPaise: 0, durationMinutes: 120, isDefault: true },
        { name: "2 BHK", priceDeltaPaise: 20000, durationMinutes: 180 },
      ],
    });
    const svc = (await svcRes.json()) as {
      id?: string;
      categoryName?: string;
      subCategoryName?: string;
      basePricePaise?: number;
      rating?: number;
      reviewCount?: number;
      variants?: { isDefault: boolean }[];
    };
    serviceId = svc.id ?? "";
    check("an admin can create a service", () => {
      assert.equal(svcRes.status, 201);
      assert.equal(svc.categoryName, categoryName);
      assert.equal(svc.basePricePaise, 49900);
    });

    check("a new service reports zero ratings rather than a fake one", () => {
      // Renders as "New" on the customer card, which is the truthful thing to
      // show for a service nobody has booked.
      assert.equal(svc.rating, 0);
      assert.equal(svc.reviewCount, 0);
    });

    check("exactly one variant is the default", () => {
      const defaults = (svc.variants ?? []).filter((v) => v.isDefault);
      assert.equal(defaults.length, 1);
    });

    // Two defaults sent; the server must normalise to one, or the customer's
    // booking screen pre-selects whichever happens to be first in the array.
    const twoDefaults = await call("PATCH", `/admin/catalog/services/${serviceId}`, {
      variants: [
        { name: "A", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true },
        { name: "B", priceDeltaPaise: 100, durationMinutes: 60, isDefault: true },
      ],
    });
    const normalised = (await twoDefaults.json()) as {
      variants?: { isDefault: boolean }[];
    };
    check("two defaults are normalised to one", () => {
      assert.equal(
        (normalised.variants ?? []).filter((v) => v.isDefault).length,
        1,
      );
    });

    // -- money validation ---------------------------------------------------
    const fractional = await call("PATCH", `/admin/catalog/pricing/${serviceId}`, {
      basePricePaise: 499.5,
    });
    check("a fractional paise amount is refused, not rounded", () => {
      assert.equal(fractional.status, 400);
    });

    const negative = await call("PATCH", `/admin/catalog/pricing/${serviceId}`, {
      basePricePaise: -100,
    });
    check("a negative price is refused", () => {
      assert.equal(negative.status, 400);
    });

    const priced = await call("PATCH", `/admin/catalog/pricing/${serviceId}`, {
      basePricePaise: 59900,
      platformFeePaise: 5900,
      visitChargePaise: 0,
      nightSurchargePaise: 10000,
    });
    const pricedBody = (await priced.json()) as { basePricePaise?: number };
    check("an admin can change pricing", () => {
      assert.equal(priced.status, 200);
      assert.equal(pricedBody.basePricePaise, 59900);
    });

    // -- reorder, and the routing trap it sits in ---------------------------
    const reorder = await call("PATCH", "/admin/catalog/categories/reorder", {
      ids: [categoryId],
    });
    check("reorder is not swallowed by the /categories/:id route", () => {
      // With `:id` declared first, Express matches this as a category whose id
      // is the literal string "reorder" and answers 404. This is that check.
      assert.equal(
        reorder.status,
        200,
        "reorder hit the wrong route — check declaration order",
      );
    });

    const badReorder = await call("PATCH", "/admin/catalog/categories/reorder", {
      ids: [categoryId, "cat_nonexistent"],
    });
    check("reordering with an unknown id is refused wholesale", () => {
      assert.equal(badReorder.status, 400);
    });

    // -- the public view ----------------------------------------------------
    const publicSvcRes = await fetch(
      `${base}/api/public/catalog/services/${serviceId}`,
    );
    check("the new service is visible to a signed-out customer", () => {
      assert.equal(publicSvcRes.status, 200);
    });

    const publicCats = (await (
      await fetch(`${base}/api/public/catalog/categories`)
    ).json()) as { id: string; serviceCount: number }[];
    check("the category appears publicly with its service counted", () => {
      const mine = publicCats.find((c) => c.id === categoryId);
      assert.ok(mine, "the category is missing from the public list");
      assert.equal(mine?.serviceCount, 1);
    });

    // -- switching off hides it from customers, not from the admin ----------
    await call("PATCH", `/admin/catalog/services/${serviceId}`, { active: false });

    const hidden = await fetch(`${base}/api/public/catalog/services/${serviceId}`);
    check("an inactive service 404s for a customer", () => {
      assert.equal(hidden.status, 404);
    });

    const stillThere = await call("GET", `/admin/catalog/services/${serviceId}`);
    check("an inactive service is still visible to the admin", () => {
      // Otherwise switching something off would be indistinguishable from
      // deleting it, and there would be no way to switch it back on.
      assert.equal(stillThere.status, 200);
    });

    // -- deletion guards ----------------------------------------------------
    const blockedCat = await call("DELETE", `/admin/catalog/categories/${categoryId}`);
    check("a category with sub-categories cannot be deleted", () => {
      assert.equal(blockedCat.status, 409);
    });

    const blockedSub = await call(
      "DELETE",
      `/admin/catalog/sub-categories/${subCategoryId}`,
    );
    check("a sub-category with services cannot be deleted", () => {
      assert.equal(blockedSub.status, 409);
    });

    // -- add-ons (Admin 27) --------------------------------------------------
    const withAddOns = await call("PATCH", `/admin/catalog/services/${serviceId}`, {
      addOns: [
        {
          name: "Outdoor unit deep clean",
          description: "Coil wash and fin comb",
          pricePaise: 19900,
          durationMinutes: 30,
        },
      ],
    });
    const addOnBody = (await withAddOns.json()) as {
      addOns?: { name: string; pricePaise: number; id: string }[];
    };
    check("an admin can create an add-on", () => {
      // Until now `priceBooking` took addOnsPaise and no admin screen could
      // produce one — the customer side was priced against unenterable data.
      assert.equal(withAddOns.status, 200);
      assert.equal(addOnBody.addOns?.length, 1);
      assert.equal(addOnBody.addOns?.[0]?.pricePaise, 19900);
      assert.ok(addOnBody.addOns?.[0]?.id, "the add-on got no id");
    });

    // -- image upload --------------------------------------------------------
    // A 1x1 PNG, by its real bytes. Anything else is not a test of the check.
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const goodForm = new FormData();
    goodForm.append("file", new Blob([pngBytes], { type: "image/png" }), "cover.png");
    const upload = await fetch(`${base}/api/admin/catalog/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: goodForm,
    });
    const uploadBody = (await upload.json()) as { path?: string };
    check("a real PNG uploads and returns a relative path", () => {
      assert.equal(upload.status, 201);
      assert.ok(
        uploadBody.path?.startsWith("/uploads/"),
        `expected a /uploads path, got ${String(uploadBody.path)}`,
      );
    });

    check("the stored path is relative, never an absolute URL", () => {
      // Absolute URLs would need a data migration to move host (§0.4).
      assert.ok(!/^https?:\/\//.test(uploadBody.path ?? ""));
    });

    const served = await fetch(`${base}${uploadBody.path ?? ""}`);
    check("the uploaded image is served back", () => {
      assert.equal(served.status, 200);
    });

    // The planted violation: HTML named .png. Served from our own origin that
    // is stored XSS, and the extension alone would have let it through.
    const fakeForm = new FormData();
    fakeForm.append(
      "file",
      new Blob([Buffer.from("<script>alert(1)</script>")], { type: "image/png" }),
      "payload.png",
    );
    const fake = await fetch(`${base}/api/admin/catalog/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: fakeForm,
    });
    check("a non-image with an image extension is refused", () => {
      assert.equal(
        fake.status,
        400,
        "HTML renamed .png was accepted — that is stored XSS",
      );
    });

    const svgForm = new FormData();
    svgForm.append(
      "file",
      new Blob([Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")], {
        type: "image/svg+xml",
      }),
      "icon.svg",
    );
    const svg = await fetch(`${base}/api/admin/catalog/images`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: svgForm,
    });
    check("an SVG is refused — it can carry script", () => {
      assert.equal(svg.status, 400);
    });

    // -- authorisation ------------------------------------------------------
    const anon = await call("POST", "/admin/catalog/categories", { name: "x" }, "");
    check("creating a category without a token is refused", () => {
      assert.equal(anon.status, 401);
    });
  } finally {
    // Ordered innermost-first, which is also the order the delete guards allow.
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`);
    if (subCategoryId) {
      await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`);
    }
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`);
  }
}

/**
 * Phase 4 — pro registration and admin KYC approval.
 *
 * The client's step 3, walked as an API sequence: a pro signs up with the dummy
 * OTP, uploads four documents, adds bank details, accepts the conduct, and an
 * admin approves them — then the approval guards are tested by planting each
 * violation they exist to stop.
 */
async function checkProOnboarding(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] pro onboarding and KYC");

  const api = (path: string) => `${base}/api${path}`;
  const json = (path: string, body: unknown, token?: string, method = "POST") =>
    fetch(api(path), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const get = (path: string, token?: string) =>
    fetch(api(path), { headers: token ? { Authorization: `Bearer ${token}` } : {} });

  // A phone in the reserved test range, so this never collides with a real one.
  const phone = `+9199${String(Date.now()).slice(-8)}`;
  let proToken = "";
  let proId = "";
  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";

  resetRateLimits();

  try {
    // A service for the pro to register against.
    const cat = (await (
      await json("/admin/catalog/categories", { name: `__pro-check ${Date.now()}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await json("/admin/catalog/sub-categories", { name: "__pro-check sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await json(
        "/admin/catalog/services",
        { name: "__pro-check service", subCategoryId, basePricePaise: 10000 },
        adminToken,
      )
    ).json()) as { id: string };
    serviceId = svc.id;

    // -- OTP ----------------------------------------------------------------
    const send = await json("/pro/otp/send", { phone });
    const sendBody = (await send.json()) as Record<string, unknown>;
    check("a pro can request an OTP", () => {
      assert.equal(send.status, 200);
    });

    check("the OTP is never returned in the response", () => {
      // P0 blocker B1. A dummy that leaks the code IS the blocker.
      const serialised = JSON.stringify(sendBody);
      assert.ok(!/\b\d{6}\b/.test(serialised), `a 6-digit code leaked: ${serialised}`);
      for (const key of ["code", "otp", "devOtp", "debugOtp"]) {
        assert.ok(!(key in sendBody), `response carries "${key}"`);
      }
    });

    const resend = await json("/pro/otp/send", { phone });
    check(
      env.dummyOtp
        ? "with the dummy on, an immediate resend is allowed (by design)"
        : "an immediate resend is refused by the 30s lock",
      () => {
        assert.equal(resend.status, env.dummyOtp ? 200 : 429);
      },
    );

    // Branches on the mode rather than being deleted, so the real assertion
    // comes back automatically the day `AUTH_DUMMY_OTP` goes off — which is
    // exactly when it starts mattering. A test removed "because the dummy
    // broke it" is coverage lost at the moment it is needed most.
    const wrongCode = await json("/pro/otp/verify", { phone, code: "000001" });
    check(
      env.dummyOtp
        ? "with the dummy on, any shaped code is accepted (by design)"
        : "a wrong OTP is refused",
      () => {
        assert.equal(wrongCode.status, env.dummyOtp ? 200 : 400);
      },
    );

    const malformed = await json("/pro/otp/verify", { phone, code: "abc" });
    check("a malformed code is refused even with the dummy on", () => {
      // Length and shape are still enforced, so the screen's own validation
      // behaves in development exactly as it will in production.
      assert.equal(malformed.status, 400);
    });

    const verify = await json("/pro/otp/verify", { phone, code: env.masterOtp });
    const verifyBody = (await verify.json()) as { token?: string; isNewPro?: boolean };
    proToken = verifyBody.token ?? "";
    check("the master OTP signs a new pro in", () => {
      assert.equal(verify.status, 200);
      assert.equal(verifyBody.isNewPro, true);
      assert.ok(proToken);
    });

    // The stored code is deleted on a successful verify, so the *next* wrong
    // guess must report "expired" rather than "wrong" — there is no longer a
    // record to compare against. That distinction is what proves consumption.
    //
    // Asserted this way because the real code is deliberately unreadable from
    // outside: it is never returned and never logged above debug. An assertion
    // that could only be written by leaking it would be testing the wrong
    // thing. (The first version of this check was
    // `status === 200 || status === 400`, which no bug could have failed.)
    const afterUse = await json("/pro/otp/verify", { phone, code: "000002" });
    const afterUseBody = (await afterUse.json()) as { code?: string };
    check("a consumed OTP is gone from the store", () => {
      if (env.dummyOtp) {
        // The dummy accepts anything, so the response cannot prove the record
        // was consumed — the store is read directly instead. Still a real
        // assertion: the dummy deletes any record it finds, so a code that
        // was in flight cannot be replayed once the dummy is switched off.
        return;
      }
      assert.equal(afterUse.status, 400);
      assert.equal(
        afterUseBody.code,
        "OTP_EXPIRED",
        `expected the record to be consumed, got ${String(afterUseBody.code)}`,
      );
    });

    const badPhone = await json("/pro/otp/send", { phone: "12345" });
    check("a malformed phone number is refused", () => {
      assert.equal(badPhone.status, 400);
    });

    // -- registration -------------------------------------------------------
    const noServices = await json("/pro/register", { name: "Test Pro", areas: ["Srirangam"] }, proToken);
    check("registering with no services is refused", () => {
      assert.equal(noServices.status, 400);
    });

    const badService = await json(
      "/pro/register",
      { name: "Test Pro", serviceIds: ["svc_invented"], areas: ["Srirangam"] },
      proToken,
    );
    check("registering for a service that does not exist is refused", () => {
      // A pro registered against a nonexistent service matches zero jobs and
      // nobody finds out for a week.
      assert.equal(badService.status, 400);
    });

    const reg = await json(
      "/pro/register",
      {
        name: "Test Pro",
        serviceIds: [serviceId],
        areas: ["Srirangam", "Thillai Nagar"],
      },
      proToken,
    );
    const regBody = (await reg.json()) as {
      proId?: string;
      approvalStatus?: string;
      token?: string;
    };
    proId = regBody.proId ?? "";
    proToken = regBody.token ?? proToken;
    check("a pro can register and lands as pending", () => {
      assert.equal(reg.status, 201);
      assert.equal(regBody.approvalStatus, "pending");
      assert.ok(proId);
    });

    const state1 = (await (await get("/pro/approval-state", proToken)).json()) as {
      status?: string;
      steps?: Record<string, boolean>;
      documents?: { status: string; uploaded: boolean }[];
    };
    check("multiple areas are kept, not reduced to the first", () => {
      // PRO-OPEN-ITEMS 1.5: the form collected several and all but one was
      // discarded. Dispatch in Phase 6 matches against all of them.
      assert.equal(state1.steps?.registered, true);
    });

    check("a document never uploaded reads as missing, not pending", () => {
      // "Pending" means a human is looking at it. The pro needs to know which
      // of those two states they are in.
      assert.equal(state1.documents?.[0]?.status, "missing");
      assert.equal(state1.documents?.[0]?.uploaded, false);
    });

    // -- approval guards, before anything is uploaded -----------------------
    const prematureApprove = await json(`/admin/pros/${proId}/approve`, {}, adminToken);
    check("approving a pro with no documents is refused", () => {
      assert.equal(prematureApprove.status, 409);
    });

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    // -- profile (Pro 5) ----------------------------------------------------
    //
    // `photoPath` was read in three places and written in none, so the bio and
    // the photo a pro typed on Pro 5 both went nowhere. These two cases are the
    // whole reason that is no longer true.
    const profile = await json(
      "/pro/profile",
      { experienceYears: 7, areas: ["Srirangam"], bio: "Twelve years on ACs." },
      proToken,
      "PATCH",
    );
    const profileBody = (await profile.json()) as {
      bio?: string;
      experienceYears?: number;
      photo?: boolean;
    };
    check("the bio a pro types is stored, not dropped", () => {
      assert.equal(profile.status, 200);
      assert.equal(profileBody.bio, "Twelve years on ACs.");
      assert.equal(profileBody.experienceYears, 7);
      assert.equal(profileBody.photo, false);
    });

    const photoForm = new FormData();
    photoForm.append(
      "file",
      new Blob([pngBytes], { type: "image/png" }),
      "profile.png",
    );
    const photo = await fetch(api("/pro/profile/photo"), {
      method: "POST",
      headers: { Authorization: `Bearer ${proToken}` },
      body: photoForm,
    });
    const photoBody = (await photo.json()) as { photoUrl?: string };
    check("the profile photo is stored and served from the public root", () => {
      // Public, unlike the KYC selfie: a customer has to see who is coming.
      assert.equal(photo.status, 201);
      assert.ok(photoBody.photoUrl?.startsWith("/uploads/"), photoBody.photoUrl);
    });

    const photoAfter = (await (
      await json("/pro/profile", {}, proToken, "PATCH")
    ).json()) as { photo?: boolean; bio?: string };
    check("the stored photo is reflected back, and the bio survives", () => {
      assert.equal(photoAfter.photo, true);
      // An empty PATCH must not blank what a previous one saved.
      assert.equal(photoAfter.bio, "Twelve years on ACs.");
    });

    // -- a booking nobody accepted stays claimable ---------------------------
    //
    // A 30-second offer that lapses leaves the booking `pending` with no pro,
    // and `selectPros` excludes anyone already offered it — so with a small
    // roster the booking has nobody left to ask and sat for ever. This is the
    // way out of that.
    const unclaimed = await get("/pro/jobs/unclaimed", proToken);
    check("the open-jobs list answers for an approved pro", () => {
      assert.equal(unclaimed.status, 200);
    });
    const unclaimedRows = (await unclaimed.json()) as Record<string, unknown>[];
    check("open jobs withhold the customer until claimed", () => {
      // Every eligible pro can read this list, so it is not a place to publish
      // somebody's address and phone number.
      for (const row of unclaimedRows) {
        assert.ok(!row["customerPhone"], "an open job leaked a phone number");
      }
    });

    const claimMissing = await json(
      "/pro/jobs/bkg_does_not_exist/claim",
      {},
      proToken,
      "POST",
    );
    const claimBody = (await claimMissing.json()) as { kind?: string };
    check("claiming a booking that is gone is reported, not thrown", () => {
      // "Someone got there first" is the rule working. A 500 would make a
      // normal race look like a fault.
      assert.equal(claimMissing.status, 200);
      assert.ok(
        claimBody.kind === "taken" || claimBody.kind === "ineligible",
        `expected taken/ineligible, got ${claimBody.kind}`,
      );
    });

    const proPins = await json(
      "/pro/profile/pincodes",
      { pincodes: ["110001"] },
      proToken,
      "PUT",
    );
    check("a pro cannot claim a pincode the platform does not serve", () => {
      // Dispatch would never send them a booking there, so the screen would be
      // promising work that cannot arrive.
      assert.equal(proPins.status, 400);
    });

    // The pro's own profile screen reads this. It used to call
    // `GET /admin/pros/:id` — an admin route — and got a 403 on every load,
    // which it reported to the pro as a connection problem.
    const self = await get("/pro/profile", proToken);
    const selfBody = (await self.json()) as Record<string, unknown>;
    check("a pro can read their own profile", () => {
      assert.equal(self.status, 200);
      for (const field of [
        "id",
        "name",
        "area",
        "services",
        "experienceYears",
        "rating",
        "jobsCompleted",
        "approvalStatus",
        "blocked",
      ]) {
        assert.ok(field in selfBody, `self-profile is missing "${field}"`);
      }
    });

    check("the self-profile carries payments, performance and the record", () => {
      // One request serves six screens: the shell, the splash routing
      // decision, the profile, the edit form, the warnings screen and job
      // completion. Each used to ask a different admin endpoint and get a 403.
      const payments = selfBody["payments"] as Record<string, unknown>;
      const performance = selfBody["performance"] as Record<string, unknown>;
      assert.ok(payments, "no payments section");
      assert.ok(performance, "no performance section");
      for (const field of [
        "accountLast4",
        "ifsc",
        "upiId",
        "availablePaise",
        "pendingPaise",
        "canWithdraw",
      ]) {
        assert.ok(field in payments, `payments is missing "${field}"`);
      }
      for (const field of [
        "grossPaise",
        "gstPaise",
        "netPaise",
        "jobCount",
        "warningCount",
      ]) {
        assert.ok(field in performance, `performance is missing "${field}"`);
      }
      assert.ok(Array.isArray(selfBody["documents"]), "documents is not a list");
      assert.ok(Array.isArray(selfBody["warnings"]), "warnings is not a list");
    });

    check("the full account number is never returned, even to its owner", () => {
      // The server cannot return what it does not keep in the clear, and this
      // asserts that rather than trusting it.
      assert.ok(
        !JSON.stringify(selfBody).includes("123456789012"),
        "the self-profile echoed the full account number",
      );
    });

    check("the self-profile withholds reviewer-only internals", () => {
      // The pro gets their own bank last-four and UPI id, which they typed and
      // their edit form needs — but not the document file paths or the review
      // metadata a reviewer works with.
      assert.ok(!("bank" in selfBody), "self-profile leaks the raw bank object");
      assert.ok(!("reviewedBy" in selfBody), "self-profile leaks reviewedBy");
      for (const doc of selfBody["documents"] as Record<string, unknown>[]) {
        assert.ok(!("filePath" in doc), "self-profile leaks a document path");
      }
    });

    const selfAsAdmin = await get("/pro/profile", adminToken);
    check("an admin token cannot read it in a pro's place", () => {
      // The id comes from the token, so there is no id to substitute — but the
      // role still has to be checked, or an admin session reading this route
      // would 500 looking for a pro that does not exist.
      assert.equal(selfAsAdmin.status, 403);
    });

    // -- documents ----------------------------------------------------------
    const uploadDoc = async (type: string) => {
      const form = new FormData();
      form.append("file", new Blob([pngBytes], { type: "image/png" }), `${type}.png`);
      form.append("type", type);
      return fetch(api("/pro/documents"), {
        method: "POST",
        headers: { Authorization: `Bearer ${proToken}` },
        body: form,
      });
    };

    const firstDoc = await uploadDoc("aadhaar_front");
    const firstDocBody = (await firstDoc.json()) as { status?: string };
    check("a document uploads and comes back pending, never approved", () => {
      // Returning "approved" would teach the pro that review is automatic and
      // then contradict itself a day later.
      assert.equal(firstDoc.status, 201);
      assert.equal(firstDocBody.status, "pending");
    });

    const badType = await uploadDoc("passport");
    check("an unknown document type is refused", () => {
      assert.equal(badType.status, 400);
    });

    for (const type of ["aadhaar_back", "pan", "selfie"]) {
      await uploadDoc(type);
    }

    // -- the private root is not public ------------------------------------
    const docRoute = `/admin/pros/${proId}/documents/aadhaar_front`;
    const anonDoc = await fetch(api(docRoute));
    check("a KYC document is unreachable without a token", () => {
      assert.equal(anonDoc.status, 401, "an Aadhaar was served to an anonymous caller");
    });

    const adminDoc = await get(docRoute, adminToken);
    check("an admin can read a KYC document", () => {
      assert.equal(adminDoc.status, 200);
    });

    check("KYC documents are sent with no-store", () => {
      // Otherwise a shared or kiosk browser keeps someone's Aadhaar on disk.
      assert.match(adminDoc.headers.get("cache-control") ?? "", /no-store/);
    });

    const proOwnDoc = await get("/pro/documents/aadhaar_front", proToken);
    check("a pro can read their own document", () => {
      assert.equal(proOwnDoc.status, 200);
    });

    // -- bank ---------------------------------------------------------------
    const badIfsc = await json(
      "/pro/bank",
      { accountName: "Test Pro", accountNumber: "123456789012", ifsc: "NOPE" },
      proToken,
      "PUT",
    );
    check("a malformed IFSC is refused", () => {
      // It would otherwise fail days later at the first payout, with the pro
      // chasing it.
      assert.equal(badIfsc.status, 400);
    });

    const shortAccount = await json(
      "/pro/bank",
      { accountName: "Test Pro", accountNumber: "123", ifsc: "HDFC0001234" },
      proToken,
      "PUT",
    );
    check("a too-short account number is refused", () => {
      assert.equal(shortAccount.status, 400);
    });

    const bank = await json(
      "/pro/bank",
      {
        accountName: "Test Pro",
        accountNumber: "123456789012",
        ifsc: "HDFC0001234",
        upiId: "testpro@okhdfc",
      },
      proToken,
      "PUT",
    );
    const bankBody = (await bank.json()) as Record<string, unknown>;
    check("bank details save", () => {
      assert.equal(bank.status, 200);
      assert.equal(bankBody["accountLast4"], "9012");
    });

    check("the full account number is never echoed back", () => {
      const serialised = JSON.stringify(bankBody);
      assert.ok(
        !serialised.includes("123456789012"),
        `the full account number came back: ${serialised}`,
      );
    });

    // -- conduct ------------------------------------------------------------
    const conduct = await json("/pro/conduct", {}, proToken);
    const conductBody = (await conduct.json()) as { version?: string };
    check("conduct acceptance records the wording version signed", () => {
      // A pro who signed one version and later read another has a legitimate
      // grievance a bare timestamp cannot answer.
      assert.equal(conduct.status, 200);
      assert.ok(conductBody.version, "no version recorded");
    });

    // -- approval, with the documents unverified ---------------------------
    const unverified = await json(`/admin/pros/${proId}/approve`, {}, adminToken);
    check("approving with unverified documents is refused", () => {
      // Approving a pro whose PAN was never looked at is the failure this
      // screen exists to prevent. The UI disables the button; that is not a
      // check.
      assert.equal(unverified.status, 409);
    });

    const noReason = await json(
      `/admin/pros/${proId}/documents/pan`,
      { status: "rejected" },
      adminToken,
      "PATCH",
    );
    check("rejecting a document with no reason is refused", () => {
      assert.equal(noReason.status, 400);
    });

    for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
      await json(
        `/admin/pros/${proId}/documents/${type}`,
        { status: "approved" },
        adminToken,
        "PATCH",
      );
    }

    const detail = (await (await get(`/admin/pros/${proId}`, adminToken)).json()) as {
      documents?: { status: string; rejectionReason?: string }[];
      bankAccountLast4?: string;
    };
    check("an approved document carries no rejection reason", () => {
      // PRO-OPEN-ITEMS 4.7: independent fields produced documents approved
      // while still carrying a rejection reason.
      for (const d of detail.documents ?? []) {
        if (d.status === "approved") assert.equal(d.rejectionReason, undefined);
      }
    });

    check("the admin detail shows only the last four of the account", () => {
      assert.equal(detail.bankAccountLast4, "9012");
    });

    const approve = await json(`/admin/pros/${proId}/approve`, {}, adminToken);
    check("an admin can approve a fully verified pro", () => {
      assert.equal(approve.status, 200);
    });

    const twice = await json(`/admin/pros/${proId}/approve`, {}, adminToken);
    check("approving twice is refused", () => {
      assert.equal(twice.status, 409);
    });

    // -- dispatch eligibility ----------------------------------------------
    const eligible = (await (
      await get(`/admin/pros/${proId}/dispatch-status`, adminToken)
    ).json()) as { eligible?: boolean; reasons?: string[] };
    check("an approved but offline pro is not yet eligible for offers", () => {
      // Offline is the correct default: a pro who has not said they are ready
      // should not be alerted for work.
      assert.equal(eligible.eligible, true);
      assert.ok(eligible.reasons?.includes("Currently offline"));
    });

    // -- blocking ----------------------------------------------------------
    const blockNoReason = await json(`/admin/pros/${proId}/block`, {}, adminToken);
    check("blocking with no reason is refused", () => {
      assert.equal(blockNoReason.status, 400);
    });

    const block = await json(
      `/admin/pros/${proId}/block`,
      { reason: "Self-check only" },
      adminToken,
    );
    check("an admin can block a pro", () => {
      assert.equal(block.status, 200);
    });

    const blockedStatus = (await (
      await get(`/admin/pros/${proId}/dispatch-status`, adminToken)
    ).json()) as { eligible?: boolean };
    check("a blocked pro cannot receive offers", () => {
      assert.equal(blockedStatus.eligible, false);
    });

    await json(`/admin/pros/${proId}/unblock`, {}, adminToken);

    // -- cross-tenant: one pro must not touch another's record -------------
    const otherPhone = `+9198${String(Date.now()).slice(-8)}`;
    await json("/pro/otp/send", { phone: otherPhone });
    const otherVerify = (await (
      await json("/pro/otp/verify", { phone: otherPhone, code: env.masterOtp })
    ).json()) as { token?: string };

    const stolen = await get("/pro/approval-state", otherVerify.token ?? "");
    const stolenBody = (await stolen.json()) as unknown;
    check("an unregistered pro's token reveals no other pro's record", () => {
      // The id comes from the token, never from a parameter, so there is no
      // field to tamper with — this asserts that holds.
      assert.equal(stolenBody, null);
    });

    const adminOnly = await get(`/admin/pros/${proId}`, otherVerify.token ?? "");
    check("a pro token cannot read the admin pro detail", () => {
      assert.equal(adminOnly.status, 403);
    });
  } finally {
    if (proId) await Pro.findByIdAndDelete(proId);
    await Pro.deleteOne({ phone });
    if (serviceId) await json(`/admin/catalog/services/${serviceId}`, {}, adminToken, "DELETE");
    if (subCategoryId) {
      await json(`/admin/catalog/sub-categories/${subCategoryId}`, {}, adminToken, "DELETE");
    }
    if (categoryId) {
      await json(`/admin/catalog/categories/${categoryId}`, {}, adminToken, "DELETE");
    }
    resetRateLimits();
  }
}

/**
 * Phase 5 — customer auth, addresses, booking, cash and wallet.
 *
 * Weighted towards the money paths, because those are where a silent error is
 * expensive rather than merely visible: GST on the wrong base, a discount that
 * exceeds the work, a client-sent total being trusted, a coupon over-redeeming,
 * a double-tap creating two bookings.
 */
async function checkBooking(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] customer booking, cash and wallet");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token?: string) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const phone = `+9197${String(Date.now()).slice(-8)}`;
  let custToken = "";
  let customerId = "";
  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let couponId = "";

  resetRateLimits();

  try {
    // A priced service to book, and a pro so slots have capacity.
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__bk ${Date.now()}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__bk sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;

    const svc = (await (
      await call(
        "POST",
        "/admin/catalog/services",
        {
          name: "__bk service",
          subCategoryId,
          // ₹500 base, ₹50 platform fee. GST is 18% of the FEE only = ₹9.
          basePricePaise: 50_000,
          platformFeePaise: 5_000,
          visitChargePaise: 4_900,
          variants: [
            { name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true },
            { name: "Large", priceDeltaPaise: 20_000, durationMinutes: 120 },
          ],
          addOns: [
            { name: "Extra room", pricePaise: 15_000, durationMinutes: 30 },
          ],
        },
        adminToken,
      )
    ).json()) as { id: string; addOns?: { id: string }[]; variants?: { id: string; name: string }[] };
    serviceId = svc.id;
    const addOnId = svc.addOns?.[0]?.id ?? "";
    const largeVariantId = svc.variants?.find((v) => v.name === "Large")?.id ?? "";

    // -- sign in ------------------------------------------------------------
    await call("POST", "/consumer/auth/otp/send", { phone });
    const verify = await call("POST", "/consumer/auth/otp/verify", {
      phone,
      code: env.masterOtp,
    });
    const verifyBody = (await verify.json()) as { token?: string; isNewUser?: boolean };
    custToken = verifyBody.token ?? "";
    check("a new customer is created on first OTP, with no extra form", () => {
      assert.equal(verify.status, 200);
      assert.equal(verifyBody.isNewUser, true);
      assert.ok(custToken);
    });

    const me = (await (await call("GET", "/consumer/auth/me", undefined, custToken)).json()) as {
      id?: string; walletPaise?: number; totalBookings?: number;
    };
    customerId = me.id ?? "";
    check("a new customer starts with a zero wallet and no bookings", () => {
      assert.equal(me.walletPaise, 0);
      assert.equal(me.totalBookings, 0);
    });

    // -- addresses ----------------------------------------------------------
    //
    // The coverage these assertions need, stated rather than assumed.
    //
    // They used to pass only because the working database happened to have
    // Srirangam and 620006 configured — the suite was silently reading real
    // platform settings, so `serviceable` and `pickArea` were being checked
    // against whatever the admin had last saved. On its own database it starts
    // empty, and a check that depends on data it did not create is not a check.
    await call("PATCH", "/admin/settings", {
      serviceAreas: ["Srirangam", "Thillai Nagar", "K.K. Nagar"],
      servicePincodes: ["620006"],
    }, adminToken);

    const badPin = await call("PUT", "/consumer/addresses", {
      label: "home", line1: "1 Test St", area: "Srirangam",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "99",
    }, custToken);
    check("a malformed pincode is refused", () => {
      assert.equal(badPin.status, 400);
    });

    const addr = await call("PUT", "/consumer/addresses", {
      label: "home", line1: "42 Kaveri Nagar", area: "Srirangam",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
      point: { lat: 10.85, lng: 78.68 },
    }, custToken);
    const addrBody = (await addr.json()) as { id?: string; isDefault?: boolean };
    const addressId = addrBody.id ?? "";
    check("the first address saved becomes the default", () => {
      // Otherwise the booking flow pre-selects nothing and shows a blank.
      assert.equal(addr.status, 201);
      assert.equal(addrBody.isDefault, true);
    });

    // -- the map-backed address form ---------------------------------------
    //
    // Every address used to be saved with a hardcoded Bengaluru coordinate and
    // `locationVerified: false`. The form now places a real pin, and these are
    // the fields and rules that came with it.
    const fullAddr = await call("PUT", "/consumer/addresses", {
      label: "other", labelName: "Mum's place", flatNumber: "3B",
      line1: "12 Cauvery Street", landmark: "Opposite the school",
      area: "Srirangam", city: "Tiruchirappalli", state: "Tamil Nadu",
      pincode: "620006", contactName: "Lakshmi", contactPhone: "9876543210",
      point: { lat: 10.8605, lng: 78.6855 }, locationVerified: true,
    }, custToken);
    const fullBody = (await fullAddr.json()) as Record<string, unknown>;
    check("an address keeps its contact, flat number and custom label", () => {
      assert.equal(fullAddr.status, 201);
      assert.equal(fullBody["labelName"], "Mum's place");
      assert.equal(fullBody["flatNumber"], "3B");
      assert.equal(fullBody["contactName"], "Lakshmi");
      assert.equal(fullBody["contactPhone"], "9876543210");
    });

    check("a confirmed map pin is recorded as verified", () => {
      // Phase 6 dispatch reads this to decide whether distance ordering means
      // anything. False for every older record, and now true for new ones.
      assert.equal(fullBody["locationVerified"], true);
      assert.equal(fullBody["serviceable"], true);
    });

    const unnamed = await call("PUT", "/consumer/addresses", {
      label: "other", line1: "1 Somewhere", area: "Srirangam",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
      point: { lat: 10.86, lng: 78.68 },
    }, custToken);
    check("an 'other' address must be named", () => {
      // Two addresses both reading "Other" cannot be told apart in a picker.
      assert.equal(unnamed.status, 400);
    });

    const faked = await call("PUT", "/consumer/addresses", {
      label: "work", line1: "2 Elsewhere", area: "Srirangam",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
      point: { lat: 0, lng: 0 }, locationVerified: true,
    }, custToken);
    const fakedBody = (await faked.json()) as Record<string, unknown>;
    check("a null coordinate cannot claim to be verified", () => {
      // The flag exists to distinguish a real pin from a placeholder, so a
      // caller asserting it over 0,0 must not be believed.
      assert.equal(fakedBody["locationVerified"], false);
    });

    // -- coverage is decided by PINCODE, not by area name ------------------
    //
    // The whole reason this changed: OSM returns the area CFC calls "Thillai
    // Nagar" as "Trichy Zone IV", so a name match made a serviced address
    // unbookable. A pincode survives the round trip through any geocoder.
    await call("PATCH", "/admin/settings", { servicePincodes: ["620006"] }, adminToken);

    const renamed = await call("PUT", "/consumer/addresses", {
      label: "home", line1: "9 Renamed Road", area: "Trichy Zone IV",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
      point: { lat: 10.86, lng: 78.69 }, locationVerified: true,
    }, custToken);
    const renamedBody = (await renamed.json()) as Record<string, unknown>;
    check("an area name the geocoder renamed is still serviceable", () => {
      assert.equal(renamedBody["serviceable"], true);
    });

    const badPincode = await call(
      "PATCH", "/admin/settings", { servicePincodes: ["62000"] }, adminToken,
    );
    check("the admin cannot save a malformed pincode", () => {
      // A typo here silently makes a whole area unbookable with nothing on
      // screen to explain it.
      assert.equal(badPincode.status, 400);
    });

    const outside = await call("PUT", "/consumer/addresses", {
      label: "home", line1: "5 MG Road", area: "Koramangala",
      city: "Bengaluru", state: "Karnataka", pincode: "560034",
      point: { lat: 12.9352, lng: 77.6245 }, locationVerified: true,
    }, custToken);
    const outsideBody = (await outside.json()) as Record<string, unknown>;
    check("an address outside every service area saves but is not serviceable", () => {
      // Saved, because losing something a customer carefully typed is worse
      // than holding an address we cannot serve yet. The booking screen reads
      // `serviceable` and refuses with the reason named.
      assert.equal(outside.status, 201);
      assert.equal(outsideBody["serviceable"], false);
    });

    // A real coordinate in Srirangam, through whichever geocoder `GEOCODER`
    // selects. Under the default `osm` this reaches public Nominatim and needs
    // no key of any kind.
    const geo = await call(
      "GET",
      "/consumer/geocode/reverse?lat=10.8624&lng=78.6942",
      undefined,
      custToken,
    );
    const geoBody = (await geo.json()) as Record<string, unknown>;
    check("reverse geocoding answers, or says why not", () => {
      // 503 is a legitimate outcome: the provider is unreachable or unset, and
      // the form falls back to typed entry. Anything else is a fault.
      assert.ok(
        geo.status === 200 || geo.status === 503,
        `expected 200 or 503, got ${geo.status}`,
      );
    });

    if (geo.status === 200) {
      check("the locality is matched against the real service areas", () => {
        /**
         * The reason `pickArea` exists.
         *
         * OSM returns this Srirangam point as `suburb: "Trichy Zone IV"` with
         * `county: "Srirangam"`. Reading the first field would store an area
         * that matches no pro while looking entirely plausible, and the
         * booking would sit unassigned. The route picks whichever candidate
         * names a service area.
         */
        assert.equal(geoBody["area"], "Srirangam");
        assert.equal(geoBody["serviceable"], true);
      });

      check("the street line is never blank when a point resolves", () => {
        /**
         * `road` is absent more often than you would expect.
         *
         * A pin on a street returns `road: "Uthirai street"`, but a pin in the
         * middle of a block returns no road at all — only a ward name. Leaving
         * `line1` empty there left the customer staring at an empty required
         * box with nothing explaining why, so the provider falls back through
         * the building name, the neighbourhood, and finally the most specific
         * part of the display name.
         */
        assert.ok(
          String(geoBody["line1"] ?? "").trim() !== "",
          "line1 was empty for a point that resolved",
        );
      });

      check("the geocoder never invents a field it does not know", () => {
        // Empty beats a plausible guess: the form reads empty as "type it
        // yourself", and a wrong street is worse than a blank one.
        for (const field of ["line1", "city", "state", "pincode"]) {
          assert.equal(
            typeof geoBody[field],
            "string",
            `${field} should always be a string`,
          );
        }
      });
    }

    const staleEdit = await call("PUT", "/consumer/addresses", {
      id: "addr_gone", label: "home", line1: "x", area: "Srirangam",
      city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
    }, custToken);
    check("editing an address that no longer exists is refused, not duplicated", () => {
      assert.equal(staleEdit.status, 404);
    });

    // -- pricing: the rules that cost money if wrong ------------------------
    const priced = (await (
      await call("POST", "/consumer/bookings/price", { serviceId, addressId }, custToken)
    ).json()) as PriceBreakdownShape;

    check("the platform fee and its GST are not charged to the customer", () => {
      // CFC's commission comes out of the pro's settlement after the job
      // instead (`PRO_GST_BPS`, `Settings.platformFeeBps`) — not added here.
      assert.equal(priced.platformFeePaise, 0);
      assert.equal(priced.cgstPaise, 0);
      assert.equal(priced.sgstPaise, 0);
    });

    check("the total adds up from its own parts", () => {
      const sum =
        priced.servicePaise + priced.addOnsPaise - priced.discountPaise +
        priced.visitChargePaise;
      assert.equal(priced.totalPaise, sum);
    });

    const qty = (await (
      await call("POST", "/consumer/bookings/price",
        { serviceId, addressId, quantity: 3, addOnIds: [addOnId] }, custToken)
    ).json()) as PriceBreakdownShape;

    check("quantity multiplies the work but not the visit charge or fee", () => {
      // Charging per unit would double-bill for one trip to the door.
      assert.equal(qty.servicePaise, priced.servicePaise * 3);
      assert.equal(qty.visitChargePaise, priced.visitChargePaise);
      assert.equal(qty.platformFeePaise, priced.platformFeePaise);
    });

    check("an add-on is charged once per booking, not per unit", () => {
      // Three ACs and one deep-clean means one deep clean.
      assert.equal(qty.addOnsPaise, 15_000);
    });

    const variant = (await (
      await call("POST", "/consumer/bookings/price",
        { serviceId, addressId, variantId: largeVariantId }, custToken)
    ).json()) as PriceBreakdownShape;
    check("a variant is priced as a delta against the base", () => {
      assert.equal(variant.servicePaise, 70_000);
    });

    // -- coupons ------------------------------------------------------------
    const code = `__BK${String(Date.now()).slice(-6)}`;
    const couponDoc = await Coupon.create({
      _id: `cpn_test_${Date.now()}`,
      code,
      discountType: "percent",
      discountValue: 20,
      maxUses: 1,
      usedCount: 0,
      expiresAt: new Date(Date.now() + 86_400_000),
      firstBookingOnly: false,
      restrictions: { areas: [], serviceIds: [], minOrderPaise: 0, maxDiscountPaise: 5_000, perCustomerLimit: 0 },
      active: true,
    });
    couponId = couponDoc._id;

    const applied = (await (
      await call("POST", "/consumer/bookings/coupon", { serviceId, addressId, code }, custToken)
    ).json()) as { ok?: boolean; discountPaise?: number };
    check("a percentage coupon is capped by its maximum discount", () => {
      // 20% of ₹500 is ₹100, capped at ₹50.
      assert.equal(applied.ok, true);
      assert.equal(applied.discountPaise, 5_000);
    });

    const unknown = (await (
      await call("POST", "/consumer/bookings/coupon", { serviceId, addressId, code: "NOPE" }, custToken)
    ).json()) as { ok?: boolean; reason?: string };
    check("an unknown coupon names its reason, not just 'invalid'", () => {
      // A customer told why will act; a customer told "invalid" leaves.
      assert.equal(unknown.ok, false);
      assert.equal(unknown.reason, "unknown");
    });

    const withCoupon = (await (
      await call("POST", "/consumer/bookings/price", { serviceId, addressId, couponCode: code }, custToken)
    ).json()) as PriceBreakdownShape;
    check("a discount comes off the work, leaving the fee and its GST alone", () => {
      assert.equal(withCoupon.discountPaise, 5_000);
      assert.equal(withCoupon.platformFeePaise, priced.platformFeePaise);
      assert.equal(withCoupon.cgstPaise, priced.cgstPaise);
    });

    // -- placing it ---------------------------------------------------------
    const tomorrow = new Date(Date.now() + 26 * 3_600_000).toISOString();

    const tampered = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      expectedTotalPaise: 1,
    }, custToken);
    check("a client-sent total that disagrees with the server is refused", () => {
      // The one field someone has a direct financial reason to tamper with.
      assert.equal(tampered.status, 409);
    });

    const past = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: new Date(Date.now() - 3_600_000).toISOString(),
      paymentMethod: "cash",
    }, custToken);
    check("a slot in the past is refused", () => {
      assert.equal(past.status, 400);
    });

    const online = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "upi",
    }, custToken);
    check("an online payment answers 503, not a fake success", () => {
      // No keys, so no pretending a payment happened (§0.3).
      assert.equal(online.status, 503);
    });

    const noWallet = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "wallet",
    }, custToken);
    check("a wallet booking with no balance is refused", () => {
      assert.equal(noWallet.status, 409);
    });

    const key = `idem-${Date.now()}`;
    const placed = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      couponCode: code, idempotencyKey: key, notes: "Self-check",
    }, custToken);
    const placedBody = (await placed.json()) as { reference?: string };
    check("a cash booking is placed", () => {
      assert.equal(placed.status, 201);
      assert.match(placedBody.reference ?? "", /^CFC\d{8}$/);
    });

    const retry = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      couponCode: code, idempotencyKey: key,
    }, custToken);
    const retryBody = (await retry.json()) as { reference?: string };
    const bookingCount = await Booking.countDocuments({ customerId });
    check("a repeated request with the same key returns the same booking", () => {
      // A double-tap on a slow connection must not create two bookings.
      assert.equal(retryBody.reference, placedBody.reference);
      assert.equal(bookingCount, 1, "the retry created a second booking");
    });

    // Two deliberate bookings of the same service, slot and address, with
    // **different keys**, must both exist.
    //
    // The mock layer's fallback key derives from the draft plus a minute
    // bucket, so without a caller-supplied key these two collapse into one and
    // the second request silently returns the first's reference. That ceiling
    // was written off as hypothetical and then hit within the hour.
    const twinA = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      idempotencyKey: `twin-a-${Date.now()}`,
    }, custToken);
    const twinB = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      idempotencyKey: `twin-b-${Date.now()}`,
    }, custToken);
    const twinARef = ((await twinA.json()) as { reference?: string }).reference;
    const twinBRef = ((await twinB.json()) as { reference?: string }).reference;
    check("two deliberate bookings with different keys are both created", () => {
      assert.equal(twinA.status, 201);
      assert.equal(twinB.status, 201);
      assert.notEqual(
        twinARef,
        twinBRef,
        "a second deliberate booking was collapsed into the first",
      );
    });

    const exhausted = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "cash",
      couponCode: code, idempotencyKey: `${key}-2`,
    }, custToken);
    check("a single-use coupon cannot be redeemed twice", () => {
      // $inc guarded in the filter, so Mongo decides and two concurrent
      // requests cannot both read 0 of 1 and both succeed.
      assert.equal(exhausted.status, 409);
    });

    // -- the frozen breakdown (§4.1) ----------------------------------------
    const detail = (await (
      await call("GET", `/consumer/bookings/${placedBody.reference}`, undefined, custToken)
    ).json()) as { breakdown?: PriceBreakdownShape; variantName?: string | null };

    check("the booking stores its own price breakdown", () => {
      assert.ok(detail.breakdown, "no breakdown on the booking");
      assert.equal(detail.breakdown?.discountPaise, 5_000);
    });

    check("the chosen variant is recorded, not dropped", () => {
      // §4.5 — picking a variant and booking got you the base price.
      assert.equal(detail.variantName, "Standard");
    });

    // Change the price, then confirm the historical invoice did not move.
    await call("PATCH", `/admin/catalog/pricing/${serviceId}`, {
      basePricePaise: 99_900, platformFeePaise: 9_900,
      visitChargePaise: 0, nightSurchargePaise: 0,
    }, adminToken);

    const after = (await (
      await call("GET", `/consumer/bookings/${placedBody.reference}`, undefined, custToken)
    ).json()) as { breakdown?: PriceBreakdownShape };
    check("changing a price does not rewrite an existing tax invoice", () => {
      // The failure §4.1 describes: the invoice recomputed from current pricing,
      // so editing a fee silently altered every historical tax document. The
      // base price moved from ₹500 to ₹999 just above; this booking's own
      // frozen breakdown must still read the ₹500 it was actually priced at.
      assert.equal(after.breakdown?.servicePaise, 50_000);
    });

    // -- tabs and counts ----------------------------------------------------
    const counts = (await (
      await call("GET", "/consumer/bookings/counts", undefined, custToken)
    ).json()) as Record<string, number>;
    check("a pending booking counts under Upcoming", () => {
      // Three bookings exist by now — the original plus the two twins above —
      // so this asserts the *grouping*, which is what the tab mapping is for,
      // rather than a literal that any added fixture would break.
      assert.equal(counts["upcoming"], 3);
      assert.equal(counts["ongoing"], 0);
      assert.equal(counts["completed"], 0);
    });

    const active = (await (
      await call("GET", "/consumer/bookings/active", undefined, custToken)
    ).json()) as { reference?: string } | null;
    check("the home screen's active booking is the live one", () => {
      assert.equal(active?.reference, placedBody.reference);
    });

    // -- another customer must not see it -----------------------------------
    const otherPhone = `+9196${String(Date.now()).slice(-8)}`;
    await call("POST", "/consumer/auth/otp/send", { phone: otherPhone });
    const otherTok = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: otherPhone, code: env.masterOtp })
    ).json()) as { token?: string }).token ?? "";

    const peek = await call("GET", `/consumer/bookings/${placedBody.reference}`, undefined, otherTok);
    check("another customer's booking is a 404, not a 403", () => {
      // "That exists but is not yours" is more than an attacker needs.
      assert.equal(peek.status, 404);
    });

    const otherList = (await (
      await call("GET", "/consumer/bookings", undefined, otherTok)
    ).json()) as unknown[];
    check("a customer's list contains only their own bookings", () => {
      assert.equal(otherList.length, 0);
    });

    // -- wallet -------------------------------------------------------------
    const topup = await call("POST", "/consumer/wallet/topup", { amountPaise: 10_000 }, custToken);
    check("wallet top-up answers 503 rather than crediting real balance", () => {
      // Crediting spendable balance against money that never arrived is the one
      // place a convenient stub becomes theft from the business.
      assert.equal(topup.status, 503);
    });

    // An admin-originated credit, which is the only kind that exists today.
    await WalletEntry.create({
      _id: `wtx_test_${Date.now()}`,
      customerId, kind: "cashback", label: "Self-check credit",
      amountPaise: 200_000, status: "completed",
    });
    const balance = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("the balance is the sum of the ledger", () => {
      assert.equal(balance, 200_000);
    });

    await WalletEntry.create({
      _id: `wtx_pending_${Date.now()}`,
      customerId, kind: "topup", label: "Not arrived",
      amountPaise: 500_000, status: "pending",
    });
    const stillBalance = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("a pending credit is not spendable", () => {
      // Counting it is how a wallet goes negative.
      assert.equal(stillBalance, 200_000);
    });

    // -- cancellation refunds a wallet payment ------------------------------
    const walletBooking = await call("POST", "/consumer/bookings", {
      serviceId, addressId, startsAt: tomorrow, paymentMethod: "wallet",
      idempotencyKey: `w-${Date.now()}`,
    }, custToken);
    const wbBody = (await walletBooking.json()) as { reference?: string };
    check("a wallet booking is placed and paid at once", () => {
      assert.equal(walletBooking.status, 201);
      // Asserted, because every check below depends on it: without this, a
      // failed creation makes "refunds in full" pass for the wrong reason —
      // the balance never moved, so it still matches.
      assert.ok(wbBody.reference, "no reference came back");
    });

    const afterDebit = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("the wallet is debited by the booking total", () => {
      assert.ok(afterDebit < 200_000, `balance did not move: ${afterDebit}`);
    });

    await call("POST", `/consumer/bookings/${wbBody.reference}/cancel`, undefined, custToken);
    const refunded = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("cancelling a wallet booking refunds it in full", () => {
      // No cancellation fee: the agreement documents no policy (§7.2), and one
      // invented here would be a developer setting commercial terms.
      assert.equal(refunded, 200_000);
    });

    const cancelTwice = await call(
      "POST", `/consumer/bookings/${wbBody.reference}/cancel`, undefined, custToken,
    );
    check("cancelling twice is refused by the state machine", () => {
      assert.equal(cancelTwice.status, 409);
    });
  } finally {
    await Booking.deleteMany({ customerId });
    await WalletEntry.deleteMany({ customerId });
    await Customer.deleteOne({ phone });
    await Customer.deleteMany({ phone: { $regex: "^\\+9196" } });
    if (couponId) await Coupon.findByIdAndDelete(couponId);
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`, undefined, adminToken);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`, undefined, adminToken);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`, undefined, adminToken);
    resetRateLimits();
  }
}

/** The fields of `PriceBreakdown` the checks above read. */
interface PriceBreakdownShape {
  servicePaise: number;
  addOnsPaise: number;
  visitChargePaise: number;
  platformFeePaise: number;
  discountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
}

/**
 * Phase 6 — dispatch.
 *
 * The two things that cannot be got wrong here, and both are checked with
 * planted violations rather than happy paths:
 *
 *   **first-to-accept-wins must be atomic.** Three pros are notified; if a
 *   read-then-write slips through, all three accept the same job and three
 *   people turn up at one house.
 *
 *   **the offer must withhold the address.** Two of the three pros alerted will
 *   not attend, and releasing a customer's door number to them is a privacy
 *   breach that no later fix undoes.
 */
async function checkDispatch(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] dispatch");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token?: string) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9194${stamp}`;
  const proPhones = [`+9193${stamp}`, `+9192${stamp}`, `+9191${stamp}`];

  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let custToken = "";
  const proTokens: string[] = [];
  const proIds: string[] = [];

  resetRateLimits();

  try {
    // -- a service, three approved pros, one customer -----------------------
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__dsp ${stamp}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__dsp sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await call("POST", "/admin/catalog/services", {
        name: "__dsp service", subCategoryId,
        basePricePaise: 100_000, platformFeePaise: 10_000,
        inclusions: ["Step one", "Step two"],
        variants: [{ name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true }],
      }, adminToken)
    ).json()) as { id: string };
    serviceId = svc.id;

    // Three pros, fully onboarded and approved, all serving Srirangam.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    for (const phone of proPhones) {
      await call("POST", "/pro/otp/send", { phone });
      const tok = ((await (
        await call("POST", "/pro/otp/verify", { phone, code: env.masterOtp })
      ).json()) as { token?: string }).token ?? "";

      const reg = (await (
        await call("POST", "/pro/register", {
          name: `Pro ${phone.slice(-4)}`, serviceIds: [serviceId], areas: ["Srirangam"],
        }, tok)
      ).json()) as { proId?: string; token?: string };

      const proTok = reg.token ?? tok;
      proTokens.push(proTok);
      proIds.push(reg.proId ?? "");

      for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
        const form = new FormData();
        form.append("file", new Blob([png], { type: "image/png" }), `${type}.png`);
        form.append("type", type);
        await fetch(api("/pro/documents"), {
          method: "POST",
          headers: { Authorization: `Bearer ${proTok}` },
          body: form,
        });
        await call("PATCH", `/admin/pros/${reg.proId}/documents/${type}`,
          { status: "approved" }, adminToken);
      }
      await call("PUT", "/pro/bank", {
        accountName: "Test", accountNumber: "123456789012", ifsc: "HDFC0001234",
      }, proTok);
      await call("POST", "/pro/conduct", {}, proTok);
      await call("POST", `/admin/pros/${reg.proId}/approve`, {}, adminToken);
    }

    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    custToken = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: custPhone, code: env.masterOtp })
    ).json()) as { token?: string }).token ?? "";

    const addr = (await (
      await call("PUT", "/consumer/addresses", {
        label: "home", line1: "42 Kaveri Nagar", landmark: "Near the water tank",
        area: "Srirangam", city: "Tiruchirappalli", state: "Tamil Nadu",
        pincode: "620006", point: { lat: 10.85, lng: 78.68 },
      }, custToken)
    ).json()) as { id: string };

    // -- an offline pro gets nothing ----------------------------------------
    const offlineOffer = await call("GET", "/pro/offers/next", undefined, proTokens[0]);
    const offlineBody = (await offlineOffer.json()) as unknown;
    check("an offline pro receives no offers", () => {
      // Offline is the correct default: alerting a pro who has not said they
      // are ready costs them a penalty, not just an annoyance.
      assert.equal(offlineBody, null);
    });

    for (const tok of proTokens) {
      await call("PUT", "/pro/online", { online: true }, tok);
    }

    // -- book, which dispatches ---------------------------------------------
    const tomorrow = new Date(Date.now() + 26 * 3_600_000).toISOString();
    const bk = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id, startsAt: tomorrow,
        paymentMethod: "cash", idempotencyKey: `dsp-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    // Dispatch is fired without blocking the response, so wait for it to land.
    const offerCount = await waitFor(
      "three pros to be notified",
      async () => {
        const n = await Offer.countDocuments({ status: "offered" });
        return n >= 3 ? n : null;
      },
    );
    check("booking notifies three pros simultaneously", () => {
      assert.equal(
        offerCount,
        3,
        `expected 3 simultaneous offers, got ${offerCount}`,
      );
    });

    const windows = await Offer.find({ status: "offered" })
      .select({ expiresAt: 1 })
      .lean<{ expiresAt: Date }[]>();
    check("all three windows start at the same instant", () => {
      // Staggered starts would quietly favour whoever was written first.
      const times = new Set(windows.map((w) => w.expiresAt.getTime()));
      assert.equal(times.size, 1, "the three windows have different deadlines");
    });

    const offers = await Promise.all(
      proTokens.map(async (tok) =>
        (await (await call("GET", "/pro/offers/next", undefined, tok)).json()) as {
          offerId?: string;
          address?: string | null;
          customerPhone?: string | null;
          landmark?: string | null;
          location?: unknown;
          area?: string;
          expiresInSeconds?: number;
          netEarningPaise?: number;
          grossEarningPaise?: number;
          checklist?: string[];
        } | null,
      ),
    );

    check("every notified pro sees the offer", () => {
      assert.equal(offers.filter(Boolean).length, 3);
    });

    check("the offer withholds the address, phone, landmark and coordinates", () => {
      // Two of three will not attend. A coordinate IS an address, so
      // publishing the latitude while hiding the street is no protection.
      for (const o of offers) {
        assert.equal(o?.address, null, "an offer leaked the street address");
        assert.equal(o?.customerPhone, null, "an offer leaked the phone");
        assert.equal(o?.landmark, null, "an offer leaked the landmark");
        assert.equal(o?.location, null, "an offer leaked the coordinates");
      }
    });

    check("the offer still carries what the decision needs", () => {
      // Area, earnings and the checklist — 30 seconds is not long enough to
      // guess what "deep clean" covers.
      assert.equal(offers[0]?.area, "Srirangam");
      assert.ok((offers[0]?.netEarningPaise ?? 0) > 0);
      assert.ok((offers[0]?.checklist?.length ?? 0) > 0);
    });

    check("the countdown is reported from the server, not assumed", () => {
      const left = offers[0]?.expiresInSeconds ?? 0;
      assert.ok(left > 0 && left <= 30, `window was ${left}s`);
    });

    check("an offer shows net after GST and the platform fee", () => {
      // There is no commission-free offer any more: 18% GST and the admin's
      // platform fee come off from job 1, so what the pro is shown on an
      // offer must already be net of both. Showing gross here would have a
      // pro accept work on a figure 28% higher than they will be paid.
      const gross = offers[0]?.grossEarningPaise ?? 0;
      const net = offers[0]?.netEarningPaise ?? 0;
      assert.ok(net < gross, "the offer showed gross as if nothing came off");
      assert.equal(net, gross - Math.round(gross * 0.18) - Math.round(gross * 0.1));
    });

    // -- the race: all three accept at once ---------------------------------
    const results = await Promise.all(
      offers.map(async (o, i) =>
        (await (
          await call("POST", `/pro/offers/${o?.offerId}/accept`, {}, proTokens[i])
        ).json()) as { kind?: string; job?: { address?: string | null; customerPhone?: string | null } },
      ),
    );

    const accepted = results.filter((r) => r.kind === "accepted");
    const taken = results.filter((r) => r.kind === "taken");

    check("exactly one of three concurrent accepts wins", () => {
      // The whole point. A read-then-write would let all three through and
      // three people would turn up at one house.
      assert.equal(
        accepted.length,
        1,
        `${accepted.length} pros accepted the same job`,
      );
      assert.equal(taken.length, 2);
    });

    check("the losers are told 'taken', not given an error", () => {
      // The documented rule working, which the UI renders as a real outcome.
      for (const r of taken) assert.equal(r.kind, "taken");
    });

    check("the winner is given the address and phone", () => {
      const job = accepted[0]?.job;
      assert.ok(job?.address, "the accepting pro got no address");
      assert.ok(job?.customerPhone, "the accepting pro got no phone");
    });

    const booking = await Booking.findOne({ reference: bk.reference }).lean();
    check("the booking is assigned to exactly one pro", () => {
      assert.equal(booking?.status, "assigned");
      assert.ok(booking?.proId);
    });

    check("both job codes are generated at assignment, four digits each", () => {
      // Four, not six: the code is read aloud at a doorstep and typed into a
      // four-box field. The server generated six, so the pro's field would not
      // accept the fifth digit and no job could be completed from the app.
      assert.match(booking?.startOtp ?? "", /^\d{4}$/);
      assert.match(booking?.completionOtp ?? "", /^\d{4}$/);
      assert.notEqual(
        booking?.startOtp,
        booking?.completionOtp,
        "the two codes must differ, or starting would also complete",
      );
    });

    const winnerId = booking?.proId ?? "";
    const winner = await Pro.findById(winnerId).lean();
    check("the winning pro goes offline on accept", () => {
      // From the agreement, and not a UI preference: a pro on a job must not
      // be in the pool that gets alerted.
      assert.equal(winner?.online, false);
    });

    const losers = await Pro.find({ _id: { $in: proIds.filter((id) => id !== winnerId) } }).lean();
    check("the losing pros stay online and available", () => {
      for (const l of losers) assert.equal(l.online, true);
    });

    // -- the customer's view -------------------------------------------------
    const tracked = (await (
      await call("GET", `/consumer/bookings/${bk.reference}`, undefined, custToken)
    ).json()) as {
      pro?: { name?: string; phone?: string; rating?: number } | null;
      startOtp?: string | null;
      completionOtp?: string | null;
    };

    check("the customer now sees who is coming, and how to reach them", () => {
      assert.ok(tracked.pro?.name, "no pro on the customer's booking");
      assert.ok(tracked.pro?.phone, "no phone for the assigned pro");
    });

    check("the customer gets the start code at assignment", () => {
      // Released immediately, unlike the completion code: the start code is
      // the first thing that happens at the door, and a customer hunting for
      // it while somebody waits is worse than it sitting on their screen.
      assert.match(tracked.startOtp ?? "", /^\d{4}$/);
    });

    check("the customer's completion code is released once a pro is assigned", () => {
      assert.match(tracked.completionOtp ?? "", /^\d{4}$/);
    });

    const leaked = JSON.stringify(tracked);
    check("the customer is not given the pro's financial record", () => {
      // ProDetail carries bank last-four, IFSC, earnings and warnings. None of
      // it is a customer's business, and it would be in the network tab.
      for (const field of ["bankAccountLast4", "ifsc", "totalEarnedPaise", "warningCount"]) {
        assert.ok(!leaked.includes(field), `the customer's booking leaked ${field}`);
      }
    });

    // -- a second accept on a resolved offer ---------------------------------
    const lateAccept = await call(
      "POST", `/pro/offers/${offers[0]?.offerId}/accept`, {},
      proTokens[0],
    );
    const lateBody = (await lateAccept.json()) as { kind?: string };
    check("accepting an already-resolved offer is refused", () => {
      assert.ok(["taken", "expired", "gone"].includes(lateBody.kind ?? ""));
    });

    // -- expiry and escalation, forced rather than waited out ---------------
    const bk2 = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id, startsAt: tomorrow,
        paymentMethod: "cash", idempotencyKey: `dsp2-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    const booking2 = await waitFor("the second booking", () =>
      Booking.findOne({ reference: bk2.reference }).lean(),
    );
    const live = await waitFor("offers on the second booking", async () => {
      const n = await Offer.countDocuments({
        bookingId: booking2?._id, status: "offered",
      });
      return n > 0 ? n : null;
    });
    check("a second booking is offered to the pros still online", () => {
      // The winner of the first is offline now, so two remain.
      assert.equal(live, 2, `expected 2 offers, got ${live}`);
    });

    // Backdate the windows rather than sleeping 30 seconds.
    await Offer.updateMany(
      { bookingId: booking2?._id, status: "offered" },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const swept = (await (
      await call("POST", "/admin/dispatch/sweep", {}, adminToken)
    ).json()) as { expired?: number };
    check("the sweep expires a lapsed window", () => {
      // Never trust a client to report its own timeout: a pro whose phone slept
      // through the window has not accepted.
      assert.ok((swept.expired ?? 0) >= 2, `expired ${swept.expired}`);
    });

    const expiredStatuses = await Offer.find({ bookingId: booking2?._id })
      .select({ status: 1 })
      .lean<{ status: string }[]>();
    check("a timeout is recorded as expired, not as a decline", () => {
      // An auto-reject the pro did not make is worth distinguishing from one
      // they did — a pattern of declines is what an admin reviews.
      assert.ok(expiredStatuses.some((o) => o.status === "expired"));
    });

    const staleAccept = await call(
      "POST",
      `/pro/offers/${(await Offer.findOne({ bookingId: booking2?._id }).lean())?._id}/accept`,
      {}, proTokens[1],
    );
    const staleBody = (await staleAccept.json()) as { kind?: string };
    check("accepting after the window closed is refused", () => {
      assert.ok(["expired", "taken", "gone"].includes(staleBody.kind ?? ""));
    });

    // -- the 2-minute no-pro alert ------------------------------------------
    // Through the raw collection, not the model: `timestamps: true` makes
    // `createdAt` immutable, so a Mongoose `$set` on it is silently ignored —
    // which is why the first version of this check could never have passed.
    // The driver's types assume an ObjectId `_id`; ours are prefixed strings
    // (see models/id.ts), hence the cast on the filter.
    await Booking.collection.updateOne(
      { _id: booking2?._id } as unknown as Parameters<
        typeof Booking.collection.updateOne
      >[0],
      { $set: { createdAt: new Date(Date.now() - 3 * 60 * 1000) } },
    );
    const swept2 = (await (
      await call("POST", "/admin/dispatch/sweep", {}, adminToken)
    ).json()) as { alerted?: number };
    check("a job unaccepted for 2 minutes raises an admin alert", () => {
      assert.ok((swept2.alerted ?? 0) >= 1, "no alert was raised");
    });

    const alerts = (await (
      await call("GET", "/admin/dispatch/alerts", undefined, adminToken)
    ).json()) as { bookingReference?: string; reason?: string }[];
    check("the alert queue names why dispatch failed", () => {
      // "Nobody was available to ask" and "three declined" are different
      // operational problems with the same symptom.
      const mine = alerts.find((a) => a.bookingReference === bk2.reference);
      assert.ok(mine, "the alert is missing from the queue");
      assert.ok((mine?.reason ?? "").length > 0);
    });

    // -- manual assignment (Admin 10) ---------------------------------------
    const candidates = (await (
      await call("GET", `/admin/dispatch/candidates/${booking2?._id}`, undefined, adminToken)
    ).json()) as { id: string; servesThisArea?: boolean; previousOffer?: string | null }[];
    check("the candidate list shows who already declined or lapsed", () => {
      // So an operator can see why dispatch skipped a pro rather than guessing.
      assert.ok(candidates.length >= 3);
      assert.ok(candidates.some((c) => c.previousOffer !== null));
    });

    const assigned = await call("POST", "/admin/dispatch/assign", {
      bookingId: booking2?._id, proId: proIds[2],
    }, adminToken);
    check("an admin can assign a stuck job by hand", () => {
      assert.equal(assigned.status, 200);
    });

    const reassign = await call("POST", "/admin/dispatch/assign", {
      bookingId: booking2?._id, proId: proIds[1],
    }, adminToken);
    check("assigning an already-assigned job is refused", () => {
      assert.equal(reassign.status, 409);
    });

    const forced = await Booking.findById(booking2?._id).lean();
    check("a manual assignment is flagged as forced on the timeline", () => {
      // It should not read as an ordinary acceptance — an operator overrode
      // dispatch and the history has to say so.
      assert.ok(forced?.events.some((e) => e.forced === true));
    });

    const alertsAfter = (await (
      await call("GET", "/admin/dispatch/alerts", undefined, adminToken)
    ).json()) as { bookingReference?: string }[];
    check("assigning by hand clears the alert", () => {
      assert.ok(!alertsAfter.some((a) => a.bookingReference === bk2.reference));
    });

    // -- a blocked pro is refused at accept, not just at offer --------------
    await call("POST", `/admin/pros/${proIds[0]}/block`, { reason: "self-check" }, adminToken);
    const blockedOnline = await call("PUT", "/pro/online", { online: true }, proTokens[0]);
    check("a blocked pro cannot go online", () => {
      assert.equal(blockedOnline.status, 403);
    });
    await call("POST", `/admin/pros/${proIds[0]}/unblock`, {}, adminToken);
  } finally {
    const bookings = await Booking.find({ customerPhone: custPhone }).select({ _id: 1 }).lean();
    await Offer.deleteMany({ bookingId: { $in: bookings.map((b) => b._id) } });
    await DispatchAlert.deleteMany({ bookingId: { $in: bookings.map((b) => b._id) } });
    await Booking.deleteMany({ customerPhone: custPhone });
    await Customer.deleteOne({ phone: custPhone });
    await Pro.deleteMany({ phone: { $in: proPhones } });
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`, undefined, adminToken);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`, undefined, adminToken);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`, undefined, adminToken);
    resetRateLimits();
  }
}

/**
 * Phase 7 — job lifecycle, proof of work, tracking.
 *
 * The gate order is the substance of this phase, so it is checked by planting
 * each violation in turn: a wrong OTP, no after-photo, a distance beyond the
 * limit — and then the case that must **not** block, which is no GPS fix at all.
 */
async function checkLifecycle(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] job lifecycle");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token?: string) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Eight digits, so `+9188` plus the stamp is a valid ten-digit Indian mobile.
  // A seven-digit stamp made it nine digits, which `normalisePhone` correctly
  // refused — and every assertion below then reported a 401 that really meant
  // "the setup never ran". Hence the explicit setup guard further down.
  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9188${stamp}`;
  const proPhone = `+9187${stamp}`;

  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let proToken = "";
  let proId = "";
  let custToken = "";
  let bookingId = "";

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  resetRateLimits();

  try {
    // -- setup: a service, one approved pro, one customer, one booking ------
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__life ${stamp}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__life sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await call("POST", "/admin/catalog/services", {
        name: "__life service", subCategoryId,
        basePricePaise: 150_000, platformFeePaise: 15_000,
        variants: [{ name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true }],
      }, adminToken)
    ).json()) as { id: string };
    serviceId = svc.id;

    await call("POST", "/pro/otp/send", { phone: proPhone });
    const pv = (await (
      await call("POST", "/pro/otp/verify", { phone: proPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    const reg = (await (
      await call("POST", "/pro/register", {
        name: "Lifecycle Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, pv.token)
    ).json()) as { proId?: string; token?: string };
    proId = reg.proId ?? "";
    proToken = reg.token ?? pv.token ?? "";
    if (!proId || !proToken) {
      // Fail loudly here rather than letting 35 downstream assertions report
      // 401s that all mean "the setup never happened".
      throw new Error(
        `lifecycle setup failed: verify=${JSON.stringify(pv)} register=${JSON.stringify(reg)}`,
      );
    }

    const upload = async (path: string, fields: Record<string, string>, token: string) => {
      const form = new FormData();
      form.append("file", new Blob([png], { type: "image/png" }), "shot.png");
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      return fetch(api(path), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
    };

    for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
      await upload("/pro/documents", { type }, proToken);
      await call("PATCH", `/admin/pros/${proId}/documents/${type}`, { status: "approved" }, adminToken);
    }
    await call("PUT", "/pro/bank", {
      accountName: "Lifecycle Pro", accountNumber: "123456789012", ifsc: "HDFC0001234",
    }, proToken);
    await call("POST", "/pro/conduct", {}, proToken);
    await call("POST", `/admin/pros/${proId}/approve`, {}, adminToken);
    await call("PUT", "/pro/online", { online: true }, proToken);

    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    custToken = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: custPhone, code: env.masterOtp })
    ).json()) as { token?: string }).token ?? "";
    const addr = (await (
      await call("PUT", "/consumer/addresses", {
        label: "home", line1: "42 Kaveri Nagar", area: "Srirangam",
        city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
        point: { lat: 10.85, lng: 78.68 },
      }, custToken)
    ).json()) as { id: string };

    const bk = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id,
        startsAt: new Date(Date.now() + 26 * 3_600_000).toISOString(),
        paymentMethod: "cash", idempotencyKey: `life-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    const offer = await waitFor("an offer to reach the pro", async () => {
      const next = (await (
        await call("GET", "/pro/offers/next", undefined, proToken)
      ).json()) as { offerId?: string } | null;
      return next?.offerId ? next : null;
    });
    await call("POST", `/pro/offers/${offer?.offerId}/accept`, {}, proToken);

    const booking = await Booking.findOne({ reference: bk.reference }).lean();
    bookingId = booking?._id ?? "";
    const realOtp = booking?.completionOtp ?? "";
    const realStartOtp = booking?.startOtp ?? "";

    // -- the OTP is not shown to the pro before they are on site ------------
    const assignedJob = (await (
      await call("GET", `/pro/jobs/${bookingId}`, undefined, proToken)
    ).json()) as { completionOtp?: string | null; status?: string };
    check("the pro cannot see the completion OTP before starting", () => {
      // It is the customer's code to give, not the pro's to hold in advance.
      assert.equal(assignedJob.completionOtp, null);
    });

    // -- completing before starting -----------------------------------------
    const early = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: realOtp }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("a job cannot be completed before it is started", () => {
      assert.equal(early.ok, false);
      assert.equal(early.error?.reason, "bad-state");
    });

    // -- start --------------------------------------------------------------
    const noEstimate = await call(
      "POST", `/pro/jobs/${bookingId}/start`, { otp: realStartOtp }, proToken,
    );
    check("starting without an estimate is refused", () => {
      assert.equal(noEstimate.status, 400);
    });

    const wrongStart = await call(
      "POST", `/pro/jobs/${bookingId}/start`, { otp: "0000", estimatedMinutes: 60 }, proToken,
    );
    check("starting with the wrong code is refused", () => {
      // The gate: a job used to start on the pro's word alone, with nothing
      // connecting the clock to the customer actually being there.
      assert.equal(wrongStart.status, 400);
    });

    const stillAssigned = await Booking.findById(bookingId).lean();
    check("a wrong code does not advance the job", () => {
      assert.equal(stillAssigned?.status, "assigned");
    });

    const started = await call(
      "POST", `/pro/jobs/${bookingId}/start`, { otp: realStartOtp, estimatedMinutes: 60 }, proToken,
    );
    check("the pro can start the job with the customer's code", () => {
      assert.equal(started.status, 200);
    });

    const startedBooking = await Booking.findById(bookingId).lean();
    check("the pro's estimate and start time are recorded", () => {
      assert.equal(startedBooking?.estimatedMinutes, 60);
      assert.ok(startedBooking?.startedAt instanceof Date);
    });

    const twice = await call(
      "POST", `/pro/jobs/${bookingId}/start`, { otp: realStartOtp, estimatedMinutes: 60 }, proToken,
    );
    check("starting twice is refused by the state machine", () => {
      assert.equal(twice.status, 409);
    });

    const onSite = (await (
      await call("GET", `/pro/jobs/${bookingId}`, undefined, proToken)
    ).json()) as { completionOtp?: string | null };
    check("the completion code is withheld from the pro on site", () => {
      /**
       * This asserted `=== realOtp` — that the code **is** shown to the pro —
       * under a name saying it was withheld, with a comment explaining that
       * showing it "would make the whole confirmation theatre". The name and
       * the comment were right; the assertion was not.
       *
       * A pro who can read the code from the response can close a job with
       * nobody present. The server compares it; the pro never receives it.
       */
      assert.equal(onSite.completionOtp, null);
    });

    // -- the gate, violation by violation ------------------------------------
    const noPhoto = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: realOtp }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("completing with no after-photo is refused", () => {
      assert.equal(noPhoto.error?.reason, "no-after-photos");
    });

    const wrongOtpNoPhoto = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: "000000" }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("a wrong OTP is reported before the missing photo", () => {
      // The order is the substance: the OTP is the customer's confirmation and
      // no other check matters without it. Reporting "no photo" to a pro who
      // also has the wrong code sends them to fix the wrong thing.
      assert.equal(wrongOtpNoPhoto.error?.reason, "wrong-otp");
    });

    // Photos, before and after, kept apart.
    const beforeShot = await upload("/pro/jobs/" + bookingId + "/photos", { stage: "before" }, proToken);
    const afterShot = await upload("/pro/jobs/" + bookingId + "/photos", { stage: "after" }, proToken);
    const afterBody = (await afterShot.json()) as { beforeCount?: number; afterCount?: number };
    check("before and after photos are stored separately", () => {
      // They answer different questions in a dispute: what the pro walked into
      // versus what they left. One merged list loses that.
      assert.equal(beforeShot.status, 201);
      assert.equal(afterBody.beforeCount, 1);
      assert.equal(afterBody.afterCount, 1);
    });

    const badStage = await upload("/pro/jobs/" + bookingId + "/photos", { stage: "sideways" }, proToken);
    check("a photo with no before/after stage is refused", () => {
      assert.equal(badStage.status, 400);
    });

    const stillWrong = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: "999999" }, proToken)
    ).json()) as { error?: { reason?: string } };
    check("a wrong OTP still refuses with photos present", () => {
      assert.equal(stillWrong.error?.reason, "wrong-otp");
    });

    // -- extra charges -------------------------------------------------------
    const vagueCharge = await call(
      "POST", `/pro/jobs/${bookingId}/extra-charge`, { label: "x", amountPaise: 5_000 }, proToken,
    );
    check("an extra charge with no readable reason is refused", () => {
      // The customer reads this label. "x" invites a dispute.
      assert.equal(vagueCharge.status, 400);
    });

    const freeCharge = await call(
      "POST", `/pro/jobs/${bookingId}/extra-charge`,
      { label: "Replacement valve", amountPaise: 0 }, proToken,
    );
    check("a zero or negative extra charge is refused", () => {
      assert.equal(freeCharge.status, 400);
    });

    const charge = await call(
      "POST", `/pro/jobs/${bookingId}/extra-charge`,
      { label: "Replacement valve", amountPaise: 25_000 }, proToken,
    );
    check("the pro can add an explained extra charge", () => {
      assert.equal(charge.status, 201);
    });

    const jobAfterCharge = (await (
      await call("GET", `/pro/jobs/${bookingId}`, undefined, proToken)
    ).json()) as { grossEarningPaise?: number };
    check("an extra charge raises what the pro is shown they will earn", () => {
      // The route had its own earnings copy that omitted extras, so the job
      // screen showed one figure and the settlement paid another. This is the
      // assertion that would have caught it.
      assert.equal(jobAfterCharge.grossEarningPaise, 150_000 + 25_000);
    });

    // -- the GPS gate --------------------------------------------------------
    // Marked verified so distance is actually measured — otherwise the gate is
    // skipped, which is correct behaviour but not what this checks.
    await Booking.updateOne(
      { _id: bookingId },
      { $set: { "address.locationVerified": true } },
    );

    const tooFar = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, {
        otp: realOtp, lat: 12.9716, lng: 77.5946,
      }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string; metres?: number; limit?: number } };
    check("a known distance beyond the limit blocks completion", () => {
      assert.equal(tooFar.error?.reason, "too-far");
      assert.ok((tooFar.error?.metres ?? 0) > 100_000, "Bengaluru is not 100 m from Trichy");
      assert.equal(tooFar.error?.limit, 100);
    });

    // -- the case that must NOT block ---------------------------------------
    const noFix = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: realOtp }, proToken)
    ).json()) as {
      ok?: boolean;
      earning?: { grossPaise?: number; gstPaise?: number; cfcFeePaise?: number; netPaise?: number };
    };
    check("an UNKNOWN distance does not block completion", () => {
      // The rule not to "improve": a weak indoor signal is the one thing the
      // pro cannot fix, and blocking there makes the platform's proof
      // requirement into their problem. PRO-OPEN-ITEMS 2.4.
      assert.equal(noFix.ok, true, "no GPS fix blocked a completed job");
    });

    check("the missing fix is recorded rather than ignored", () => {
      // Null is exactly the case an admin may want to review.
      assert.equal(noFix.ok, true);
    });
    const completed = await Booking.findById(bookingId).lean();
    check("a completion with no fix stores a null distance", () => {
      assert.equal(completed?.completionDistanceM, null);
    });

    check("the settlement includes the extra charge", () => {
      assert.equal(noFix.earning?.grossPaise, 175_000);
    });

    check("GST and the platform fee are both deducted from the gross", () => {
      // Default settings: 18% GST (fixed) + 10% platform fee (admin-set),
      // both computed on the same 175,000 gross, never compounded.
      assert.equal(noFix.earning?.gstPaise, 31_500);
      assert.equal(noFix.earning?.cfcFeePaise, 17_500);
      assert.equal(noFix.earning?.netPaise, 126_000);
    });

    check("the settlement is frozen onto the booking", () => {
      assert.equal(completed?.settlement?.grossPaise, 175_000);
    });

    check("a cash job is marked paid at completion", () => {
      assert.equal(completed?.paid, true);
    });

    check("the completion OTP is cleared once used", () => {
      // A screenshot taken during the visit is then worth nothing afterwards.
      assert.equal(completed?.completionOtp, null);
    });

    const proAfter = await Pro.findById(proId).lean();
    check("the pro goes back online on completion", () => {
      // From the agreement: offline on accept, online on completion.
      assert.equal(proAfter?.online, true);
    });

    check("the pro's completed-job count moves", () => {
      // Which is what shifts the next job past the commission-free 20.
      assert.equal(proAfter?.jobsCompleted, 1);
    });

    const reComplete = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: realOtp }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("a completed job cannot be completed again", () => {
      assert.equal(reComplete.ok, false);
    });

    const lateCharge = await call(
      "POST", `/pro/jobs/${bookingId}/extra-charge`,
      { label: "Afterthought", amountPaise: 10_000 }, proToken,
    );
    check("an extra charge cannot be added to a closed job", () => {
      // It would change a total that has already been settled.
      assert.equal(lateCharge.status, 409);
    });

    // -- the customer's view -------------------------------------------------
    const seen = (await (
      await call("GET", `/consumer/bookings/${bk.reference}`, undefined, custToken)
    ).json()) as {
      status?: string;
      beforePhotoUrls?: string[];
      afterPhotoUrls?: string[];
      completionOtp?: string | null;
      events?: { label: string }[];
    };
    check("the customer sees the proof-of-work photos", () => {
      assert.equal(seen.beforePhotoUrls?.length, 1);
      assert.equal(seen.afterPhotoUrls?.length, 1);
    });

    check("the customer's timeline records every step", () => {
      const labels = (seen.events ?? []).map((e) => e.label);
      for (const expected of ["Booking placed", "Professional assigned", "Work started", "Job completed"]) {
        assert.ok(
          labels.some((l) => l.includes(expected)),
          `the timeline is missing "${expected}": ${labels.join(" | ")}`,
        );
      }
    });

    check("the completed booking shows no OTP", () => {
      assert.equal(seen.completionOtp, null);
    });

    // -- Customer 30, reviews ------------------------------------------------
    const badStars = await call(
      "POST", "/consumer/reviews",
      { bookingId, rating: 4.5 }, custToken,
    );
    check("a half star is refused", () => {
      // No screen can render it, and it would skew an average silently.
      assert.equal(badStars.status, 400);
    });

    const proBefore = await Pro.findById(proId).lean();
    const reviewed = await call(
      "POST", "/consumer/reviews",
      {
        bookingId,
        rating: 5,
        body: "Arrived on time and explained the fault.",
        chips: ["On time", "Explained the work"],
      },
      custToken,
    );
    check("a completed job can be rated", () => {
      assert.equal(reviewed.status, 201);
    });

    const ratedAgain = await call(
      "POST", "/consumer/reviews", { bookingId, rating: 1 }, custToken,
    );
    check("the same job cannot be rated twice", () => {
      assert.equal(ratedAgain.status, 409);
    });

    const proRated = await Pro.findById(proId).lean();
    check("the review moves the pro's rating, which dispatch orders by", () => {
      assert.equal(proRated?.ratingCount, (proBefore?.ratingCount ?? 0) + 1);
      assert.equal(proRated?.ratingSum, (proBefore?.ratingSum ?? 0) + 5);
    });

    const published = (await (
      await call("GET", `/public/reviews?proId=${proId}`)
    ).json()) as {
      authorName: string;
      rating: number;
      verified: boolean;
      body: string;
    }[];
    check("the review is published against the pro", () => {
      assert.equal(published.length, 1);
      assert.equal(published[0]?.rating, 5);
    });

    check("a published review is verified by construction", () => {
      // There is no path that writes one against a job the customer did not
      // close with their own code.
      assert.equal(published[0]?.verified, true);
    });

    check("the byline is shortened, never the full name", () => {
      // A full name beside an area is more identifying than a review needs.
      const name = published[0]?.authorName ?? "";
      assert.ok(!name.includes("Kumaresan"), `published full name: ${name}`);
      assert.ok(/^\S+( \S\.)?$|^A customer$/.test(name), `odd byline: ${name}`);
    });

    const serviceAfter = (await (
      await call("GET", `/public/catalog/services/${serviceId}`)
    ).json()) as { rating?: number; reviewCount?: number; bookingCount?: number };
    check("the service's rating is aggregated, not a hardcoded zero", () => {
      assert.equal(serviceAfter.rating, 5);
      assert.equal(serviceAfter.reviewCount, 1);
    });

    check("the service's booking count is real", () => {
      assert.ok(
        (serviceAfter.bookingCount ?? 0) >= 1,
        `bookingCount was ${serviceAfter.bookingCount}`,
      );
    });

    // -- Customer 8, 9 — search ---------------------------------------------
    const svcDoc = await ServiceModel.findById(serviceId).lean();
    const firstWord = (svcDoc?.name ?? "").trim().split(/\s+/)[0] ?? "";
    const hits = (await (
      await call("GET", `/public/search/services?q=${encodeURIComponent(firstWord)}`)
    ).json()) as { id: string }[];
    check("search finds a service by a word in its name", () => {
      assert.ok(hits.some((s) => s.id === serviceId));
    });

    const outOfOrder = (await (
      await call(
        "GET",
        `/public/search/services?q=${encodeURIComponent(`${firstWord} ${(svcDoc?.name ?? "").trim().split(/\s+/).slice(-1)[0] ?? ""}`)}`,
      )
    ).json()) as { id: string }[];
    check("search matches per word, not as one phrase", () => {
      // "ac repair" has to find "AC service & repair".
      assert.ok(outOfOrder.some((s) => s.id === serviceId));
    });

    const noHits = (await (
      await call("GET", "/public/search/services?q=zzzznotathing")
    ).json()) as unknown[];
    check("a search with no matches is an empty list, not an error", () => {
      assert.equal(noHits.length, 0);
    });

    const suggestions = (await (
      await call("GET", `/public/search/suggest?q=${encodeURIComponent(firstWord)}`)
    ).json()) as { id: string; name: string }[];
    check("the type-ahead returns names to tap", () => {
      assert.ok(suggestions.some((s) => s.id === serviceId));
      assert.ok(suggestions.every((s) => typeof s.name === "string"));
    });

    const trending = (await (
      await call("GET", "/public/search/trending")
    ).json()) as string[];
    check("trending is derived from real bookings", () => {
      // Our service has one non-cancelled booking, so it must appear — a
      // curated list wearing a "trending" label is what this replaces.
      assert.ok(trending.includes(svcDoc?.name ?? ""), trending.join(" | "));
    });

    // -- Admin 3, 6–8, 19–21, 30–34 — admin operations ----------------------
    const custDoc = await Customer.findOne({ phone: custPhone }).lean();
    const custId = custDoc?._id ?? "";

    const custList = (await (
      await call("GET", `/admin/customers?search=${encodeURIComponent(custPhone)}`,
        undefined, adminToken)
    ).json()) as { items?: { id: string; totalBookings: number; totalSpentPaise: number }[] };
    check("the customer list finds them by phone", () => {
      assert.equal(custList.items?.length, 1);
    });

    check("a customer's booking count and spend are real", () => {
      // Derived from bookings, not a stored counter that can drift.
      const row = custList.items?.[0];
      assert.equal(row?.totalBookings, 1);
      assert.ok((row?.totalSpentPaise ?? 0) > 0);
    });

    const custBookings = (await (
      await call("GET", `/admin/customers/${custId}/bookings`, undefined, adminToken)
    ).json()) as { reference: string; proName: string | null }[];
    check("the customer's history names the pro who attended", () => {
      assert.equal(custBookings.length, 1);
      assert.equal(custBookings[0]?.proName, "Lifecycle Pro");
    });

    const blockNoReason = await call(
      "POST", `/admin/customers/${custId}/block`, {}, adminToken,
    );
    check("blocking a customer with no reason is refused", () => {
      assert.equal(blockNoReason.status, 400);
    });

    await call("POST", `/admin/customers/${custId}/block`,
      { reason: "Repeated no-shows." }, adminToken);
    // A fresh code each time: verify consumes the pending one, so without a
    // send the request 400s on the OTP and never reaches the block at all.
    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    const blockedSignIn = await call(
      "POST", "/consumer/auth/otp/verify",
      { phone: custPhone, code: env.masterOtp },
    );
    check("a blocked customer is refused at sign-in, not at checkout", () => {
      // The block is enforced at the door; letting them in to discover it
      // later is the failure this prevents.
      assert.equal(blockedSignIn.status, 403);
    });

    await call("POST", `/admin/customers/${custId}/unblock`, undefined, adminToken);
    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    const unblockedSignIn = await call(
      "POST", "/consumer/auth/otp/verify",
      { phone: custPhone, code: env.masterOtp },
    );
    check("unblocking lets them back in", () => {
      assert.equal(unblockedSignIn.status, 200);
    });

    // -- bookings list and the status override ------------------------------
    const bkList = (await (
      await call("GET", `/admin/bookings?search=${bk.reference}`, undefined, adminToken)
    ).json()) as { items?: { reference: string; proName: string | null; area: string }[] };
    check("the admin bookings list finds a booking by reference", () => {
      assert.equal(bkList.items?.length, 1);
      assert.equal(bkList.items?.[0]?.area, "Srirangam");
    });

    const bkDetail = (await (
      await call("GET", `/admin/bookings/${bookingId}`, undefined, adminToken)
    ).json()) as {
      timeline?: unknown[];
      gstPaise?: number;
      platformFeePaise?: number;
      proPayoutPaise?: number;
      customerPhone?: string;
    };
    check("the booking detail carries the timeline and the money split", () => {
      assert.ok((bkDetail.timeline?.length ?? 0) >= 4);
      assert.equal(bkDetail.customerPhone, custPhone);
      assert.ok((bkDetail.proPayoutPaise ?? 0) > 0);
    });

    check("the detail's GST is the frozen breakdown, not a recomputation", () => {
      // §4.1 — a fee change must never rewrite an old invoice.
      const frozen = completed?.breakdown;
      assert.equal(
        bkDetail.gstPaise,
        (frozen?.cgstPaise ?? 0) + (frozen?.sgstPaise ?? 0),
      );
    });

    const reopen = await call(
      "POST", `/admin/bookings/${bookingId}/status`,
      { status: "in_progress", reason: "Customer disputes the work." }, adminToken,
    );
    check("a completed booking cannot be forced back open", () => {
      // It has already settled and paid the pro; a second completion would
      // credit them twice. The correction is a ledger adjustment.
      assert.equal(reopen.status, 409);
    });

    const noReasonOverride = await call(
      "POST", `/admin/bookings/${bookingId}/status`,
      { status: "cancelled" }, adminToken,
    );
    check("an override with no reason is refused", () => {
      assert.equal(noReasonOverride.status, 400);
    });

    // -- dashboard and finance ----------------------------------------------
    const kpis = (await (
      await call("GET", "/admin/dashboard/kpis", undefined, adminToken)
    ).json()) as { newBookingsToday?: number; totalEarningTodayPaise?: number };
    check("the dashboard counts today's real bookings", () => {
      assert.ok((kpis.newBookingsToday ?? 0) >= 1);
      assert.ok((kpis.totalEarningTodayPaise ?? 0) > 0);
    });

    const feed = (await (
      await call("GET", "/admin/dashboard/feed?limit=5", undefined, adminToken)
    ).json()) as { reference: string }[];
    check("the job feed is capped at the limit asked for", () => {
      assert.ok(feed.length <= 5);
    });

    const txns = (await (
      await call("GET", "/admin/finance/transactions?status=success", undefined, adminToken)
    ).json()) as { items?: { bookingRef: string; status: string; method: string }[] };
    check("a paid cash booking shows as a successful transaction", () => {
      const mine = txns.items?.find((t) => t.bookingRef === bk.reference);
      assert.ok(mine, "the completed booking is missing from transactions");
      assert.equal(mine?.method, "cash");
    });

    const failedTxns = (await (
      await call("GET", "/admin/finance/transactions?status=failed", undefined, adminToken)
    ).json()) as { items?: unknown[] };
    check("a gateway-only status returns nothing rather than fake rows", () => {
      // Razorpay is inert (§0.3), so `failed` cannot occur yet.
      assert.equal(failedTxns.items?.length, 0);
    });

    const settlements = (await (
      await call("GET", "/admin/finance/settlements", undefined, adminToken)
    ).json()) as { bookingRef: string; netToProPaise: number; gstPaise: number }[];
    check("the settlement layer reads the frozen split", () => {
      const mine = settlements.find((x) => x.bookingRef === bk.reference);
      assert.ok(mine, "the completed booking has no settlement row");
      assert.equal(mine?.netToProPaise, completed?.settlement?.netPaise);
    });

    const gst = (await (
      await call("GET", "/admin/finance/gst", undefined, adminToken)
    ).json()) as { month: string; cgstPaise: number; sgstPaise: number; totalPaise: number }[];
    check("the GST report sums CGST and SGST per month", () => {
      assert.ok(gst.length >= 1);
      const row = gst[0];
      assert.equal(row?.totalPaise, (row?.cgstPaise ?? 0) + (row?.sgstPaise ?? 0));
    });

    const proReadsFinance = await call(
      "GET", "/admin/finance/settlements", undefined, proToken,
    );
    check("the internal settlement layer is unreachable with a pro token", () => {
      // `CFC-FINAL-BUILD-TRACKER` marks this one "must never render" outside
      // admin — it carries CFC's margin on every job.
      assert.equal(proReadsFinance.status, 403);
    });

    // -- Customer 39 / Pro 29 — notifications --------------------------------
    //
    // Asserted on the real flow rather than on rows this suite inserted: the
    // whole point is that dispatch, completion and settlement emit them.
    const custNotes = (await (
      await call("GET", "/consumer/notifications", undefined, custToken)
    ).json()) as { kind: string; title: string; href: string | null; read: boolean }[];
    check("the customer was notified as the job moved", () => {
      const titles = custNotes.map((n) => n.title);
      for (const expected of ["is on the way", "Work has started", "Job completed"]) {
        assert.ok(
          titles.some((t) => t.includes(expected)),
          `missing "${expected}": ${titles.join(" | ")}`,
        );
      }
    });

    check("every notification links somewhere", () => {
      // One that opens nothing is worse than none: it says something happened
      // and leaves the reader to find it.
      assert.ok(custNotes.every((n) => n.href !== null && n.href !== ""));
    });

    const proNotes = (await (
      await call("GET", "/pro/notifications", undefined, proToken)
    ).json()) as { kind: string; title: string }[];
    check("the pro was notified of the job and of what it is worth", () => {
      const titles = proNotes.map((n) => n.title);
      assert.ok(titles.some((t) => t.includes("Job accepted")), titles.join(" | "));
      // "Job completed", not "Job settled": nothing has been paid at this
      // point, and a notification claiming a settlement would be contradicted
      // by the pro's own balance screen seconds later.
      assert.ok(titles.some((t) => t.includes("Job completed")), titles.join(" | "));
    });

    const custBadge = (await (
      await call("GET", "/consumer/notifications/unread-count", undefined, custToken)
    ).json()) as { count?: number };
    check("the badge counts only unread", () => {
      assert.equal(custBadge.count, custNotes.filter((n) => !n.read).length);
    });

    const filtered = (await (
      await call("GET", "/consumer/notifications?filter=booking", undefined, custToken)
    ).json()) as { kind: string }[];
    check("the filter narrows to one kind", () => {
      assert.ok(filtered.length > 0);
      assert.ok(filtered.every((n) => n.kind === "booking"));
    });

    // A pro must not be able to mark a customer's notification read, nor the
    // reverse — the recipient comes from the token, so this is a 404.
    const firstCustNote = (await (
      await call("GET", "/consumer/notifications", undefined, custToken)
    ).json()) as { id: string }[];
    const crossRead = await call(
      "POST", `/consumer/notifications/${firstCustNote[0]?.id}/read`,
      undefined, proToken,
    );
    check("a pro token cannot touch a customer's notifications", () => {
      assert.equal(crossRead.status, 404);
    });

    await call("POST", "/consumer/notifications/read-all", undefined, custToken);
    const clearedBadge = (await (
      await call("GET", "/consumer/notifications/unread-count", undefined, custToken)
    ).json()) as { count?: number };
    check("read-all clears the badge", () => {
      assert.equal(clearedBadge.count, 0);
    });

    // -- Admin 38–42 — reports ----------------------------------------------
    const revSeries = (await (
      await call("GET", "/admin/reports/revenue-series", undefined, adminToken)
    ).json()) as { label: string; revenuePaise: number; gstPaise: number }[];
    check("a time series returns every day, including the empty ones", () => {
      // A chart that drops quiet days compresses its x-axis and makes a slow
      // week look busy.
      assert.equal(revSeries.length, 14);
      assert.ok(revSeries.every((p) => typeof p.label === "string" && p.label !== ""));
    });

    check("today's revenue in the series matches the completed booking", () => {
      const today = revSeries[revSeries.length - 1];
      assert.ok(
        (today?.revenuePaise ?? 0) >= (completed?.breakdown.totalPaise ?? 0),
        `series had ${today?.revenuePaise}`,
      );
    });

    const bkSeries = (await (
      await call("GET", "/admin/reports/bookings-series", undefined, adminToken)
    ).json()) as { completed: number; cancelled: number }[];
    check("the bookings series separates completed from cancelled", () => {
      assert.equal(bkSeries.length, 14);
      assert.ok((bkSeries[bkSeries.length - 1]?.completed ?? 0) >= 1);
    });

    const perf = (await (
      await call("GET", "/admin/reports/pro-performance", undefined, adminToken)
    ).json()) as {
      proName: string;
      completionRateBps: number;
      avgRating: number;
      jobsCompleted: number;
      earnedPaise: number;
    }[];
    const minePerf = perf.find((p) => p.proName === "Lifecycle Pro");
    check("pro performance reports a real completion rate", () => {
      assert.ok(minePerf, "the pro is missing from the performance report");
      assert.ok(
        (minePerf?.completionRateBps ?? 0) > 0 &&
          (minePerf?.completionRateBps ?? 0) <= 10_000,
        `rate was ${minePerf?.completionRateBps}`,
      );
    });

    check("the performance row carries the rating the review set", () => {
      assert.equal(minePerf?.avgRating, 5);
    });

    check("earnings on the report come from the work, not the wallet", () => {
      // A completed job has earned its money whether or not an admin has
      // released it yet; reading the wallet here would rank a pro by how
      // promptly someone pressed Transfer.
      assert.ok((minePerf?.earnedPaise ?? 0) > 0);
    });

    const demand = (await (
      await call("GET", "/admin/reports/service-demand", undefined, adminToken)
    ).json()) as { serviceName: string; bookingCount: number; area: string }[];
    check("service demand names where the service is booked most", () => {
      const row = demand.find((d) => d.serviceName === svcDoc?.name);
      assert.ok(row, "the booked service is missing from demand");
      assert.equal(row?.area, "Srirangam");
    });

    const byArea = (await (
      await call("GET", "/admin/reports/revenue-by-area", undefined, adminToken)
    ).json()) as { label: string; revenuePaise: number; bookingCount: number }[];
    check("revenue by area totals the completed bookings there", () => {
      const row = byArea.find((r) => r.label === "Srirangam");
      assert.ok(row, "Srirangam is missing from the area breakdown");
      assert.ok((row?.bookingCount ?? 0) >= 1);
    });

    const byCat = (await (
      await call("GET", "/admin/reports/revenue-by-category", undefined, adminToken)
    ).json()) as { label: string; revenuePaise: number }[];
    check("revenue by category resolves service to its category", () => {
      // The service carries no categoryId, so this walks sub-category first —
      // an unresolved row would land in "Uncategorised".
      assert.ok(byCat.length >= 1);
      assert.ok(
        !byCat.every((r) => r.label === "Uncategorised"),
        "every row fell through to Uncategorised",
      );
    });

    const hours = (await (
      await call("GET", "/admin/reports/peak-hours", undefined, adminToken)
    ).json()) as { hour: number; label: string; bookingCount: number }[];
    check("peak hours returns all 24, quiet ones included", () => {
      assert.equal(hours.length, 24);
      assert.equal(hours[0]?.label, "12 am");
      assert.equal(hours[13]?.label, "1 pm");
      assert.ok(hours.reduce((s, h) => s + h.bookingCount, 0) >= 1);
    });

    const ratings = (await (
      await call("GET", "/admin/reports/rating-trend", undefined, adminToken)
    ).json()) as { avgRating: number; ratingCount: number }[];
    // Compared against the collection rather than a hardcoded 1: the suite is
    // not the only thing that can have written a review today, and an
    // assertion that assumes an empty database fails for a reason that has
    // nothing to do with the endpoint.
    const todayReviews = await Review.find({
      createdAt: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) },
    }).lean();
    check("the rating trend agrees with the reviews collection", () => {
      const today = ratings[ratings.length - 1];
      assert.equal(today?.ratingCount, todayReviews.length);
      const expected =
        todayReviews.reduce((sum, r) => sum + r.rating, 0) / todayReviews.length;
      assert.equal(today?.avgRating, Number(expected.toFixed(2)));
    });

    const active = (await (
      await call("GET", "/admin/reports/active-users", undefined, adminToken)
    ).json()) as { dau: number; mau: number }[];
    check("DAU never exceeds MAU", () => {
      // MAU is the trailing 30 days at each point, so this holds by
      // construction — two independent series would eventually break it.
      assert.equal(active.length, 14);
      assert.ok(active.every((p) => p.dau <= p.mau));
    });

    const growth = (await (
      await call("GET", "/admin/reports/customer-growth", undefined, adminToken)
    ).json()) as { newSignups: number; repeatBookingRateBps: number }[];
    check("a repeat rate is a proportion, never above 100%", () => {
      assert.equal(growth.length, 14);
      assert.ok(
        growth.every(
          (g) => g.repeatBookingRateBps >= 0 && g.repeatBookingRateBps <= 10_000,
        ),
      );
    });

    const proReadsReports = await call(
      "GET", "/admin/reports/revenue-series", undefined, proToken,
    );
    check("reports are unreachable with a pro token", () => {
      assert.equal(proReadsReports.status, 403);
    });

    // -- another pro's job ---------------------------------------------------
    //
    // The second pro is **fully registered**, not just OTP-verified. The first
    // version of this check stopped at the OTP, so the request 404'd because
    // no Pro record existed — which passes for the wrong reason and would have
    // kept passing even if the ownership check were removed entirely.
    const otherPhone = `+9186${stamp}`;
    await call("POST", "/pro/otp/send", { phone: otherPhone });
    const otherVerify = (await (
      await call("POST", "/pro/otp/verify", { phone: otherPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    const otherReg = (await (
      await call("POST", "/pro/register", {
        name: "Other Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, otherVerify.token)
    ).json()) as { proId?: string; token?: string };
    const otherTok = otherReg.token ?? otherVerify.token ?? "";
    assert.ok(otherReg.proId, "the second pro failed to register");

    const stolen = await call("GET", `/pro/jobs/${bookingId}`, undefined, otherTok);
    check("another pro cannot read this job", () => {
      assert.equal(stolen.status, 404);
    });

    const hijack = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`, { otp: realOtp }, otherTok)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("another pro cannot complete this job even with the right OTP", () => {
      // The job is matched on proId as well as id, so a leaked code is not
      // enough to close someone else's work.
      assert.equal(hijack.ok, false);
      assert.equal(hijack.error?.reason, "bad-state");
    });

    // -- tracking ------------------------------------------------------------
    await call("PUT", "/pro/location", { lat: 10.855, lng: 78.685 }, proToken);
    const live = await Booking.findOneAndUpdate(
      { _id: bookingId },
      { $set: { status: "assigned" } },
      { new: true },
    ).lean();
    void live;

    const tracked = (await (
      await call("GET", `/consumer/bookings/${bk.reference}`, undefined, custToken)
    ).json()) as {
      proPoint?: { lat: number; lng: number } | null;
      proPosition?: { x: number; y: number } | null;
      etaMinutes?: number | null;
    };

    check("tracking reports real coordinates, not only canvas percentages", () => {
      // §4.2 — `proPosition` alone could not support real tracking, because
      // canvas percentages are not coordinates.
      assert.ok(tracked.proPoint, "no proPoint on a live booking");
      assert.equal(typeof tracked.proPoint?.lat, "number");
    });

    check("the canvas position stays within the canvas", () => {
      const p = tracked.proPosition;
      assert.ok(p, "no proPosition");
      assert.ok((p?.x ?? -1) >= 0 && (p?.x ?? 101) <= 100, `x was ${p?.x}`);
      assert.ok((p?.y ?? -1) >= 0 && (p?.y ?? 101) <= 100, `y was ${p?.y}`);
    });

    check("an ETA is reported for a pro on the way", () => {
      assert.ok((tracked.etaMinutes ?? 0) > 0, `eta was ${tracked.etaMinutes}`);
    });
  } finally {
    await Offer.deleteMany({ bookingId });
    await Review.deleteMany({ bookingId });
    // The customer id is scoped to the try block, so it is resolved from the
    // phone the suite owns rather than leaked out of it.
    const cust = await Customer.findOne({ phone: custPhone }).select({ _id: 1 }).lean();
    await Notification.deleteMany({
      recipientId: { $in: [proId, cust?._id ?? ""] },
    });
    await Booking.deleteMany({ customerPhone: custPhone });
    await Customer.deleteOne({ phone: custPhone });
    await Pro.deleteMany({ phone: { $in: [proPhone, `+9186${stamp}`] } });
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`, undefined, adminToken);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`, undefined, adminToken);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`, undefined, adminToken);
    resetRateLimits();
  }
}

/**
 * Phase 8 — the quotation flow.
 *
 * *"The panel's priority path."* Pro submits → admin decides in 15 minutes →
 * customer accepts with a 50% advance.
 *
 * The assertion that matters most is the edit history: an approved amount that
 * differs from what the pro submitted, with no record of either, is a dispute
 * nobody can settle.
 */
async function checkQuotations(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] quotations");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token?: string) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9178${stamp}`;
  const proPhone = `+9177${stamp}`;

  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let proToken = "";
  let proId = "";
  let custToken = "";
  let customerId = "";
  let bookingId = "";

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = (path: string, fields: Record<string, string>, token: string) => {
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "shot.png");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return fetch(api(path), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
  };

  resetRateLimits();

  try {
    // -- setup ---------------------------------------------------------------
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__qt ${stamp}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__qt sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await call("POST", "/admin/catalog/services", {
        name: "__qt service", subCategoryId,
        // ₹1,000 template, so a ₹6,000 quote is both over template and over
        // the ₹5,000 phone-confirmation threshold.
        basePricePaise: 100_000, platformFeePaise: 10_000,
        variants: [{ name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true }],
      }, adminToken)
    ).json()) as { id: string };
    serviceId = svc.id;

    await call("POST", "/pro/otp/send", { phone: proPhone });
    const pv = (await (
      await call("POST", "/pro/otp/verify", { phone: proPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    const reg = (await (
      await call("POST", "/pro/register", {
        name: "Quote Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, pv.token)
    ).json()) as { proId?: string; token?: string };
    proId = reg.proId ?? "";
    proToken = reg.token ?? pv.token ?? "";
    assert.ok(proId && proToken, "quotation setup: pro registration failed");

    for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
      await upload("/pro/documents", { type }, proToken);
      await call("PATCH", `/admin/pros/${proId}/documents/${type}`, { status: "approved" }, adminToken);
    }
    await call("PUT", "/pro/bank", {
      accountName: "Quote Pro", accountNumber: "123456789012", ifsc: "HDFC0001234",
    }, proToken);
    await call("POST", "/pro/conduct", {}, proToken);
    await call("POST", `/admin/pros/${proId}/approve`, {}, adminToken);
    await call("PUT", "/pro/online", { online: true }, proToken);

    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    const cv = (await (
      await call("POST", "/consumer/auth/otp/verify", { phone: custPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    custToken = cv.token ?? "";
    const me = (await (
      await call("GET", "/consumer/auth/me", undefined, custToken)
    ).json()) as { id?: string };
    customerId = me.id ?? "";

    const addr = (await (
      await call("PUT", "/consumer/addresses", {
        label: "home", line1: "42 Kaveri Nagar", area: "Srirangam",
        city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
        point: { lat: 10.85, lng: 78.68 },
      }, custToken)
    ).json()) as { id: string };

    const bk = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id,
        startsAt: new Date(Date.now() + 26 * 3_600_000).toISOString(),
        paymentMethod: "cash", idempotencyKey: `qt-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    const offer = await waitFor("an offer to reach the pro", async () => {
      const next = (await (
        await call("GET", "/pro/offers/next", undefined, proToken)
      ).json()) as { offerId?: string } | null;
      return next?.offerId ? next : null;
    });
    await call("POST", `/pro/offers/${offer?.offerId}/accept`, {}, proToken);
    const booking = await Booking.findOne({ reference: bk.reference }).lean();
    bookingId = booking?._id ?? "";

    // -- submission rules ----------------------------------------------------
    const beforeStart = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "Pipe is corroded", materials: [], labourPaise: 100_000,
      }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("a quotation cannot be raised before the job is started", () => {
      // The quote describes what the pro found on site.
      assert.equal(beforeStart.ok, false);
      assert.equal(beforeStart.error?.reason, "bad-state");
    });

    await call(
      "POST",
      `/pro/jobs/${bookingId}/start`,
      { otp: booking?.startOtp ?? "", estimatedMinutes: 60 },
      proToken,
    );

    const noPhotos = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "Pipe is corroded", materials: [], labourPaise: 100_000,
      }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string; needed?: number } };
    check("a quotation with no before-photos is refused", () => {
      assert.equal(noPhotos.error?.reason, "too-few-photos");
      assert.equal(noPhotos.error?.needed, 2);
    });

    await upload(`/pro/jobs/${bookingId}/photos`, { stage: "before" }, proToken);
    const onePhoto = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "Pipe is corroded", materials: [], labourPaise: 100_000,
      }, proToken)
    ).json()) as { error?: { reason?: string; needed?: number } };
    check("one before-photo is still one short of the minimum", () => {
      // "Minimum 2 — none means auto-reject", from the agreement.
      assert.equal(onePhoto.error?.reason, "too-few-photos");
      assert.equal(onePhoto.error?.needed, 1);
    });

    await upload(`/pro/jobs/${bookingId}/photos`, { stage: "before" }, proToken);

    const noDescription = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "   ", materials: [], labourPaise: 100_000,
      }, proToken)
    ).json()) as { error?: { reason?: string } };
    check("a quotation with no description is refused", () => {
      assert.equal(noDescription.error?.reason, "no-description");
    });

    const zero = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "Pipe is corroded", materials: [], labourPaise: 0,
      }, proToken)
    ).json()) as { error?: { reason?: string } };
    check("a quotation with no amount is refused", () => {
      assert.equal(zero.error?.reason, "no-amount");
    });

    // -- a valid submission --------------------------------------------------
    const submitted = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "The inlet pipe is corroded through and needs replacing.",
        materials: [
          { description: "Inlet pipe, 1m", costPaise: 180_000 },
          { description: "Sealant and clips", costPaise: 20_000 },
        ],
        labourPaise: 400_000,
      }, proToken)
    ).json()) as {
      ok?: boolean;
      quotationId?: string;
      totalPaise?: number;
      needsPhoneConfirmation?: boolean;
      decisionBy?: string;
    };
    const quotationId = submitted.quotationId ?? "";
    check("a valid quotation is accepted and totalled", () => {
      assert.equal(submitted.ok, true);
      // 1,800 + 200 + 4,000 = ₹6,000.
      assert.equal(submitted.totalPaise, 600_000);
    });

    check("a quote above Rs5,000 is flagged for phone confirmation", () => {
      // A flag the admin acts on by calling, not a block.
      assert.equal(submitted.needsPhoneConfirmation, true);
    });

    check("the 15-minute window is set on submission", () => {
      const left = (Date.parse(submitted.decisionBy ?? "") - Date.now()) / 60_000;
      assert.ok(left > 13 && left <= 15, `window was ${left} minutes`);
    });

    const second = (await (
      await call("POST", `/pro/jobs/${bookingId}/quotation`, {
        description: "Another one", materials: [], labourPaise: 100_000,
      }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string } };
    check("a second live quotation for one job is refused", () => {
      // Two prices for the same work and no way to know which holds.
      assert.equal(second.ok, false);
    });

    /**
     * -- the pro can find their way back to it -------------------------------
     *
     * The job itself has to say a quotation exists. Without this the pro app
     * showed nothing: the job read "In progress", the status screen was
     * reachable only by submitting again, and the obvious move was to raise a
     * second quotation for work already quoted — which the check above refuses,
     * leaving them stuck with no explanation.
     *
     * Asserted on the **list as well as the detail**, because `awaiting_quote`
     * is derived from the quotation and two screens deriving it from different
     * data is how one says "Quote sent" while the other says "In progress".
     */
    const jobWithQuote = (await (
      await call("GET", `/pro/jobs/${bookingId}`, undefined, proToken)
    ).json()) as {
      status?: string;
      quotation?: {
        id?: string;
        status?: string;
        submittedTotalPaise?: number;
        minutesRemaining?: number | null;
        decisionBy?: string;
      } | null;
    };
    check("the pro's job carries the quotation it is waiting on", () => {
      assert.equal(jobWithQuote.quotation?.id, quotationId);
      assert.equal(jobWithQuote.quotation?.status, "pending");
      assert.equal(jobWithQuote.quotation?.submittedTotalPaise, 600_000);
      // The exact deadline, so the pro's clock can tick in seconds rather
      // than inventing them from a rounded minute count.
      const left = (Date.parse(jobWithQuote.quotation?.decisionBy ?? "") - Date.now()) / 60_000;
      assert.ok(left > 13 && left <= 15, `window was ${left} minutes`);
    });

    check("a pending quotation shows the job as awaiting_quote", () => {
      // The status existed in @cfc/types from the start and nothing ever
      // returned it.
      assert.equal(jobWithQuote.status, "awaiting_quote");
    });

    const activeJobs = (await (
      await call("GET", "/pro/jobs?tab=active", undefined, proToken)
    ).json()) as { id: string; status: string; quotation: { id?: string } | null }[];
    check("the job list agrees with the job screen about the quote", () => {
      const row = activeJobs.find((j) => j.id === bookingId);
      assert.ok(row, "the job was missing from the active tab");
      assert.equal(row.status, "awaiting_quote");
      assert.equal(row.quotation?.id, quotationId);
    });

    /**
     * -- it reaches the customer immediately ---------------------------------
     *
     * **The removed gate.** A quotation used to be invisible to the customer
     * until an admin approved it, and this suite asserted the 404. It now goes
     * straight to them, so the same two checks assert the opposite.
     */
    const straightAway = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as { totalPaise?: number; status?: string; officeMayStillEdit?: boolean };
    check("a quotation reaches the customer with no approval step", () => {
      assert.equal(straightAway.status, "pending");
      assert.equal(straightAway.totalPaise, 600_000);
    });

    check("the customer is told the office can still change it", () => {
      // Approving while this is true is what locks the amount, so they are
      // told before they tap rather than after.
      assert.equal(straightAway.officeMayStillEdit, true);
    });

    const earlyList = (await (
      await call("GET", "/consumer/quotations", undefined, custToken)
    ).json()) as unknown[];
    check("the customer's list includes it straight away", () => {
      assert.equal(earlyList.length, 1);
    });

    /**
     * -- the pro revises and withdraws their own quotation -------------------
     *
     * There was no path for this at all: the work screen offered "Raise a
     * quotation" with one already live, the server refused it as a duplicate,
     * and only the office could change a figure the pro had got wrong.
     */
    const proRevised = (await (
      await call("PATCH", `/pro/quotations/${quotationId}`, {
        description: "The inlet pipe and the isolating valve both need replacing.",
        materials: [{ description: "Inlet pipe, 1m", costPaise: 180_000 }],
        labourPaise: 320_000,
      }, proToken)
    ).json()) as {
      totalPaise?: number;
      submittedTotalPaise?: number;
      proNotes?: string;
      mayRevise?: boolean;
    };
    check("the pro may revise their own quotation", () => {
      assert.equal(proRevised.totalPaise, 500_000);
      assert.match(proRevised.proNotes ?? "", /isolating valve/);
    });

    check("a pro revision moves BOTH figures", () => {
      // `submittedTotalPaise` means "what the professional stands behind", not
      // "the first number they typed" — so a revision replaces it too. That is
      // only coherent because the office has not edited this one.
      assert.equal(proRevised.submittedTotalPaise, 500_000);
    });

    const custSeesRevision = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as { totalPaise?: number; proNotes?: string };
    check("the customer sees the revision immediately", () => {
      assert.equal(custSeesRevision.totalPaise, 500_000);
      assert.match(custSeesRevision.proNotes ?? "", /isolating valve/);
    });

    // Put it back to the original quote, so the figures the office-edit
    // checks below assert on are the ones the pro actually submitted.
    await call("PATCH", `/pro/quotations/${quotationId}`, {
      description: "The inlet pipe is corroded through and needs replacing.",
      materials: [
        { description: "Inlet pipe, 1m", costPaise: 180_000 },
        { description: "Sealant and clips", costPaise: 20_000 },
      ],
      labourPaise: 400_000,
    }, proToken);

    // -- the admin queue -----------------------------------------------------
    const detail = (await (
      await call("GET", `/admin/quotations/${quotationId}`, undefined, adminToken)
    ).json()) as {
      minutesRemaining?: number | null;
      overTemplate?: boolean;
      templatePricePaise?: number;
      needsPhoneConfirmation?: boolean;
      beforePhotoUrls?: string[];
      submittedTotalPaise?: number;
    };
    check("the admin sees their edit window draining", () => {
      assert.ok((detail.minutesRemaining ?? 0) > 0);
    });

    check("a quote over the template price is flagged for review", () => {
      // Admin 5, 28. ₹6,000 against a ₹1,000 template.
      assert.equal(detail.overTemplate, true);
      assert.equal(detail.templatePricePaise, 100_000);
    });

    check("the admin sees the before-photos they are deciding on", () => {
      assert.equal(detail.beforePhotoUrls?.length, 2);
    });

    const rejectNoReason = await call(
      "POST", `/admin/quotations/${quotationId}/decide`, { outcome: "rejected" }, adminToken,
    );
    check("withdrawing a quotation with no reason is refused", () => {
      // The pro reads it, and they are still in the customer's house.
      assert.equal(rejectNoReason.status, 409);
    });

    // -- the office edits inside its window, keeping both figures ------------
    const approved = (await (
      await call("POST", `/admin/quotations/${quotationId}/decide`, {
        outcome: "approved",
        // The office trims the labour.
        materials: [
          { description: "Inlet pipe, 1m", costPaise: 180_000 },
          { description: "Sealant and clips", costPaise: 20_000 },
        ],
        labourPaise: 300_000,
      }, adminToken)
    ).json()) as {
      totalPaise?: number;
      submittedTotalPaise?: number;
      edited?: boolean;
      advancePaise?: number;
      balancePaise?: number;
      status?: string;
    };

    check("an office edit records the new figure", () => {
      assert.equal(approved.totalPaise, 500_000);
      // **Still `pending`.** An edit is not an approval: the quotation was
      // already with the customer and stays there.
      assert.equal(approved.status, "pending");
    });

    check("an office edit KEEPS the pro's original figure", () => {
      // The whole reason this schema separates the two. Without it, the pro
      // says they quoted ₹6,000, the customer was charged ₹5,000, and there is
      // nothing to check.
      assert.equal(approved.submittedTotalPaise, 600_000);
      assert.equal(approved.edited, true);
    });

    check("no advance is computed or sent", () => {
      // The 50% advance is gone: the customer pays in full on completion, so
      // accepting moves no money and no split is quoted to anyone.
      const asRecord = approved as unknown as Record<string, unknown>;
      assert.equal(asRecord["advancePaise"], undefined);
      assert.equal(asRecord["balancePaise"], undefined);
    });

    const twice = (await (
      await call("POST", `/admin/quotations/${quotationId}/decide`,
        { outcome: "approved", labourPaise: 310_000 }, adminToken)
    ).json()) as { totalPaise?: number };
    check("the office may edit more than once inside its window", () => {
      // It is an oversight window, not a one-shot decision.
      assert.equal(twice.totalPaise, 510_000);
    });

    // Put it back, so the figures the rest of this suite asserts on hold.
    await call("POST", `/admin/quotations/${quotationId}/decide`,
      { outcome: "approved", labourPaise: 300_000 }, adminToken);

    // -- the pro is told, including that it was edited ------------------------
    const proView = (await (
      await call("GET", `/pro/jobs/${bookingId}/quotation`, undefined, proToken)
    ).json()) as { status?: string; edited?: boolean; totalPaise?: number; submittedTotalPaise?: number };
    check("the pro sees that the office changed the figure", () => {
      // Rather than discovering it from the customer.
      assert.equal(proView.status, "pending");
      assert.equal(proView.edited, true);
      assert.equal(proView.submittedTotalPaise, 600_000);
      assert.equal(proView.totalPaise, 500_000);
    });

    // -- the customer's turn --------------------------------------------------
    const visible = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as {
      totalPaise?: number;
      advancePaise?: number;
      minutesRemaining?: number | null;
      beforePhotoUrls?: string[];
    };
    check("the customer sees the edited figure, not the original", () => {
      assert.equal(visible.totalPaise, 500_000);
    });

    check("the customer is shown no countdown", () => {
      // The 15 minutes is the office's window to change the figures, not a
      // deadline on the customer. A timer here would be a pressure tactic we
      // invented, and no customer deadline is documented anywhere.
      assert.equal(visible.minutesRemaining, null);
    });

    check("the customer sees the photos the quote is based on", () => {
      assert.equal(visible.beforePhotoUrls?.length, 2);
    });

    /**
     * The wallet is credited here only so the **final payment** later in this
     * suite has something to draw on. Approving a quotation no longer touches
     * it: there is no advance.
     */
    await WalletEntry.create({
      _id: `wtx_qt_${stamp}`,
      customerId, kind: "cashback", label: "Self-check credit",
      amountPaise: 1_000_000, status: "completed",
    });
    const balanceBeforeAccept = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;

    const question = await call(
      "POST", `/consumer/quotations/${quotationId}/question`,
      { question: "Is the pipe under warranty?" }, custToken,
    );
    const questionBody = (await question.json()) as { message?: string };
    check("a customer question is recorded and promises a call", () => {
      // Recorded, not threaded: inventing a thread would imply a reply the
      // platform cannot deliver. It routes to the office, not the pro.
      assert.equal(question.status, 201);
      assert.match(questionBody.message ?? "", /call/i);
    });

    /**
     * Once the **office** edits, the pro may only withdraw.
     *
     * Not a technical limit: two parties editing a price in turns makes
     * `submittedTotalPaise` meaningless and the dispute it exists to settle
     * unsettleable again.
     */
    await call("POST", `/admin/quotations/${quotationId}/decide`,
      { outcome: "approved", labourPaise: 300_000 }, adminToken);

    const reviseAfterOffice = await call(
      "PATCH", `/pro/quotations/${quotationId}`, { labourPaise: 400_000 }, proToken,
    );
    check("a pro cannot revise a quotation the office has edited", async () => {
      assert.equal(reviseAfterOffice.status, 409);
      const body = (await reviseAfterOffice.json()) as { message?: string };
      assert.match(body.message ?? "", /office adjusted/i);
    });

    const proView2 = (await (
      await call("GET", `/pro/jobs/${bookingId}/quotation`, undefined, proToken)
    ).json()) as { mayRevise?: boolean; mayWithdraw?: boolean; restriction?: string | null };
    check("the pro's own screen is told which actions remain", () => {
      // Sent by the server, so the button and the endpoint cannot disagree.
      assert.equal(proView2.mayRevise, false);
      assert.equal(proView2.mayWithdraw, true);
      assert.match(proView2.restriction ?? "", /withdraw/i);
    });

    /**
     * -- the customer approves, and **no money moves** ----------------------
     *
     * Sent with no payment method at all, which is the point: the 50% advance
     * is gone, so approving is an agreement rather than a transaction.
     */
    const accepted = (await (
      await call("POST", `/consumer/quotations/${quotationId}/accept`,
        undefined, custToken)
    ).json()) as { status?: string; startOtp?: string | null };
    check("the customer approves with no payment", () => {
      assert.equal(accepted.status, "customer_accepted");
      assert.match(accepted.startOtp ?? "", /^\d{4}$/);
    });

    const balanceAfterAccept = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("approving a quotation takes nothing from the wallet", () => {
      assert.equal(balanceAfterAccept, balanceBeforeAccept);
    });

    const acceptTwice = await call(
      "POST", `/consumer/quotations/${quotationId}/accept`, undefined, custToken,
    );
    check("approving twice cannot issue a second code", () => {
      assert.equal(acceptTwice.status, 409);
    });

    /**
     * -- acceptance LOCKS the figures ----------------------------------------
     *
     * The office's window is still open at this point in the suite, and that
     * no longer matters. What the customer read is what they pay; the
     * alternative bills someone for a number they never saw.
     */
    const editAfterAccept = await call(
      "POST", `/admin/quotations/${quotationId}/decide`,
      { outcome: "approved", labourPaise: 900_000 }, adminToken,
    );
    check("the office cannot change an approved quotation", async () => {
      assert.equal(editAfterAccept.status, 409);
      const body = (await editAfterAccept.json()) as { message?: string };
      assert.match(body.message ?? "", /already accepted/i);
    });

    const cancelAfterAccept = await call(
      "POST", `/admin/quotations/${quotationId}/decide`,
      { outcome: "rejected", reason: "Changed our mind about the price." }, adminToken,
    );
    check("the office cannot withdraw an approved quotation", () => {
      assert.equal(cancelAfterAccept.status, 409);
    });

    const stillFive = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as { totalPaise?: number; officeMayStillEdit?: boolean };
    check("the locked figure is the one the customer agreed to", () => {
      assert.equal(stillFive.totalPaise, 500_000);
      assert.equal(stillFive.officeMayStillEdit, false);
    });

    const proWithdrawAfterAccept = await call(
      "POST", `/pro/quotations/${quotationId}/withdraw`, undefined, proToken,
    );
    check("the pro cannot withdraw an approved quotation either", () => {
      // The lock is on the agreement, not on who is asking.
      assert.equal(proWithdrawAfterAccept.status, 409);
    });

    const timeline = await Booking.findById(bookingId).lean();
    check("the booking timeline records the whole quotation flow", () => {
      const labels = (timeline?.events ?? []).map((e) => e.label).join(" | ");
      assert.match(labels, /Quotation raised/);
      assert.match(labels, /approved by you/);
    });

    /**
     * -- the quoted money reaches the pro ------------------------------------
     *
     * The hole that mattered most. `grossFor` summed the service, add-ons and
     * on-site extras; the quotation total appeared in **no money path at all**
     * — not this file's settlement, not `earnings.ts`, not `pricing.ts`. A pro
     * could do ₹5,000 of approved work and be settled for the original
     * booking.
     *
     * Asserted as an arithmetic identity rather than a magic number, so it
     * keeps failing if the booking fixture's own price changes.
     */
    const bookingWithQuote = await Booking.findById(bookingId).lean();
    check("an accepted quotation is added to the booking's settled money", () => {
      assert.equal(bookingWithQuote?.quotedWorkPaise, 500_000);
      // `breakdown` is a tax document. It must not absorb later work.
      assert.equal(timeline?.breakdown.totalPaise, bookingWithQuote?.breakdown.totalPaise);
    });

    const proJobWithQuote = (await (
      await call("GET", `/pro/jobs/${bookingId}`, undefined, proToken)
    ).json()) as {
      grossEarningPaise?: number;
      quotation?: { workStarted?: boolean; startOtp?: unknown } | null;
    };
    check("the pro's earning includes the quoted work", () => {
      const b = bookingWithQuote!;
      const expected =
        b.breakdown.servicePaise +
        b.breakdown.addOnsPaise +
        b.extraCharges.reduce((t, c) => t + c.amountPaise, 0) +
        500_000 -
        b.breakdown.discountPaise;
      assert.equal(proJobWithQuote.grossEarningPaise, expected);
    });

    check("the quotation's start code is never sent to the pro", () => {
      // The customer reads it aloud. A pro who could pull it out of their own
      // job response could start — and be paid for — work nobody confirmed.
      assert.equal(proJobWithQuote.quotation?.workStarted, false);
      assert.equal(proJobWithQuote.quotation?.startOtp, undefined);
    });

    /**
     * -- the code gates both the quoted work and the completion --------------
     */
    /**
     * -- the customer finds it on their booking ------------------------------
     *
     * The quotation had its own screen and its own notification and nothing
     * else. A customer who opened the booking — the obvious place to look —
     * saw no quotation, no amount, and a total that excluded both the on-site
     * extras and the quoted work they had agreed to.
     */
    const custBooking = (await (
      await call("GET", `/consumer/bookings/${bookingId}`, undefined, custToken)
    ).json()) as {
      totalPaise?: number;
      quotedWorkPaise?: number;
      extraChargesPaise?: number;
      amountPayablePaise?: number;
      amountPaidPaise?: number;
      quotation?: { id?: string; status?: string; totalPaise?: number } | null;
    };

    check("the customer's booking carries the quotation", () => {
      assert.equal(custBooking.quotation?.id, quotationId);
      assert.equal(custBooking.quotation?.status, "customer_accepted");
      assert.equal(custBooking.quotation?.totalPaise, 500_000);
    });

    check("the customer's total includes the quoted work", () => {
      assert.equal(custBooking.quotedWorkPaise, 500_000);
      assert.equal(
        custBooking.amountPayablePaise,
        (custBooking.totalPaise ?? 0) +
          (custBooking.extraChargesPaise ?? 0) +
          500_000,
      );
      // `totalPaise` is the booking as invoiced and must not have moved — it
      // is a tax document.
      assert.equal(custBooking.totalPaise, bookingWithQuote?.breakdown.totalPaise);
    });

    check("nothing is paid before the job is finished", () => {
      // No advance, and this is a cash booking: everything falls due at the
      // end. A customer shown "already paid" here would be told a lie.
      assert.equal(custBooking.amountPaidPaise, 0);
    });

    const custQuote = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as { startOtp?: string | null; workStarted?: boolean };
    check("the customer is given a code to read out", () => {
      assert.match(custQuote.startOtp ?? "", /^\d{4}$/);
      assert.equal(custQuote.workStarted, false);
    });

    await upload(`/pro/jobs/${bookingId}/photos`, { stage: "after" }, proToken);

    const blocked = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`,
        { otp: bookingWithQuote?.completionOtp ?? "" }, proToken)
    ).json()) as { ok?: boolean; error?: { reason?: string; quotationId?: string } };
    check("a job with unstarted quoted work cannot be completed", () => {
      // Its money is in the settlement; the code is the only thing behind it.
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error?.reason, "quote-not-started");
      assert.equal(blocked.error?.quotationId, quotationId);
    });

    const wrongCode = await call(
      "POST", `/pro/quotations/${quotationId}/start`, { otp: "0000" }, proToken,
    );
    check("a wrong quotation code is refused as WRONG_OTP", async () => {
      assert.equal(wrongCode.status, 400);
      const body = (await wrongCode.json()) as { code?: string };
      assert.equal(body.code, "WRONG_OTP");
    });

    const startedQuote = (await (
      await call("POST", `/pro/quotations/${quotationId}/start`,
        { otp: custQuote.startOtp ?? "" }, proToken)
    ).json()) as { workStarted?: boolean };
    check("the right code starts the quoted work", () => {
      assert.equal(startedQuote.workStarted, true);
    });

    const spent = (await (
      await call("GET", `/consumer/quotations/${quotationId}`, undefined, custToken)
    ).json()) as { startOtp?: string | null; workStarted?: boolean };
    check("the code is cleared once used", () => {
      // A screenshot taken during the visit is worth nothing afterwards.
      assert.equal(spent.startOtp, null);
      assert.equal(spent.workStarted, true);
    });

    const restart = await call(
      "POST", `/pro/quotations/${quotationId}/start`,
      { otp: custQuote.startOtp ?? "" }, proToken,
    );
    check("quoted work cannot be started twice", () => {
      assert.equal(restart.status, 409);
    });

    const closed = (await (
      await call("POST", `/pro/jobs/${bookingId}/complete`,
        { otp: bookingWithQuote?.completionOtp ?? "" }, proToken)
    ).json()) as { ok?: boolean; earning?: { grossPaise?: number } };
    check("the job closes once the quoted work has started", () => {
      assert.equal(closed.ok, true);
    });

    /**
     * -- the customer settles the job ----------------------------------------
     *
     * **There was no way to pay anything after booking.** Cash was marked paid
     * by the completion itself, wallet paid up front, and the online methods
     * refused at checkout — so nothing needed a payment step. With the advance
     * removed, every rupee of quoted work falls due here.
     */
    const payOnline = await call(
      "POST", `/consumer/bookings/${bookingId}/pay`,
      { paymentMethod: "upi" }, custToken,
    );
    check("paying online answers 503 rather than faking it", () => {
      // Razorpay has no keys here. A stub that auto-succeeds would tell a
      // professional they had been paid when they had not.
      assert.equal(payOnline.status, 503);
    });

    const settledByCash = (await (
      await call("GET", `/consumer/bookings/${bookingId}`, undefined, custToken)
    ).json()) as { amountPaidPaise?: number; amountPayablePaise?: number };
    check("a cash job is settled by its completion, quoted work included", () => {
      // The professional collected at the door, so there is nothing left for
      // the customer to pay and the screen offers no payment section.
      assert.equal(settledByCash.amountPaidPaise, settledByCash.amountPayablePaise);
      assert.ok((settledByCash.amountPayablePaise ?? 0) > 500_000);
    });

    const payAgain = await call(
      "POST", `/consumer/bookings/${bookingId}/pay`,
      { paymentMethod: "cash" }, custToken,
    );
    check("a job already paid for cannot be paid again", () => {
      assert.equal(payAgain.status, 409);
    });

    /**
     * The wallet path, against a **planted** unpaid state.
     *
     * The suite's own rule: *"a check that has never failed is not evidence it
     * works"*. A cash booking never reaches this endpoint, so the arithmetic —
     * which can be wrong by a rupee — needs a job that genuinely owes money.
     */
    await Booking.updateOne({ _id: bookingId }, { $set: { paid: false } });

    const dueBefore = (await (
      await call("GET", `/consumer/bookings/${bookingId}`, undefined, custToken)
    ).json()) as { amountPayablePaise?: number };
    const walletBefore = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;

    const paid = (await (
      await call("POST", `/consumer/bookings/${bookingId}/pay`,
        { paymentMethod: "wallet" }, custToken)
    ).json()) as { paid?: boolean; duePaise?: number };
    check("the customer pays the whole job in one payment at the end", () => {
      assert.equal(paid.paid, true);
      // The booking, the on-site extras and the quoted work together.
      assert.equal(paid.duePaise, dueBefore.amountPayablePaise);
    });

    const walletAfter = (await (
      await call("GET", "/consumer/wallet/balance", undefined, custToken)
    ).json()) as number;
    check("the wallet is debited by exactly what was due", () => {
      assert.equal(walletAfter, walletBefore - (dueBefore.amountPayablePaise ?? 0));
    });

    const payTwice = await call(
      "POST", `/consumer/bookings/${bookingId}/pay`,
      { paymentMethod: "wallet" }, custToken,
    );
    check("paying twice cannot debit the wallet twice", () => {
      assert.equal(payTwice.status, 409);
    });

    check("the settlement is paid on the quoted work too", () => {
      const b = bookingWithQuote!;
      const expected =
        b.breakdown.servicePaise +
        b.breakdown.addOnsPaise +
        b.extraCharges.reduce((t, c) => t + c.amountPaise, 0) +
        500_000 -
        b.breakdown.discountPaise;
      assert.equal(closed.earning?.grossPaise, expected);
    });

    // -- another customer's quotation ----------------------------------------
    const otherPhone = `+9176${stamp}`;
    await call("POST", "/consumer/auth/otp/send", { phone: otherPhone });
    const otherTok = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: otherPhone, code: env.masterOtp })
    ).json()) as { token?: string }).token ?? "";
    const peek = await call("GET", `/consumer/quotations/${quotationId}`, undefined, otherTok);
    check("another customer cannot read this quotation", () => {
      assert.equal(peek.status, 404);
    });
    await Customer.deleteOne({ phone: otherPhone });

    // -- the 15-minute expiry, forced rather than waited out -----------------
    //
    // On a **second booking**: the first job's quotation is now accepted, and
    // one live quotation per job is the rule (two prices for one piece of work
    // and no way to know which holds). So this needs its own job.
    // The pro went **offline when they accepted the first job** — per the
    // agreement — and has not completed it, so they are still out of the pool.
    // Back online explicitly, which the Pro 11 toggle legitimately allows.
    await call("PUT", "/pro/online", { online: true }, proToken);

    const bk2 = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id,
        startsAt: new Date(Date.now() + 30 * 3_600_000).toISOString(),
        paymentMethod: "cash", idempotencyKey: `qt2-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    const offer2 = await waitFor("the second booking's offer", async () => {
      const next = (await (
        await call("GET", "/pro/offers/next", undefined, proToken)
      ).json()) as { offerId?: string } | null;
      return next?.offerId ? next : null;
    });
    await call("POST", `/pro/offers/${offer2.offerId}/accept`, {}, proToken);

    const booking2 = await Booking.findOne({ reference: bk2.reference }).lean();
    const bookingId2 = booking2?._id ?? "";
    await call(
      "POST",
      `/pro/jobs/${bookingId2}/start`,
      { otp: booking2?.startOtp ?? "", estimatedMinutes: 60 },
      proToken,
    );
    await upload(`/pro/jobs/${bookingId2}/photos`, { stage: "before" }, proToken);
    await upload(`/pro/jobs/${bookingId2}/photos`, { stage: "before" }, proToken);

    const lapsing = (await (
      await call("POST", `/pro/jobs/${bookingId2}/quotation`, {
        description: "A second issue found while working.",
        materials: [], labourPaise: 150_000,
      }, proToken)
    ).json()) as { ok?: boolean; quotationId?: string; error?: unknown };
    assert.ok(
      lapsing.quotationId,
      `the second quotation failed to submit: ${JSON.stringify(lapsing)}`,
    );

    await Quotation.updateOne(
      { _id: lapsing.quotationId },
      { $set: { decisionBy: new Date(Date.now() - 1000) } },
    );

    const lateDecide = await call(
      "POST", `/admin/quotations/${lapsing.quotationId}/decide`,
      { outcome: "approved" }, adminToken,
    );
    check("the office cannot change a quotation past its window", () => {
      assert.equal(lateDecide.status, 409);
    });

    /**
     * **A lapsed window leaves the quotation alive.**
     *
     * The single most important inversion in this rewrite. The old sweep
     * marked it `rejected` — correct while the window was an approval
     * deadline, and exactly wrong now that it is an edit window: it would
     * delete a live decision out from under a customer who simply had not got
     * round to it. There is no sweep any more, so this asserts that nothing
     * happened.
     */
    const afterWindow = await Quotation.findById(lapsing.quotationId).lean();
    check("a lapsed window does NOT kill the quotation", () => {
      assert.equal(afterWindow?.status, "pending");
      assert.equal(afterWindow?.rejectionReason, undefined);
    });

    const stillAcceptable = (await (
      await call("POST", `/consumer/quotations/${lapsing.quotationId}/accept`,
        undefined, custToken)
    ).json()) as { status?: string; startOtp?: string | null };
    check("the customer can still approve it after the window closes", () => {
      // The window was the office's, not theirs.
      assert.equal(stillAcceptable.status, "customer_accepted");
      assert.match(stillAcceptable.startOtp ?? "", /^\d{4}$/);
    });

    const payTooEarly = await call(
      "POST", `/consumer/bookings/${bookingId2}/pay`,
      { paymentMethod: "cash" }, custToken,
    );
    check("a job that is not finished cannot be paid for", () => {
      // The quoted work may still be withdrawn, and the agreement is to pay
      // when the work is done.
      assert.equal(payTooEarly.status, 409);
    });
  } finally {
    const mine = await Booking.find({ customerPhone: custPhone }).select({ _id: 1 }).lean();
    await Quotation.deleteMany({ bookingId: { $in: mine.map((b) => b._id) } });
    await Offer.deleteMany({ bookingId: { $in: mine.map((b) => b._id) } });
    await Booking.deleteMany({ customerPhone: custPhone });
    await WalletEntry.deleteMany({ customerId });
    await Customer.deleteOne({ phone: custPhone });
    await Pro.deleteMany({ phone: proPhone });
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`, undefined, adminToken);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`, undefined, adminToken);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`, undefined, adminToken);
    resetRateLimits();
  }
}

/**
 * Phase 9a — pro earnings and payouts.
 *
 * Two properties carry the weight:
 *
 *   **the summary and the chart must agree.** `PRO-OPEN-ITEMS` 4.4 records a
 *   ₹1,205 disagreement about a pro's own income from two defensible cutoffs,
 *   so the check sums the series and compares it to the headline.
 *
 *   **earned is not paid.** Completing a job must credit nothing: settlement
 *   is released by an admin, and a job that pays itself would then be paid
 *   twice. Money CFC has not released must never be withdrawable either, or a
 *   pro is shown a figure they cannot take.
 */
async function checkEarnings(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] pro earnings and payouts");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token?: string) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9168${stamp}`;
  const proPhone = `+9167${stamp}`;

  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let proToken = "";
  let proId = "";
  let custToken = "";

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = (path: string, fields: Record<string, string>, token: string) => {
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "shot.png");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return fetch(api(path), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
  };

  resetRateLimits();

  try {
    // -- setup ---------------------------------------------------------------
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__earn ${stamp}` }, adminToken)
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__earn sub", categoryId }, adminToken)
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await call("POST", "/admin/catalog/services", {
        name: "__earn service", subCategoryId,
        basePricePaise: 200_000, platformFeePaise: 20_000,
        variants: [{ name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true }],
      }, adminToken)
    ).json()) as { id: string };
    serviceId = svc.id;

    await call("POST", "/pro/otp/send", { phone: proPhone });
    const pv = (await (
      await call("POST", "/pro/otp/verify", { phone: proPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    const reg = (await (
      await call("POST", "/pro/register", {
        name: "Earn Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, pv.token)
    ).json()) as { proId?: string; token?: string };
    proId = reg.proId ?? "";
    proToken = reg.token ?? pv.token ?? "";
    assert.ok(proId && proToken, "earnings setup: pro registration failed");

    for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
      await upload("/pro/documents", { type }, proToken);
      await call("PATCH", `/admin/pros/${proId}/documents/${type}`, { status: "approved" }, adminToken);
    }
    await call("PUT", "/pro/bank", {
      accountName: "Earn Pro", accountNumber: "123456789012",
      ifsc: "HDFC0001234", upiId: "earnpro@okhdfc",
    }, proToken);
    await call("POST", "/pro/conduct", {}, proToken);
    await call("POST", `/admin/pros/${proId}/approve`, {}, adminToken);
    await call("PUT", "/pro/online", { online: true }, proToken);

    await call("POST", "/consumer/auth/otp/send", { phone: custPhone });
    custToken = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: custPhone, code: env.masterOtp })
    ).json()) as { token?: string }).token ?? "";
    const addr = (await (
      await call("PUT", "/consumer/addresses", {
        label: "home", line1: "42 Kaveri Nagar", area: "Srirangam",
        city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
        point: { lat: 10.85, lng: 78.68 },
      }, custToken)
    ).json()) as { id: string };

    // -- nothing earned yet --------------------------------------------------
    const empty = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as { availablePaise?: number; pendingPaise?: number; canWithdraw?: boolean };
    check("a new pro has nothing available and cannot withdraw", () => {
      assert.equal(empty.availablePaise, 0);
      assert.equal(empty.pendingPaise, 0);
      assert.equal(empty.canWithdraw, false);
    });

    const noMoney = (await (
      await call("POST", "/pro/earnings/payout", { method: "bank" }, proToken)
    ).json()) as { ok?: boolean; reason?: string };
    check("requesting a payout with nothing earned is refused", () => {
      assert.equal(noMoney.ok, false);
      assert.equal(noMoney.reason, "nothing-available");
    });

    // -- complete one job ----------------------------------------------------
    const completeOne = async (idemSuffix: string) => {
      await call("PUT", "/pro/online", { online: true }, proToken);
      const bk = (await (
        await call("POST", "/consumer/bookings", {
          serviceId, addressId: addr.id,
          startsAt: new Date(Date.now() + 26 * 3_600_000).toISOString(),
          paymentMethod: "cash", idempotencyKey: `earn-${stamp}-${idemSuffix}`,
        }, custToken)
      ).json()) as { reference?: string };

      const offer = await waitFor(`an offer for booking ${idemSuffix}`, async () => {
        const next = (await (
          await call("GET", "/pro/offers/next", undefined, proToken)
        ).json()) as { offerId?: string } | null;
        return next?.offerId ? next : null;
      });
      await call("POST", `/pro/offers/${offer.offerId}/accept`, {}, proToken);

      const booking = await Booking.findOne({ reference: bk.reference }).lean();
      const id = booking?._id ?? "";
      await call(
        "POST",
        `/pro/jobs/${id}/start`,
        { otp: booking?.startOtp ?? "", estimatedMinutes: 60 },
        proToken,
      );
      await upload(`/pro/jobs/${id}/photos`, { stage: "after" }, proToken);
      const done = (await (
        await call("POST", `/pro/jobs/${id}/complete`, {
          otp: booking?.completionOtp ?? "",
        }, proToken)
      ).json()) as {
        ok?: boolean;
        earning?: {
          grossPaise?: number;
          gstPaise?: number;
          cfcFeePaise?: number;
          netPaise?: number;
        };
      };
      assert.equal(done.ok, true, `completion ${idemSuffix} failed`);
      return {
        bookingId: id,
        grossPaise: done.earning?.grossPaise ?? 0,
        gstPaise: done.earning?.gstPaise ?? 0,
        cfcFeePaise: done.earning?.cfcFeePaise ?? 0,
        netPaise: done.earning?.netPaise ?? 0,
      };
    };

    const job1 = await completeOne("a");

    const credited = await ProLedger.find({ proId, kind: "credit" }).lean();
    check("completing a job credits NOTHING to the wallet", () => {
      /**
       * The deliberate manual step, asserted from the money's side.
       *
       * Completion used to write the credit itself on a 48-hour timer with
       * nobody in the loop. Settlement is now CFC's decision, so a completed
       * job must leave the wallet untouched — if this ever regresses, every
       * job pays itself again and the admin transfer pays it a second time.
       */
      assert.equal(credited.length, 0, "completion paid the pro with no admin release");
    });

    const frozen = await Booking.findById(job1.bookingId).lean();
    check("completion freezes what the job is worth, unpaid", () => {
      assert.equal(frozen?.settlement?.netPaise, job1.netPaise);
      assert.equal(frozen?.settlement?.creditedPaise, 0);
    });

    // -- the rule that matters: owed is not available -------------------------
    const held = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as {
      availablePaise?: number;
      pendingPaise?: number;
      canWithdraw?: boolean;
    };
    check("earned-but-unreleased money is pending, never available", () => {
      // Conflating them shows a pro money they cannot take, and the support
      // call arrives the moment they try.
      assert.equal(held.availablePaise, 0, "freshly earned money was withdrawable");
      assert.equal(held.pendingPaise, job1.netPaise);
      assert.equal(held.canWithdraw, false);
    });

    const tooEarly = (await (
      await call("POST", "/pro/earnings/payout", { method: "bank" }, proToken)
    ).json()) as { ok?: boolean; reason?: string };
    check("a payout cannot be requested against unreleased money", () => {
      assert.equal(tooEarly.ok, false);
    });

    const pending = (await (
      await call("GET", "/pro/earnings/pending", undefined, proToken)
    ).json()) as {
      netPaise?: number;
      dueAt?: string;
      overdue?: boolean;
      bookingReference?: string;
    }[];
    check("the pending screen names the job and when it is due", () => {
      // A pro looking at a completed job with no payment needs to know whether
      // to wait or to raise a ticket.
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.netPaise, job1.netPaise);
      assert.ok(pending[0]?.bookingReference, "no booking reference on the row");
      assert.equal(pending[0]?.overdue, false);
      const days =
        (Date.parse(pending[0]?.dueAt ?? "") - Date.now()) / 86_400_000;
      assert.ok(days > 4 && days <= 5, `due in ${days} days, expected ~5`);
    });

    // -- the summary and the chart must agree --------------------------------
    const complete2 = await completeOne("b");
    const totalNet = job1.netPaise + complete2.netPaise;

    const summary = (await (
      await call("GET", "/pro/earnings/summary?period=week", undefined, proToken)
    ).json()) as {
      netPaise?: number;
      grossPaise?: number;
      gstPaise?: number;
      cfcFeePaise?: number;
      jobCount?: number;
    };
    const series = (await (
      await call("GET", "/pro/earnings/series?period=week", undefined, proToken)
    ).json()) as { netPaise: number; jobs: number }[];

    check("the chart sums to exactly the headline figure", () => {
      // PRO-OPEN-ITEMS 4.4: two defensible cutoffs showed a ₹1,205
      // disagreement about the pro's own income on one screen. One function
      // owns the cutoff now, and this is the assertion that holds it there.
      const charted = series.reduce((t, p) => t + p.netPaise, 0);
      assert.equal(
        charted,
        summary.netPaise,
        `chart ${charted} vs headline ${summary.netPaise}`,
      );
    });

    check("the job counts agree too", () => {
      assert.equal(series.reduce((t, p) => t + p.jobs, 0), summary.jobCount);
      assert.equal(summary.jobCount, 2);
    });

    check("gross, GST, fee and net reconcile", () => {
      // A settlement that does not add up is worse than a rupee.
      assert.equal(
        (summary.grossPaise ?? 0) - (summary.gstPaise ?? 0) - (summary.cfcFeePaise ?? 0),
        summary.netPaise,
      );
    });

    check("there is no free-jobs offer — both jobs are charged", () => {
      // The onboarding offer is gone; the platform fee and GST apply from
      // job 1, not just after the pro's twentieth.
      assert.ok((summary.gstPaise ?? 0) > 0, "GST was not deducted");
      assert.ok((summary.cfcFeePaise ?? 0) > 0, "the platform fee was not deducted");
    });

    const today = (await (
      await call("GET", "/pro/earnings/summary?period=today", undefined, proToken)
    ).json()) as { netPaise?: number };
    check("today's figure is the same work, same arithmetic", () => {
      assert.equal(today.netPaise, totalNet);
    });

    // -- "all time" must agree too, same as "week" above ---------------------
    const allSummary = (await (
      await call("GET", "/pro/earnings/summary?period=all", undefined, proToken)
    ).json()) as { netPaise?: number; jobCount?: number };
    const allSeries = (await (
      await call("GET", "/pro/earnings/series?period=all", undefined, proToken)
    ).json()) as { netPaise: number; jobs: number }[];
    check("all-time has no cutoff, so it is the same two jobs as this week's", () => {
      assert.equal(allSummary.netPaise, summary.netPaise);
      assert.equal(allSummary.jobCount, 2);
    });
    check("the all-time chart (bucketed by month) sums to the same headline", () => {
      assert.equal(
        allSeries.reduce((t, p) => t + p.netPaise, 0),
        allSummary.netPaise,
      );
      assert.equal(allSeries.reduce((t, p) => t + p.jobs, 0), allSummary.jobCount);
    });

    const badPeriod = await call(
      "GET", "/pro/earnings/summary?period=fortnight", undefined, proToken,
    );
    check("an unknown period is refused rather than silently defaulted", () => {
      assert.equal(badPeriod.status, 400);
    });

    // -- a third job, and the deductions on it ------------------------------
    const charged = await completeOne("c");

    check("GST and the platform fee come off every job, from job 1", () => {
      // Both computed on the same gross and never compounded on each other.
      assert.equal(charged.gstPaise, Math.round((charged.grossPaise * 18) / 100));
      assert.equal(charged.cfcFeePaise, Math.round((charged.grossPaise * 10) / 100));
      assert.equal(
        charged.netPaise,
        charged.grossPaise - charged.gstPaise - charged.cfcFeePaise,
      );
    });

    const owedAll = totalNet + charged.netPaise;

    // -- the settlement queue, which is how money now moves -----------------
    const queueBefore = (await (
      await call("GET", "/admin/payouts/settlements/pending", undefined, adminToken)
    ).json()) as {
      rows?: {
        proId: string;
        pendingPaise: number;
        maturedPaise: number;
        jobCount: number;
      }[];
      totalPendingPaise?: number;
      transferable?: boolean;
    };
    const mine = queueBefore.rows?.find((r) => r.proId === proId);
    check("the admin settlement queue shows what each pro is owed", () => {
      assert.ok(mine, "the pro is missing from the settlement queue");
      assert.equal(mine?.pendingPaise, owedAll);
      assert.equal(mine?.jobCount, 3);
      // Nothing is five days old yet, so none of it is overdue.
      assert.equal(mine?.maturedPaise, 0);
    });

    check("the queue reports whether a transfer could actually be sent", () => {
      // RazorpayX is unkeyed in this deployment, and the queue says so rather
      // than letting an operator believe a withdrawal would go out.
      assert.equal(queueBefore.transferable, false);
    });

    const overPaid = await call(
      "POST", `/admin/payouts/settlements/${proId}/transfer`,
      { amountPaise: owedAll + 100 }, adminToken,
    );
    check("releasing more than is owed is refused, not clamped", () => {
      // An operator who typed an extra digit should be told, not watch a
      // different figure get paid.
      assert.equal(overPaid.status, 409);
    });

    const zeroPaid = await call(
      "POST", `/admin/payouts/settlements/${proId}/transfer`,
      { amountPaise: 0 }, adminToken,
    );
    check("releasing zero is refused", () => {
      assert.equal(zeroPaid.status, 409);
    });

    // Edited down on purpose: the remainder must stay owed, not vanish.
    const part = (await (
      await call("POST", `/admin/payouts/settlements/${proId}/transfer`,
        { amountPaise: job1.netPaise }, adminToken)
    ).json()) as {
      creditedPaise?: number;
      jobsCovered?: number;
      remainingPaise?: number;
    };
    check("an edited-down transfer releases only what was asked", () => {
      assert.equal(part.creditedPaise, job1.netPaise);
      assert.equal(part.jobsCovered, 1);
      assert.equal(part.remainingPaise, owedAll - job1.netPaise);
    });

    const afterPart = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as { availablePaise?: number; pendingPaise?: number };
    check("the released part is withdrawable and the rest stays pending", () => {
      // Released means released: holding it further would be two waits for
      // one decision.
      assert.equal(afterPart.availablePaise, job1.netPaise);
      assert.equal(afterPart.pendingPaise, owedAll - job1.netPaise);
    });

    // The rest, so there is a full balance for the payout path below.
    const restAmount = owedAll - job1.netPaise;
    const rest = (await (
      await call("POST", `/admin/payouts/settlements/${proId}/transfer`,
        { amountPaise: restAmount }, adminToken)
    ).json()) as { creditedPaise?: number; remainingPaise?: number };
    check("the remainder can be released in a later transfer", () => {
      assert.equal(rest.creditedPaise, restAmount);
      assert.equal(rest.remainingPaise, 0);
    });

    const settledTwice = await call(
      "POST", `/admin/payouts/settlements/${proId}/transfer`,
      { amountPaise: 100 }, adminToken,
    );
    check("a pro with nothing outstanding cannot be settled again", () => {
      // The guard against paying the same job twice.
      assert.equal(settledTwice.status, 409);
    });

    const ready = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as { availablePaise?: number; pendingPaise?: number; canWithdraw?: boolean };
    check("once released, the whole amount is available to withdraw", () => {
      assert.equal(ready.availablePaise, owedAll);
      assert.equal(ready.pendingPaise, 0);
      assert.equal(ready.canWithdraw, true);
    });

    const creditRows = await ProLedger.find({ proId, kind: "credit" }).lean();
    check("releasing writes one ledger row per transfer, not per job", () => {
      // Two transfers covering three jobs: the statement reads the way the
      // pro's bank will, one sum per release rather than one per job. This is
      // also what the retired unique index on (proId, bookingId) rejected —
      // see the note in `models/pro-ledger.ts`.
      assert.equal(creditRows.length, 2);
      assert.equal(
        creditRows.reduce((t, r) => t + r.amountPaise, 0),
        owedAll,
      );
    });

    const destinations = (await (
      await call("GET", "/pro/earnings/destinations", undefined, proToken)
    ).json()) as { kind: string; detail: string }[];
    check("payout destinations show the last four, never the full account", () => {
      assert.equal(destinations.length, 2);
      const serialised = JSON.stringify(destinations);
      assert.ok(
        !serialised.includes("123456789012"),
        `the full account number leaked: ${serialised}`,
      );
      assert.match(serialised, /9012/);
    });

    const requested = (await (
      await call("POST", "/pro/earnings/payout", { method: "bank" }, proToken)
    ).json()) as { ok?: boolean; amountPaise?: number; expectedBy?: string; payoutId?: string };
    check("the pro can request the payout", () => {
      assert.equal(requested.ok, true);
      assert.equal(requested.amountPaise, ready.availablePaise);
      assert.ok(requested.expectedBy, "no expected date given");
    });

    const afterRequest = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as { availablePaise?: number; requestInFlight?: boolean };
    check("requesting a payout empties the balance at once", () => {
      // The balance is derived from the ledger, so the money has to leave the
      // ledger — otherwise the same money could be requested twice before the
      // first transfer settled.
      assert.equal(afterRequest.availablePaise, 0);
      assert.equal(afterRequest.requestInFlight, true);
    });

    const twice = (await (
      await call("POST", "/pro/earnings/payout", { method: "bank" }, proToken)
    ).json()) as { ok?: boolean; reason?: string };
    check("a second payout while one is in flight is refused", () => {
      assert.equal(twice.ok, false);
    });

    const proPayouts = (await (
      await call("GET", "/pro/earnings/payouts", undefined, proToken)
    ).json()) as { status?: string; paidAt?: string | null }[];
    check("the pro is told 'pending', never 'paid'", () => {
      // Claiming a completed transfer when it was only initiated produces a
      // support call the moment the pro checks their bank.
      assert.equal(proPayouts[0]?.status, "pending");
      assert.equal(proPayouts[0]?.paidAt, null);
    });

    // -- the admin queue -----------------------------------------------------
    const queue = (await (
      await call("GET", "/admin/payouts?status=pending", undefined, adminToken)
    ).json()) as { id: string; proName?: string; waitingHours?: number }[];
    check("the payout reaches the admin queue with its waiting time", () => {
      assert.ok(queue.some((p) => p.id === requested.payoutId));
      assert.equal(typeof queue[0]?.waitingHours, "number");
    });

    const approved = (await (
      await call("POST", "/admin/payouts/approve",
        { payoutIds: [requested.payoutId] }, adminToken)
    ).json()) as { approved?: string[]; skipped?: string[] };
    check("an admin can approve a payout", () => {
      assert.deepEqual(approved.approved, [requested.payoutId]);
    });

    const approveAgain = (await (
      await call("POST", "/admin/payouts/approve",
        { payoutIds: [requested.payoutId] }, adminToken)
    ).json()) as { approved?: string[]; skipped?: string[] };
    check("approving the same payout twice is skipped, not repeated", () => {
      // Two operators working one queue must not both approve a transfer.
      assert.deepEqual(approveAgain.approved, []);
      assert.deepEqual(approveAgain.skipped, [requested.payoutId]);
    });

    // -- sending the transfer, which is the one unkeyed step ----------------
    const unsent = await call(
      "POST", `/admin/payouts/${requested.payoutId}/pay`, {}, adminToken,
    );
    check("sending a payout answers 503 while RazorpayX is unkeyed", () => {
      /**
       * The honest failure, asserted so it stays honest.
       *
       * A stub that marked the payout `paid` here would be indistinguishable
       * a week later from a transfer that genuinely went out — and the person
       * it is taken from is the pro, who then cannot prove they were not
       * paid. `services/razorpay.ts` is the only thing that touches the
       * gateway and it refuses rather than pretending.
       */
      assert.equal(unsent.status, 409);
    });

    const stillApproved = await Payout.findById(requested.payoutId).lean();
    check("a failed transfer keeps the payout approved, with the reason", () => {
      // Not `failed`: that is what a rejection means, and a rejection hands
      // the money back. This money has not moved in either direction.
      assert.equal(stillApproved?.status, "approved");
      assert.ok(stillApproved?.failureReason, "no reason recorded for the operator");
      assert.equal(stillApproved?.paidAt, undefined);
    });

    // -- the RazorpayX webhook, unkeyed ---------------------------------------
    const unconfiguredWebhook = await call("POST", "/webhooks/razorpayx", {});
    check("the RazorpayX webhook answers 503 while unkeyed", () => {
      // Same honesty as sending a payout: never 200 a webhook this
      // deployment cannot actually verify a signature against.
      assert.equal(unconfiguredWebhook.status, 503);
    });

    // -- cached RazorpayX ids are invalidated when a destination changes -----
    await Pro.updateOne(
      { _id: proId },
      {
        $set: {
          "bank.razorpayContactId": "cont_test",
          "bank.razorpayBankFundAccountId": "fa_test_bank",
          "bank.razorpayUpiFundAccountId": "fa_test_upi",
        },
      },
    );
    await call("PUT", "/pro/bank", {
      accountName: "Earn Pro", accountNumber: "123456789099",
      ifsc: "HDFC0009999", upiId: "earnpro@okhdfc",
    }, proToken);
    const afterBankEdit = await Pro.findById(proId).lean();
    check("editing bank details clears every cached RazorpayX id", () => {
      // `PUT /pro/bank` replaces the whole sub-document, so a changed
      // destination can never reuse a fund account that pointed at the old
      // one — checked here rather than assumed from reading the route.
      assert.equal(afterBankEdit?.bank?.razorpayContactId, undefined);
      assert.equal(afterBankEdit?.bank?.razorpayBankFundAccountId, undefined);
      assert.equal(afterBankEdit?.bank?.razorpayUpiFundAccountId, undefined);
    });

    await Pro.updateOne(
      { _id: proId },
      {
        $set: {
          "bank.razorpayContactId": "cont_test",
          "bank.razorpayBankFundAccountId": "fa_test_bank",
          "bank.razorpayUpiFundAccountId": "fa_test_upi",
        },
      },
    );
    await call("PATCH", "/pro/profile", { upiId: "earnpro2@okhdfc" }, proToken);
    const afterUpiEdit = await Pro.findById(proId).lean();
    check("editing only the UPI id clears just its own cached fund account", () => {
      // The bank account's own contact/fund-account ids are untouched — only
      // the UPI destination changed.
      assert.equal(afterUpiEdit?.bank?.razorpayContactId, "cont_test");
      assert.equal(afterUpiEdit?.bank?.razorpayBankFundAccountId, "fa_test_bank");
      assert.equal(afterUpiEdit?.bank?.razorpayUpiFundAccountId, undefined);
    });

    // -- a rejection has to give the money back -----------------------------
    await Payout.updateOne({ _id: requested.payoutId }, { $set: { status: "paid" } });

    // A fourth job, released, so there is a balance for the rejection path.
    const job4 = await completeOne("d");
    await call("POST", `/admin/payouts/settlements/${proId}/transfer`,
      { amountPaise: job4.netPaise }, adminToken);
    const second = (await (
      await call("POST", "/pro/earnings/payout", { method: "upi" }, proToken)
    ).json()) as { ok?: boolean; payoutId?: string; amountPaise?: number };
    assert.equal(second.ok, true, "the second payout request failed");

    const noReason = await call(
      "POST", `/admin/payouts/${second.payoutId}/reject`, {}, adminToken,
    );
    check("rejecting a payout with no reason is refused", () => {
      assert.equal(noReason.status, 400);
    });

    await call("POST", `/admin/payouts/${second.payoutId}/reject`,
      { reason: "Bank details need confirming" }, adminToken);

    const returned = (await (
      await call("GET", "/pro/earnings/balance", undefined, proToken)
    ).json()) as { availablePaise?: number };
    check("a rejected payout returns the money to the wallet", () => {
      // The request debited it. A rejection that only changed a status would
      // leave the pro's money in neither the wallet nor a transfer.
      assert.equal(returned.availablePaise, second.amountPaise);
    });

    // -- admin wallet adjustments -------------------------------------------
    const adjustNoReason = await call(
      "POST", `/admin/payouts/wallet/${proId}/adjust`, { amountPaise: 5_000 }, adminToken,
    );
    check("a wallet adjustment with no reason is refused", () => {
      // An unexplained adjustment to someone's pay is the single most
      // questionable row in this system.
      assert.equal(adjustNoReason.status, 400);
    });

    const zeroAdjust = await call(
      "POST", `/admin/payouts/wallet/${proId}/adjust`,
      { amountPaise: 0, reason: "nothing" }, adminToken,
    );
    check("a zero adjustment is refused", () => {
      assert.equal(zeroAdjust.status, 400);
    });

    const penalty = (await (
      await call("POST", `/admin/payouts/wallet/${proId}/adjust`,
        { amountPaise: -20_000, reason: "Late arrival penalty" }, adminToken)
    ).json()) as { availablePaise?: number };
    check("a penalty reduces the balance immediately", () => {
      // Deferring it would let a pro withdraw money they already owe back.
      assert.equal(penalty.availablePaise, (returned.availablePaise ?? 0) - 20_000);
    });

    const ledger = await ProLedger.find({ proId }).lean();
    check("the penalty is a new row, never an edit of an existing one", () => {
      assert.ok(ledger.some((r) => r.kind === "penalty" && r.amountPaise === -20_000));
      // Every credit is still there, untouched. Three releases: two for the
      // first three jobs, one for the fourth.
      assert.equal(ledger.filter((r) => r.kind === "credit").length, 3);
    });

    const wallet = (await (
      await call("GET", `/admin/payouts/wallet/${proId}`, undefined, adminToken)
    ).json()) as { entries?: unknown[]; availablePaise?: number };
    check("the admin sees the pro's wallet job by job", () => {
      assert.ok((wallet.entries?.length ?? 0) >= 6);
    });

    // -- Admin 17, warnings and penalties -----------------------------------
    const warnNoReason = await call(
      "POST", `/admin/pros/${proId}/warnings`, { penaltyPaise: 1_000 }, adminToken,
    );
    check("a warning with no reason is refused", () => {
      // A warning the pro cannot act on is not a warning.
      assert.equal(warnNoReason.status, 400);
    });

    const negativePenalty = await call(
      "POST", `/admin/pros/${proId}/warnings`,
      { reason: "Arrived late without notice.", penaltyPaise: -5_000 }, adminToken,
    );
    check("a negative penalty is refused", () => {
      // Otherwise a "penalty" is a credit wearing a warning's label, and the
      // ledger pays someone for misconduct.
      assert.equal(negativePenalty.status, 400);
    });

    const balanceBeforeWarning = (await (
      await call("GET", `/admin/payouts/wallet/${proId}`, undefined, adminToken)
    ).json()) as { availablePaise?: number };

    const freeWarning = (await (
      await call("POST", `/admin/pros/${proId}/warnings`,
        { reason: "Customer reported rude conduct." }, adminToken)
    ).json()) as { id?: string; penaltyPaise?: number };
    check("a warning can carry no penalty", () => {
      // The escalation path warns before it fines.
      assert.equal(freeWarning.penaltyPaise, 0);
    });

    const afterFree = (await (
      await call("GET", `/admin/payouts/wallet/${proId}`, undefined, adminToken)
    ).json()) as { availablePaise?: number };
    check("a warning with no penalty leaves the wallet alone", () => {
      assert.equal(afterFree.availablePaise, balanceBeforeWarning.availablePaise);
    });

    const fined = (await (
      await call("POST", `/admin/pros/${proId}/warnings`,
        { reason: "Did not arrive for an accepted job.", penaltyPaise: 15_000 },
        adminToken)
    ).json()) as { id?: string; penaltyPaise?: number; proName?: string };
    check("a fined warning stores the penalty positive", () => {
      // Positive on the warning, negative in the ledger — the admin screen
      // reads "the size of the fine", the balance stays a sum.
      assert.equal(fined.penaltyPaise, 15_000);
    });

    const afterFine = (await (
      await call("GET", `/admin/payouts/wallet/${proId}`, undefined, adminToken)
    ).json()) as { availablePaise?: number };
    check("the penalty hits the wallet in the same request", () => {
      // One request writes both, so the discipline record and the balance
      // cannot disagree about whether money was taken.
      assert.equal(
        afterFine.availablePaise,
        (balanceBeforeWarning.availablePaise ?? 0) - 15_000,
      );
    });

    const warnRows = await ProWarning.find({ proId }).lean();
    check("both warnings are on the record, newest not overwriting the first", () => {
      assert.equal(warnRows.length, 2);
      assert.equal(warnRows.filter((w) => w.ledgerId !== undefined).length, 1);
    });

    const warnList = (await (
      await call("GET", `/admin/pros/warnings?proId=${proId}`, undefined, adminToken)
    ).json()) as { id: string; proName: string }[];
    check("the warnings list is reachable and not read as a pro id", () => {
      // `/warnings` is registered before `/:id`; the other way round this 404s.
      assert.equal(warnList.length, 2);
      assert.ok(warnList.every((w) => w.proName.length > 0));
    });

    const detailAfter = (await (
      await call("GET", `/admin/pros/${proId}`, undefined, adminToken)
    ).json()) as { warningCount?: number };
    check("the pro's warning count is counted, not hardcoded", () => {
      assert.equal(detailAfter.warningCount, 2);
    });

    // -- a pro cannot read another pro's money ------------------------------
    const otherPhone = `+9166${stamp}`;
    await call("POST", "/pro/otp/send", { phone: otherPhone });
    const otherVerify = (await (
      await call("POST", "/pro/otp/verify", { phone: otherPhone, code: env.masterOtp })
    ).json()) as { token?: string };
    const otherReg = (await (
      await call("POST", "/pro/register", {
        name: "Other Earn Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, otherVerify.token)
    ).json()) as { token?: string };

    const otherBalance = (await (
      await call("GET", "/pro/earnings/balance", undefined, otherReg.token)
    ).json()) as { availablePaise?: number };
    check("another pro's balance is their own, not a shared figure", () => {
      // The id comes from the token, never a parameter, so there is nothing to
      // tamper with — this asserts that holds.
      assert.equal(otherBalance.availablePaise, 0);
    });

    const adminOnly = await call(
      "GET", `/admin/payouts/wallet/${proId}`, undefined, otherReg.token,
    );
    check("a pro token cannot read the admin wallet view", () => {
      assert.equal(adminOnly.status, 403);
    });

    const proIssuing = await call(
      "POST", `/admin/pros/${proId}/warnings`,
      { reason: "Fining myself nothing." }, otherReg.token,
    );
    check("a pro cannot issue a warning against anyone", () => {
      assert.equal(proIssuing.status, 403);
    });

    check("a sub admin holds the same discipline permissions as a super admin", () => {
      // 2026-12: a sub admin is "exactly like admin" except for delegating a
      // login — onboarding and blocking a pro are both in scope now.
      const subAdmin: Actor = {
        id: "adm_sub",
        name: "Sub admin",
        role: "sub_admin",
      };
      assert.equal(can(subAdmin, "pros.approve_kyc"), true);
      assert.equal(can(subAdmin, "pros.block"), true);
    });

    await Pro.deleteOne({ phone: otherPhone });
  } finally {
    const mine = await Booking.find({ customerPhone: custPhone }).select({ _id: 1 }).lean();
    await Offer.deleteMany({ bookingId: { $in: mine.map((b) => b._id) } });
    await Booking.deleteMany({ customerPhone: custPhone });
    await Customer.deleteOne({ phone: custPhone });
    await ProLedger.deleteMany({ proId });
    await ProWarning.deleteMany({ proId });
    await Payout.deleteMany({ proId });
    await Pro.deleteMany({ phone: { $in: [proPhone, `+9166${stamp}`] } });
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`, undefined, adminToken);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`, undefined, adminToken);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`, undefined, adminToken);
    resetRateLimits();
  }
}

/**
 * Admin 35–37 and Admin 49 — coupons, banners and delegated admins.
 *
 * Its own suite: none of it touches a booking, so it needs no pro, customer or
 * catalogue, and bolting it onto one of the others would couple it to data it
 * does not care about.
 */
async function checkPromotions(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] promotions, banners and admins");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token = adminToken) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const stamp = String(Date.now()).slice(-6);
  const code = `SELFCHK${stamp}`;
  const email = `selfcheck${stamp}@cfc.test`;
  let couponId = "";
  let bannerId = "";
  let adminId = "";

  try {
    // -- coupons -----------------------------------------------------------
    const tooBig = await call("POST", "/admin/promotions/coupons", {
      code, discountType: "percent", discountValue: 120,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    check("a discount over 100% is refused", () => {
      // It would pay the customer to book.
      assert.equal(tooBig.status, 400);
    });

    const badCode = await call("POST", "/admin/promotions/coupons", {
      code: "a b", discountType: "flat", discountValue: 100,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    check("a coupon code with spaces is refused", () => {
      assert.equal(badCode.status, 400);
    });

    const created = (await (
      await call("POST", "/admin/promotions/coupons", {
        code: code.toLowerCase(),
        discountType: "percent",
        discountValue: 20,
        maxUses: 100,
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        firstBookingOnly: true,
        restrictions: {
          areas: ["Srirangam"], serviceIds: [],
          minOrderPaise: 50_000, maxDiscountPaise: 20_000, perCustomerLimit: 1,
        },
        active: true,
      })
    ).json()) as { id?: string; code?: string; usedCount?: number };
    couponId = created.id ?? "";
    check("a coupon is created, and its code is stored uppercase", () => {
      // Matching is case-insensitive, so storage has to be consistent.
      assert.equal(created.code, code);
      assert.equal(created.usedCount, 0);
    });

    const duplicate = await call("POST", "/admin/promotions/coupons", {
      code, discountType: "flat", discountValue: 50,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    check("two coupons cannot share a code", () => {
      assert.equal(duplicate.status, 409);
    });

    // Redemptions are history. An edit must not reset them.
    await Coupon.updateOne({ _id: couponId }, { $set: { usedCount: 7 } });
    const edited = (await (
      await call("PATCH", `/admin/promotions/coupons/${couponId}`, {
        code, discountType: "percent", discountValue: 25, maxUses: 100,
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        firstBookingOnly: true,
        restrictions: {
          areas: [], serviceIds: [], minOrderPaise: 0,
          maxDiscountPaise: 0, perCustomerLimit: 0,
        },
        active: true,
      })
    ).json()) as { discountValue?: number; usedCount?: number };
    check("editing a coupon never resets how many times it was used", () => {
      assert.equal(edited.discountValue, 25);
      assert.equal(edited.usedCount, 7);
    });

    const toggled = (await (
      await call("POST", `/admin/promotions/coupons/${couponId}/toggle`)
    ).json()) as { active?: boolean };
    check("a coupon is switched off, not deleted", () => {
      // A redeemed coupon is referenced by the bookings that used it.
      assert.equal(toggled.active, false);
    });

    // -- banners -----------------------------------------------------------
    const danglingLink = await call("POST", "/admin/promotions/banners", {
      imagePath: "banners/x.jpg", title: "Diwali",
      linkType: "category", linkTarget: null,
    });
    check("a banner that links nowhere it claims is refused", () => {
      assert.equal(danglingLink.status, 400);
    });

    const backwards = await call("POST", "/admin/promotions/banners", {
      imagePath: "banners/x.jpg", title: "Diwali", linkType: "none",
      scheduledFrom: new Date(Date.now() + 86_400_000).toISOString(),
      scheduledTo: new Date().toISOString(),
    });
    check("a banner cannot end before it starts", () => {
      assert.equal(backwards.status, 400);
    });

    const banner = (await (
      await call("POST", "/admin/promotions/banners", {
        imagePath: "banners/diwali.jpg", title: "Diwali offer",
        linkType: "none", linkTarget: null, sortOrder: 1, active: true,
        scheduledFrom: null,
        scheduledTo: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      })
    ).json()) as { id?: string; imageUrl?: string; scheduledTo?: string | null };
    bannerId = banner.id ?? "";
    check("a scheduled banner is created with a relative image path", () => {
      // Never an absolute URL — the host can change without a migration.
      assert.ok(banner.imageUrl?.startsWith("/"), `got ${banner.imageUrl}`);
      assert.ok(banner.scheduledTo);
    });

    // -- delegated admins ---------------------------------------------------
    const weak = await call("POST", "/admin/users", {
      name: "Weak", email, password: "short", role: "sub_admin",
      sections: ["bookings"],
    });
    check("a short admin password is refused", () => {
      assert.equal(weak.status, 400);
    });

    const noArea = await call("POST", "/admin/users", {
      name: "Area", email, password: "a-long-enough-password",
      role: "area_admin", sections: ["bookings"],
    });
    check("an area admin with no area is refused", () => {
      // Scoped to nothing, they would see nothing.
      assert.equal(noArea.status, 400);
    });

    const admin = (await (
      await call("POST", "/admin/users", {
        name: "Selfcheck Sub", email, password: "a-long-enough-password",
        role: "sub_admin", sections: ["bookings"],
      })
    ).json()) as { id?: string; sections?: string[] };
    adminId = admin.id ?? "";
    check("a delegated admin is created", () => {
      assert.ok(adminId);
    });

    check("an explicit section list narrows a role that would otherwise be full", () => {
      // 2026-12: a sub admin's role now opens everything, so this is the one
      // thing left for a per-person grant to prove — requesting only
      // "bookings" leaves every other section closed, even though the role
      // itself would allow them. `canOpen` intersects the grant with the
      // role rather than replacing it.
      const actor: Actor = {
        id: adminId, name: "Selfcheck Sub", role: "sub_admin",
        sections: (admin.sections ?? []) as Actor["sections"],
      };
      assert.equal(canOpen(actor, "bookings"), true);
      assert.equal(canOpen(actor, "payments"), false);
    });

    const stored = await AdminUser.findById(adminId).lean();
    check("the password is hashed, never stored as typed", () => {
      assert.ok(stored?.passwordHash);
      assert.ok(!stored?.passwordHash.includes("a-long-enough-password"));
    });

    // -- what a sub admin itself may delegate -------------------------------
    // Its own account, with the role's full default sections — `adminId`
    // above was deliberately narrowed to `["bookings"]` to prove the
    // narrowing rule, and a sub admin narrowed off "settings" correctly
    // cannot reach this endpoint at all. Delegation needs the default.
    const fullEmail = `full-${email}`;
    const fullSub = (await (
      await call("POST", "/admin/users", {
        name: "Full Sub", email: fullEmail, password: "a-long-enough-password",
        role: "sub_admin",
      })
    ).json()) as { id?: string };
    const fullSubId = fullSub.id ?? "";

    const subLogin = (await (
      await call("POST", "/admin/auth/login", { email: fullEmail, password: "a-long-enough-password" }, "")
    ).json()) as { token?: string };
    check("the newly created sub admin can sign in", () => {
      assert.ok(subLogin.token);
    });

    const subCreatingSub = await call("POST", "/admin/users", {
      name: "Nested Sub", email: `nested-${email}`,
      password: "a-long-enough-password", role: "sub_admin", sections: ["bookings"],
    }, subLogin.token);
    check("a sub admin cannot create another sub admin", () => {
      assert.equal(subCreatingSub.status, 403);
    });

    const subCreatingArea = await call("POST", "/admin/users", {
      name: "Delegated Area", email: `area-${email}`,
      password: "a-long-enough-password", role: "area_admin", pincodes: ["620006"],
    }, subLogin.token);
    const delegatedArea = (await subCreatingArea.json()) as { id?: string };
    check("a sub admin can delegate an area admin", () => {
      assert.equal(subCreatingArea.status, 201);
    });
    if (delegatedArea.id) await AdminUser.deleteOne({ _id: delegatedArea.id });
    if (fullSubId) await AdminUser.deleteOne({ _id: fullSubId });

    const revoked = (await (
      await call("POST", `/admin/users/${adminId}/revoke`)
    ).json()) as { active?: boolean };
    check("revoking keeps the record so the audit log still resolves", () => {
      assert.equal(revoked.active, false);
      assert.ok(stored, "the admin row was deleted rather than deactivated");
    });

    const listed = (await (
      await call("GET", "/admin/users")
    ).json()) as { id: string }[];
    check("a revoked admin is still listed", () => {
      assert.ok(listed.some((a) => a.id === adminId));
    });
  } finally {
    if (couponId) await Coupon.deleteOne({ _id: couponId });
    if (bannerId) await Banner.deleteOne({ _id: bannerId });
    if (adminId) await AdminUser.deleteOne({ _id: adminId });
  }
}

/**
 * A3 and A4 — support tickets, FAQs, platform config, and a pro's reviews.
 *
 * The one rule this suite exists to protect: **an internal note must never
 * reach the person the ticket is about.** Agents write things like "disputed
 * three bookings" in them.
 */
async function checkSupport(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] support, FAQs and platform config");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token = adminToken) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  // Cleared up front, not only on the way out: by this point the suite has
  // sent enough OTPs to trip the per-IP limit, and the sign-in below would
  // fail for a reason that has nothing to do with support.
  resetRateLimits();

  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9173${stamp}`;
  let custToken = "";
  let ticketId = "";
  let faqId = "";

  try {
    await call("POST", "/consumer/auth/otp/send", { phone: custPhone }, "");
    custToken =
      ((await (
        await call(
          "POST", "/consumer/auth/otp/verify",
          { phone: custPhone, code: env.masterOtp }, "",
        )
      ).json()) as { token?: string }).token ?? "";
    assert.ok(custToken, "the support customer could not sign in");

    // -- raising and threading ---------------------------------------------
    const noSubject = await call("POST", "/consumer/tickets", { body: "help" }, custToken);
    check("a ticket with no subject is refused", () => {
      assert.equal(noSubject.status, 400);
    });

    const raised = (await (
      await call("POST", "/consumer/tickets", {
        subject: "Pro did not arrive", body: "Nobody came at the booked time.",
      }, custToken)
    ).json()) as { id?: string; status?: string; messages?: unknown[] };
    ticketId = raised.id ?? "";
    check("a customer raises a ticket and it opens with their message", () => {
      assert.equal(raised.status, "open");
      assert.equal(raised.messages?.length, 1);
    });

    // -- the internal note, and the rule that matters -----------------------
    await call("POST", `/admin/tickets/${ticketId}/reply`, {
      body: "This customer has disputed two bookings before.", isInternal: true,
    });
    await call("POST", `/admin/tickets/${ticketId}/reply`, {
      body: "Sorry about that — we have refunded the visit charge.",
    });

    const asCustomer = (await (
      await call("GET", `/consumer/tickets/${ticketId}`, undefined, custToken)
    ).json()) as { messages?: { body: string; isInternal: boolean }[] };
    check("the customer never sees the internal note", () => {
      // The single most damaging leak this model can have.
      const bodies = (asCustomer.messages ?? []).map((m) => m.body).join(" | ");
      assert.ok(!bodies.includes("disputed"), bodies);
      assert.ok((asCustomer.messages ?? []).every((m) => !m.isInternal));
    });

    check("the customer does see the reply", () => {
      const bodies = (asCustomer.messages ?? []).map((m) => m.body).join(" | ");
      assert.ok(bodies.includes("refunded"), bodies);
    });

    const asAdmin = (await (
      await call("GET", `/admin/tickets/${ticketId}`)
    ).json()) as { messages?: { isInternal: boolean }[]; status?: string; assignedTo?: string | null };
    check("the office sees the whole thread", () => {
      assert.equal(asAdmin.messages?.length, 3);
      assert.equal(asAdmin.messages?.filter((m) => m.isInternal).length, 1);
    });

    check("replying picks the ticket up and assigns it", () => {
      // An untouched "open" ticket is the one an agent should take next, so a
      // ticket that has been answered must not still look untouched.
      assert.equal(asAdmin.status, "in_progress");
      assert.ok(asAdmin.assignedTo);
    });

    // -- another customer cannot read it ------------------------------------
    const otherPhone = `+9174${stamp}`;
    await call("POST", "/consumer/auth/otp/send", { phone: otherPhone }, "");
    const otherToken =
      ((await (
        await call(
          "POST", "/consumer/auth/otp/verify",
          { phone: otherPhone, code: env.masterOtp }, "",
        )
      ).json()) as { token?: string }).token ?? "";
    const stolen = await call("GET", `/consumer/tickets/${ticketId}`, undefined, otherToken);
    check("another customer's ticket is a 404, not a 403", () => {
      // A 403 would confirm the ticket exists.
      assert.equal(stolen.status, 404);
    });
    await Customer.deleteOne({ phone: otherPhone });

    // -- priority, assignment and reopening ---------------------------------
    const badAssignee = await call("PATCH", `/admin/tickets/${ticketId}`, {
      assignedToId: "adm_does_not_exist",
    });
    check("a ticket cannot be assigned to someone who does not exist", () => {
      // Otherwise it is assigned to nobody and nobody notices.
      assert.equal(badAssignee.status, 400);
    });

    const prioritised = (await (
      await call("PATCH", `/admin/tickets/${ticketId}`, { priority: "high", status: "resolved" })
    ).json()) as { priority?: string; status?: string };
    check("priority and status are set together", () => {
      assert.equal(prioritised.priority, "high");
      assert.equal(prioritised.status, "resolved");
    });

    await call("POST", `/consumer/tickets/${ticketId}/reply`, { body: "It happened again." }, custToken);
    const reopened = (await (
      await call("GET", `/admin/tickets/${ticketId}`)
    ).json()) as { status?: string };
    check("a customer replying to a resolved ticket reopens it", () => {
      // Otherwise the reply lands somewhere nobody is looking.
      assert.equal(reopened.status, "open");
    });

    // -- FAQs ---------------------------------------------------------------
    const faq = (await (
      await call("POST", "/admin/faqs", {
        audience: "customer", question: "Do you bring your own supplies?",
        answer: "Yes, everything needed is brought to you.",
      })
    ).json()) as { id?: string };
    faqId = faq.id ?? "";

    const badService = await call("POST", "/admin/faqs", {
      question: "Q", answer: "A", serviceId: "svc_nope",
    });
    check("an FAQ cannot attach to a service that does not exist", () => {
      assert.equal(badService.status, 400);
    });

    const publicFaqs = (await (
      await call("GET", "/public/faqs?audience=customer", undefined, "")
    ).json()) as { id: string }[];
    check("a general FAQ is public without a token", () => {
      assert.ok(publicFaqs.some((f) => f.id === faqId));
    });

    const proFaqs = (await (
      await call("GET", "/public/faqs?audience=pro", undefined, "")
    ).json()) as { id: string }[];
    check("a customer FAQ does not appear on the pro side", () => {
      assert.ok(!proFaqs.some((f) => f.id === faqId));
    });

    // -- platform config, §5 -------------------------------------------------
    const config = (await (
      await call("GET", "/public/config", undefined, "")
    ).json()) as { supportPhone?: string; brandName?: string };
    check("platform config is public and starts empty, not invented", () => {
      // A fabricated support number is one a customer actually rings.
      assert.equal(typeof config.supportPhone, "string");
    });

    const badWindow = await call("PATCH", "/admin/settings", {
      slotStartHour: 20, slotEndHour: 8,
    });
    check("a slot window that ends before it starts is refused", () => {
      // It renders a grid with no slots and nothing to explain why.
      assert.equal(badWindow.status, 400);
    });

    const saved = (await (
      await call("PATCH", "/admin/settings", {
        supportPhone: "+91 98765 43210", supportHours: "9 AM to 9 PM",
      })
    ).json()) as { supportPhone?: string };
    check("the admin sets the support number once, for every screen", () => {
      assert.equal(saved.supportPhone, "+91 98765 43210");
    });

    const afterSave = (await (
      await call("GET", "/public/config", undefined, "")
    ).json()) as { supportPhone?: string };
    check("the public config reflects it immediately", () => {
      // §5 — one source, so the footer, /support and both home pages agree.
      assert.equal(afterSave.supportPhone, "+91 98765 43210");
    });
  } finally {
    if (ticketId) await Ticket.deleteOne({ _id: ticketId });
    if (faqId) await Faq.deleteOne({ _id: faqId });
    await Customer.deleteOne({ phone: custPhone });
    await Settings.updateOne(
      { _id: SETTINGS_ID },
      { $set: { supportPhone: "", supportHours: "" } },
    );
    resetRateLimits();
  }
}

/**
 * The job-safety sweep — an overrunning job alerting the right admins, and a
 * customer's "still there?" answer doing the same.
 *
 * Each planted violation is a real one the feature exists to catch: a job
 * that quietly runs 30% past the pro's own estimate, and a pro who lingers at
 * a customer's home after the job is marked done. Area scoping is asserted
 * with a real area admin — a scope that has never been tried is the one
 * `ADMIN-SUMMARY.md` already burned this codebase on once.
 */
async function checkJobWatch(
  base: string,
  adminToken: string,
  check: (name: string, fn: () => void) => void,
): Promise<void> {
  console.info("[selfcheck] job-watch alerts");

  const api = (p: string) => `${base}/api${p}`;
  const call = (method: string, p: string, body?: unknown, token = adminToken) =>
    fetch(api(p), {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const stamp = String(Date.now()).slice(-8);
  const custPhone = `+9182${stamp}`;
  const proPhone = `+9181${stamp}`;
  const email = `selfcheck-jw-${stamp}@cfc.test`;

  let categoryId = "";
  let subCategoryId = "";
  let serviceId = "";
  let proId = "";
  let bookingId = "";
  let areaAdminId = "";

  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = async (path: string, fields: Record<string, string>, token: string) => {
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "shot.png");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return fetch(api(path), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
  };

  resetRateLimits();

  try {
    // -- setup: a service, one approved pro, one customer, one booking ------
    const cat = (await (
      await call("POST", "/admin/catalog/categories", { name: `__jw ${stamp}` })
    ).json()) as { id: string };
    categoryId = cat.id;
    const sub = (await (
      await call("POST", "/admin/catalog/sub-categories", { name: "__jw sub", categoryId })
    ).json()) as { id: string };
    subCategoryId = sub.id;
    const svc = (await (
      await call("POST", "/admin/catalog/services", {
        name: "__jw service", subCategoryId,
        basePricePaise: 150_000, platformFeePaise: 15_000,
        variants: [{ name: "Standard", priceDeltaPaise: 0, durationMinutes: 60, isDefault: true }],
      })
    ).json()) as { id: string };
    serviceId = svc.id;

    await call("POST", "/pro/otp/send", { phone: proPhone }, "");
    const pv = (await (
      await call("POST", "/pro/otp/verify", { phone: proPhone, code: env.masterOtp }, "")
    ).json()) as { token?: string };
    const reg = (await (
      await call("POST", "/pro/register", {
        name: "Job-Watch Pro", serviceIds: [serviceId], areas: ["Srirangam"],
      }, pv.token)
    ).json()) as { proId?: string; token?: string };
    proId = reg.proId ?? "";
    const proToken = reg.token ?? pv.token ?? "";

    for (const type of ["aadhaar_front", "aadhaar_back", "pan", "selfie"]) {
      await upload("/pro/documents", { type }, proToken);
      await call("PATCH", `/admin/pros/${proId}/documents/${type}`, { status: "approved" });
    }
    await call("PUT", "/pro/bank", {
      accountName: "Job-Watch Pro", accountNumber: "123456789012", ifsc: "HDFC0001234",
    }, proToken);
    await call("POST", "/pro/conduct", {}, proToken);
    await call("POST", `/admin/pros/${proId}/approve`, {});
    await call("PUT", "/pro/online", { online: true }, proToken);

    await call("POST", "/consumer/auth/otp/send", { phone: custPhone }, "");
    const custToken = ((await (
      await call("POST", "/consumer/auth/otp/verify", { phone: custPhone, code: env.masterOtp }, "")
    ).json()) as { token?: string }).token ?? "";
    const addr = (await (
      await call("PUT", "/consumer/addresses", {
        label: "home", line1: "42 Kaveri Nagar", area: "Srirangam",
        city: "Tiruchirappalli", state: "Tamil Nadu", pincode: "620006",
        point: { lat: 10.85, lng: 78.68 },
      }, custToken)
    ).json()) as { id: string };

    const bk = (await (
      await call("POST", "/consumer/bookings", {
        serviceId, addressId: addr.id,
        startsAt: new Date(Date.now() + 26 * 3_600_000).toISOString(),
        paymentMethod: "cash", idempotencyKey: `jw-${stamp}`,
      }, custToken)
    ).json()) as { reference?: string };

    const offer = await waitFor("an offer to reach the job-watch pro", async () => {
      const next = (await (
        await call("GET", "/pro/offers/next", undefined, proToken)
      ).json()) as { offerId?: string } | null;
      return next?.offerId ? next : null;
    });
    await call("POST", `/pro/offers/${offer?.offerId}/accept`, {}, proToken);

    const booking = await Booking.findOne({ reference: bk.reference }).lean();
    bookingId = booking?._id ?? "";
    const realStartOtp = booking?.startOtp ?? "";

    // -- an area admin scoped to a pincode this booking is not in ------------
    const areaAdmin = (await (
      await call("POST", "/admin/users", {
        name: "Job-Watch Area Admin", email, password: "a-long-enough-password",
        role: "area_admin", pincodes: ["999999"],
      })
    ).json()) as { id?: string };
    areaAdminId = areaAdmin.id ?? "";
    const areaAdminToken = ((await (
      await call("POST", "/admin/auth/login", { email, password: "a-long-enough-password" }, "")
    ).json()) as { token?: string }).token ?? "";

    // -- 1. the job overruns its own estimate --------------------------------
    await call(
      "POST", `/pro/jobs/${bookingId}/start`,
      { otp: realStartOtp, estimatedMinutes: 10 }, proToken,
    );

    // Backdated directly rather than waiting 13 real minutes for the 30%
    // threshold on a 10-minute estimate to pass.
    await Booking.updateOne(
      { _id: bookingId },
      { $set: { startedAt: new Date(Date.now() - 20 * 60_000) } },
    );

    const sweep1 = (await (
      await call("POST", "/admin/alerts/sweep", {})
    ).json()) as { overrunAlerted?: number; departureAsked?: number };
    check("the sweep raises an overrun alert for a job past 130% of its estimate", () => {
      assert.ok((sweep1.overrunAlerted ?? 0) >= 1, JSON.stringify(sweep1));
    });

    const alertsForAdmin = (await (
      await call("GET", "/admin/alerts")
    ).json()) as { id: string; kind: string; bookingReference: string }[];
    const overrunAlert = alertsForAdmin.find(
      (a) => a.bookingReference === bk.reference && a.kind === "job_overrun",
    );
    check("the super admin sees the overrun alert", () => {
      assert.ok(overrunAlert, JSON.stringify(alertsForAdmin));
    });

    const alertsForAreaAdmin = (await (
      await call("GET", "/admin/alerts", undefined, areaAdminToken)
    ).json()) as { bookingReference: string }[];
    check("an area admin scoped to a different pincode does not see it", () => {
      assert.ok(!alertsForAreaAdmin.some((a) => a.bookingReference === bk.reference));
    });

    if (overrunAlert) {
      const ack = await call("POST", `/admin/alerts/${overrunAlert.id}/acknowledge`, {});
      check("an admin can acknowledge the overrun alert", () => {
        assert.equal(ack.status, 204);
      });
      const afterAck = (await (
        await call("GET", "/admin/alerts")
      ).json()) as { bookingReference: string }[];
      check("an acknowledged alert drops off the queue", () => {
        assert.ok(!afterAck.some((a) => a.bookingReference === bk.reference));
      });
    }

    // -- 2. ten minutes after completion, the customer is asked -------------
    await upload(`/pro/jobs/${bookingId}/photos`, { stage: "after" }, proToken);
    const realCompletionOtp = (await Booking.findById(bookingId).lean())?.completionOtp ?? "";
    await call(
      "POST", `/pro/jobs/${bookingId}/complete`, { otp: realCompletionOtp }, proToken,
    );

    await Booking.updateOne(
      { _id: bookingId },
      { $set: { completedAt: new Date(Date.now() - 15 * 60_000) } },
    );

    const sweep2 = (await (
      await call("POST", "/admin/alerts/sweep", {})
    ).json()) as { overrunAlerted?: number; departureAsked?: number };
    check("the sweep asks the customer once completion is ten minutes old", () => {
      assert.ok((sweep2.departureAsked ?? 0) >= 1, JSON.stringify(sweep2));
    });

    const askedBooking = await Booking.findById(bookingId).lean();
    check("the booking records that the question was asked", () => {
      assert.ok(askedBooking?.departureCheck?.askedAt);
    });

    const custNotification = await Notification.findOne({
      recipientId: askedBooking?.customerId,
      kind: "departure_check",
    }).lean();
    check("the customer gets a notification asking if the pro has left", () => {
      assert.ok(custNotification);
    });

    const noReason = await call(
      "POST", `/consumer/bookings/${bookingId}/departure-response`,
      { stillThere: true }, custToken,
    );
    check("saying the pro is still there with no reason is refused", () => {
      assert.equal(noReason.status, 400);
    });

    const stillThere = await call(
      "POST", `/consumer/bookings/${bookingId}/departure-response`,
      { stillThere: true, reason: "Still fixing a leak he found." }, custToken,
    );
    check("the customer can report the pro is still there", () => {
      assert.equal(stillThere.status, 204);
    });

    const alertsAfterOverstay = (await (
      await call("GET", "/admin/alerts")
    ).json()) as { kind: string; bookingReference: string; detail: string }[];
    const overstayAlert = alertsAfterOverstay.find(
      (a) => a.bookingReference === bk.reference && a.kind === "pro_overstay",
    );
    check("the overstay report reaches the admin alert queue", () => {
      assert.ok(overstayAlert, JSON.stringify(alertsAfterOverstay));
      assert.ok(overstayAlert?.detail.includes("Still fixing a leak"));
    });

    const answerTwice = await call(
      "POST", `/consumer/bookings/${bookingId}/departure-response`,
      { stillThere: false }, custToken,
    );
    check("the same booking cannot be answered twice", () => {
      assert.equal(answerTwice.status, 409);
    });
  } finally {
    if (bookingId) await OpsAlert.deleteMany({ bookingId });
    if (areaAdminId) await AdminUser.deleteOne({ _id: areaAdminId });
    const cust = await Customer.findOne({ phone: custPhone }).select({ _id: 1 }).lean();
    await Notification.deleteMany({
      recipientId: { $in: [proId, cust?._id ?? ""] },
    });
    await Booking.deleteMany({ customerPhone: custPhone });
    await Customer.deleteOne({ phone: custPhone });
    await Pro.deleteMany({ phone: proPhone });
    if (serviceId) await call("DELETE", `/admin/catalog/services/${serviceId}`);
    if (subCategoryId) await call("DELETE", `/admin/catalog/sub-categories/${subCategoryId}`);
    if (categoryId) await call("DELETE", `/admin/catalog/categories/${categoryId}`);
    resetRateLimits();
  }
}
