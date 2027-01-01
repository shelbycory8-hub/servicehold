# ServiceHold — Architecture

ServiceHold is a **service-payment protection platform** connecting service
providers (salons, barbers, braiders, stylists, nail techs, contractors) and
their customers. The customer pays up front; the payment is held securely;
the provider does the work and submits photo proof; the customer confirms;
only then is the money released.

## Language rule

The fund handling is **never** called "escrow" in the product, the UI, the
marketing site, or these docs (except in this one explanatory paragraph).
Approved language: "payment protection", "held securely", "released when
you confirm".

## Why this is payment protection, not a licensed escrow service

An escrow service is a regulated, licensed third party that holds funds
under escrow law and typically a state escrow license. ServiceHold does not
hold funds at all and is not an escrow agent. Instead it uses the standard
**marketplace payment architecture** offered by Stripe Connect:

- The customer's card payment is processed by **Stripe** (a licensed
  payment processor) onto the **platform's Stripe account**.
- The money sits, untransferred, in the platform's Stripe balance. No
  ServiceHold bank account ever holds customer funds, and the app itself
  never takes custody of money.
- Release is a **Stripe Transfer** from the platform account to the
  provider's own Stripe Connect account, created only when the customer
  confirms (or an admin resolves a dispute for release).
- Refunds are Stripe refunds against the original charge.

Delayed transfer on a licensed processor's rails is how ordinary
marketplaces (booking platforms, freelance marketplaces) operate. Before
any live launch, a licensed attorney must review the model for Cory's
jurisdictions — see GO-LIVE-CHECKLIST.md. Until then: **Stripe test mode
and simulation only.**

## Fund flow

```
 Customer ──card──▶ Stripe (platform account) ── funds held, NO transfer
                                                          │
 Provider does work ──▶ uploads completion photo ──▶ requests release
                                                          │
 Customer reviews photo ──▶ CONFIRMS ──▶ Stripe Transfer ──▶ Provider's
                                          (net of provider fee share)   Connect account
                                          │
                                          └─▶ Stripe payout ──▶ Provider's bank
                                              (Stripe's schedule, ~2 business days US)

 Customer DISPUTES instead ──▶ funds stay frozen ──▶ AI triage DRAFT ──▶
        HUMAN admin decides ──▶ release (transfer) or refund (full/remaining)
```

## Components

- `api/` — Node.js + Express backend, PostgreSQL (real server via
  `DATABASE_URL`; embedded pg-mem fallback for dev/test on machines without
  PostgreSQL). JWT auth, role-based access (provider / admin; customers are
  token-scoped, never accounts). Every state change and webhook event is
  written to `audit_log`.
- `web/` — customer payment-link pages, served by the API at `/pay/:token`
  and `/job/:token`. No app install, no customer account: the unguessable
  token in the shared link is the credential.
- `mobile/` — Expo / React Native (TypeScript) app for Android + iOS:
  provider and admin experiences; customers are routed to the web flow.
- `site/` — static marketing + download website (served at `/site/`).

## Roles

1. **Provider** — registers with business-verification fields, keeps a
   business profile and service listings, creates orders at agreed prices
   (per-job cap: **$10,000**, `MAX_JOB_AMOUNT_CENTS`), shares payment links
   + QR codes, uploads completion photos, requests full or partial
   releases, tracks payouts and earnings.
2. **Customer** — no account. Pays through the link, sees business /
   service / price / agreement / fee line / total before paying, follows
   status, reviews photos, confirms or disputes, messages the provider.
3. **Administrator** — private dashboard: search/monitor all transactions,
   review disputes with evidence and both parties' messages, read the AI
   triage draft, make the final human decision, full audit history.

## The fee system

Total platform fee per fee event = `PLATFORM_FEE_PERCENT` of the amount +
`PLATFORM_FEE_FLAT_CENTS`.

**Shipped defaults — Cory's chosen launch pricing (decided Jan 1, 2027):**

| Setting | Value |
|---|---|
| `PLATFORM_FEE_PERCENT` | 3 |
| `PLATFORM_FEE_FLAT_CENTS` | 100 ($1.00) |
| `FEE_PAYER` | split |
| `FEE_SPLIT_CUSTOMER_PERCENT` | 50 |

### Who pays the fee — three modes (`FEE_PAYER`)

- **provider** — the whole fee is deducted from the provider's transfer at
  release. The customer pays exactly the service price and never sees a
  fee line.
- **customer** — the whole fee is added on top of the service price. The
  pay page and the app order summary show, **before payment**: service
  price, a line labeled **"Transaction fee: $X.XX"**, and the total. The
  customer agrees to that total.
- **split** (default) — the fee is split. The customer's share
  (`FEE_SPLIT_CUSTOMER_PERCENT`, default 50%) is added on top and shown as
  the "Transaction fee" line before payment; the provider's share is
  deducted from the transfer at release. Both shares are itemized: the
  customer receipt shows the customer's fee line; the provider payout view
  shows the provider's fee deduction.

