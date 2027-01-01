# ServiceHold — Test Accounts & Test Data

Everything below exists only in the seeded development database
(simulation mode). Run `node src/dev-run.js` (one process: schema + seed +
server) or, with a real PostgreSQL `DATABASE_URL`, `node seed.js` then
`npm start`.

## Seeded logins

| Role | Email | Password | Notes |
|---|---|---|---|
| Admin | admin@servicehold.example | admin123 (or `ADMIN_PASSWORD` from env) | Dispute review, triage drafts, audit history |
| Provider | glow@styles.example | password123 | Glow & Co. Hair Studio — Standard plan |
| Provider | fade@barber.example | password123 | Fade Factory Barbers — **Pro member** (active, intro window) |
| Provider | ray@remodel.example | password123 | Ray's Remodeling — contractor, $6,000 milestone demo job |

## Seeded transactions (one per status)

| # | Status | Job |
|---|---|---|
| 1 | awaiting_payment | Silk Press + Trim — Jasmine Carter, $85 |
| 2 | secured | Haircut + Beard — Marcus Lee, $45 |
| 3 | completion_submitted | Knotless Braids — Tiana Brooks, $220 |
| 4 | released | Haircut + Beard — Chris Johnson, $45 (payout recorded) |
| 5 | disputed | Silk Press — Alicia Gomez, $85 — no-show claim, sample messages, triage draft generated |
| 6 | refunded | Haircut + Beard — Devon Parker, $45 (full refund incl. fee share) |
| 7 | partially_released | Kitchen Remodel — Henderson Family, **$6,000** — 50% ($3,000) milestone confirmed, $3,000 still secured |

Pay links for each seeded order are printed by the seed script at startup.

## Stripe test mode (when Cory adds test keys)

Use Stripe's standard test cards — these only work in test mode:

| Card | Result |
|---|---|
| 4242 4242 4242 4242 | Succeeds |
| 4000 0025 0000 3155 | Requires authentication (3DS) |
| 4000 0000 0000 9995 | Declined (insufficient funds) |

Any future expiry date and any 3-digit CVC work in test mode. Providers'
Connect onboarding in test mode can use Stripe's test identity data from
the Stripe docs. **No real cards, no real money — ever — in this build.**

## E2E suite accounts

`api/tests/e2e.js` registers its own throwaway providers (unique emails per
run) plus the seeded admin, so it can run repeatedly without collisions.
