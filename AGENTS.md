This is `cfc-backend` — the Express + MongoDB API serving all four CityfamilyCare
(CFC) apps: consumer mobile (`cfc-consumer-mobile`, a sibling repo), and the
pro/merchant/admin web apps (`cfc-frontend`, also a sibling repo, Next.js).

## Project context — read this first

**What's been worked on.** The bulk of recent work made `cfc-consumer-mobile`
fully functional against this backend — booking flow, quotations with
merchant QR, real Razorpay Checkout, OTP login. **`cfc-consumer-mobile`'s own
`AGENTS.md` has the full phase-by-phase history and current status** —
read it first if you need the *why* behind a consumer route's shape; this
file only covers backend-specific facts.

**This backend's own money/safety invariants, already established in the
code — don't relitigate these, just follow them:**
- **Money is server-authoritative, everywhere.** A client never computes a
  price or total that gets charged; it displays one the server already
  computed (`/price`-style endpoints), and the create/pay endpoint
  recomputes from scratch before writing anything. A client-sent total is
  *compared*, never trusted.
- **A deferred integration (no keys yet) answers `503 notConfigured`,
  never a fake success.** Never add a stub that auto-succeeds — that's how
  an untested signature check or payment path reaches production.
- **`.lean()` on an older document can return `undefined` for a field that's
  schema-defaulted to `[]`/`{}`** — the default only applies to documents
  written *after* the field existed. Guard with `?? []` on anything read
  from an older collection (`materialSuppliersFor`, the wallet
  transactions synthesis, etc. already learned this the hard way).
- **A failed payment-signature check leaves the order at `status: "created"`,
  never `"failed"`.** A bad signature on one call must not permanently
  block a later, genuinely valid retry of the same order.

## Razorpay — two separate integrations, don't confuse them

- **Checkout** (`services/razorpay-checkout.ts`) — customers paying CFC.
  Wired into wallet top-up, paying off a completed booking's due amount, and
  paying online at booking creation (all in `routes/consumer/{wallet,
  bookings}.ts`, each a two-step order-then-verify pair). Needs only
  `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`.
- **RazorpayX Payouts** (`services/razorpay.ts`) — CFC paying pros out.
  Unrelated product, **separate env vars on purpose**:
  `RAZORPAYX_KEY_ID`/`RAZORPAYX_KEY_SECRET`/`RAZORPAYX_ACCOUNT_NUMBER`/
  `RAZORPAYX_WEBHOOK_SECRET`. Don't wire Checkout's vars into these or vice
  versa, even if your Razorpay dashboard happens to issue the same literal
  key pair for both products once RazorpayX is activated on the same
  account — the point of separate names is that editing one on the VPS can
  never silently change what the other uses.
  - Now fully implemented (Contact/Fund Account resolution, the actual
    `POST /v1/payouts` call, and a webhook at `/api/webhooks/razorpayx` for
    RazorpayX's usually-asynchronous confirmation) — see `services/razorpay.ts`
    and `services/payout.ts`'s `applyWebhookOutcome`. Still answers `503
    notConfigured` until all four `RAZORPAYX_*` vars are set.
  - **Before going live**: register the webhook URL
    (`https://api.cityfamilycare.com/api/webhooks/razorpayx`) and subscribe
    it to `payout.processed`/`payout.failed`/`payout.rejected`/
    `payout.reversed` in the RazorpayX dashboard, then set the secret it
    gives you as `RAZORPAYX_WEBHOOK_SECRET`. `payoutsConfigured()` treats
    the webhook secret as required, not optional — a payout that can be sent
    but never confirmed is stuck forever.
- Checkout currently runs on **Razorpay test keys** in production
  (`rzp_test_...`) — real customers can't move real money yet. Swapping to
  live keys is a VPS `.env` edit the owner does himself.

## Deployment — this is a real, currently-live production server

- Production API: `https://api.cityfamilycare.com`, proxied via nginx to a
  `pm2` process named `cfc-api` on port 4000. Four sibling `pm2` processes
  (`cfc-consumer`, `cfc-pro`, `cfc-admin`, `cfc-merchant`) serve the web
  apps from the same VPS.
- **Deploy is manual, no CI/CD**: commit + push to `main` (only branch used
  in either this repo or `cfc-consumer-mobile`), then on the VPS:
  `git pull && pm2 restart cfc-api --update-env` (or `pm2 restart all` to
  pick up every app at once).
- **The VPS's own `.env` is gitignored and never touched by a push** —
  secrets and flags (`AUTH_DUMMY_OTP`, `RAZORPAY_KEY_ID`, etc.) are
  hand-edited there directly, separately from any code deploy. Pushing
  code alone does not change what's actually configured on the server.
- **SSH access to the VPS is read-only reconnaissance by default** —
  checking a deployed file, a live env var, confirming a process is
  running — never `git pull`, `pm2 restart`, or editing anything there
  unless the owner explicitly asks for it this time. Alias: `ssh kvm-cfc`.
- `AUTH_DUMMY_OTP=true` on the VPS right now: any 6-digit code
  authenticates as any phone number. Deliberate, until DLT template
  approval — but a real account-takeover hole the moment this backend is
  serving a publicly-downloadable app, not just the owner and testers.

## Local dev

- `@cfc/types` is a **local file-link dependency**
  (`"link:../cfc-frontend/frontend/packages/types"`) — `cfc-frontend` must
  exist as a sibling directory one level up for `npm install` to resolve
  it at all. This is the shared type package (`PriceBreakdown`,
  `BookingStatus`, notification shapes, etc.) used across all four apps;
  changing a shape there affects every consumer.
- `npm run dev` — `tsx watch`, hot-reloads on save. `npm run typecheck`
  before declaring any backend task done. `npm run test` runs
  `src/selfcheck.ts`, a real integration self-check against a running
  instance (not a mocked unit-test suite) — read it before assuming a
  route's contract; it's often more current than any written spec.
- A live test customer exists for manual verification against either
  localhost:4000 or production: phone `+916289038527` ("Rohan Malo"), any
  6-digit OTP (dummy mode).

## Code style, inherited from the existing codebase — match it

- Every exported function/type gets a doc comment explaining **why**, not
  what — the "what" is already in the signature. Look at any existing file
  in `src/routes/` or `src/services/` before adding a new one; the
  reasoning-heavy comment style is deliberate and consistent throughout,
  not incidental.
- Errors are thrown as `ApiError` (`badRequest`/`forbidden`/`notFound`/
  `conflict`/`notConfigured`, from `src/error.ts`) — never a bare `Error`
  or a hand-rolled response shape.