Rules in every mode: the fee is **never labeled as tax**; it is **never
added silently after the customer has agreed**; the breakdown is
**snapshotted onto the order at creation**, so later config changes never
alter an agreed order.

### When the fee is charged — released payments only

The fee is **earned only when money is released**. A job that is refunded
or never completed is charged no fee: a refund returns the customer's full
payment (unreleased service balance + any unspent customer fee share). The
provider's share only ever comes out of a transfer that actually happens.

### Pro plan

Standard plan = the fee above, no monthly charge. **Pro** is a monthly
subscription (all values env-configurable):

| Setting | Value |
|---|---|
| `PRO_PRICE_CENTS` | 1000 ($10/mo flat — repriced Jan 1, 2027; the earlier $9.99-intro-then-$19 tier was retired) |
| `PRO_INTRO_PRICE_CENTS` / `PRO_INTRO_MONTHS` | 1000 / 0 — intro tier retired; fields kept for config compatibility |
| `PRO_FEE_FLAT_CENTS` / `PRO_FEE_PERCENT` | 200 + 1% per release, still split 50/50 |
| `PRO_TRIAL_DAYS` | 3 — free trial at Pro fee rates; converts to the $10/mo charge unless cancelled |

Subscription state lives on the provider record (`plan`, `plan_status`,
`trial_ends_at`, `pro_started_at`, `intro_ends_at`). The fee schedule for a
job is chosen by the provider's plan state **on the job's creation date**
and snapshotted onto the job. Stripe Billing calls are written but stubbed
in simulation mode (logged), like the rest of Stripe mode.

## Milestone / partial releases

A customer funds the **full job amount up front** — the whole amount is
visibly secured before work starts. The provider can then request a
**partial release** (a fixed amount, or a percentage such as 50% at a
midpoint). The customer confirms that portion; **only that portion
transfers**; the remainder stays secured until final completion and
confirmation.

Data model: an order has a funded total (`amount_cents`), a running
`released_cents`, and a `release_requests` table (amount, percent, note,
photo, status pending/confirmed/rejected, per-release fee snapshot,
transfer id). Order status **derives from the amounts**:

- `released_cents = 0` → SECURED
- `0 < released_cents < amount` → PARTIALLY_RELEASED
- `released_cents = amount` → RELEASED

**Fee per release event:** the platform fee (standard or Pro schedule,
with the order's split rules) is computed **on each release's amount**, per
Cory's model — more release events, more fee events. The provider's share
is deducted from that release's transfer. The customer's share is drawn
from the fee share the customer prepaid at funding (their share of the fee
on the full job). If repeated flat fees across many releases would push
the customer's total shares above what they prepaid, **ServiceHold absorbs
the difference** — the customer is never charged more than the total shown
and agreed before payment. Every cent is recorded per release, so receipts
itemize each release and its fee.

**Disputes** can target the unreleased remainder (the default) or one
specific confirmed release (`release_request_id`). Resolving a
release-targeted dispute as a refund reverses that release's transfer and
refunds that release's amount plus the customer fee share it collected.

## The two-sided protection (why the job cap is $10,000)

Contractor jobs commonly run **$5,000–$6,000**. The protection runs **both
ways**:

- **Customers** are protected from a contractor who takes a deposit and
  runs off — money only releases when work is confirmed done, in stages
  the customer approves.
- **Contractors** are protected from customers who don't pay — the full
  amount is visibly secured before the first tool comes out.

`MAX_JOB_AMOUNT_CENTS` (default 1000000 = $10,000) caps a single job;
larger projects split into phases, each its own protected job.

## AI dispute triage

`triage.js` (ported from the Phase 0 MVP and extended) reads the order:
transaction details, the written agreement, the full message thread, photo
presence, the dispute text, and the provider's dispute history. It outputs
a recommendation (RELEASE / REFUND / SPLIT), a confidence, a plain-language
summary, and bullet reasons. It **never decides a dispute and never moves
money** — only a human admin resolves, and that action is audit-logged.
Key rule preserved from the MVP: **a completion photo does not disprove a
customer's claim that the provider never showed up** — no-show claims with
no provider rebuttal draft REFUND-leaning.

## Security notes

- Passwords hashed with bcrypt; JWT bearer tokens; role checks on every
  provider/admin route; provider queries are always scoped to the owning
  provider (a provider cannot see or act on another provider's orders).
- Customer access is via 144-bit random pay tokens; photos are served only
  through token-scoped or authenticated routes.
- Stripe webhook endpoint verifies signatures (`STRIPE_WEBHOOK_SECRET`)
  and writes every event to the audit log.
- Stripe keys come only from `.env`; `.env.example` contains placeholders.
