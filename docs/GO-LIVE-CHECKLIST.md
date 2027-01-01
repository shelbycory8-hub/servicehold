# ServiceHold — Go-Live Checklist

**Launch order (Cory's decision, Jan 1, 2027): app first, website second.**
Nothing on this list can be done by the software team alone — account
verification, store accounts and legal review belong to Cory / counsel.

## 1. Stripe (payments) — before any real money

- [ ] Cory creates the Stripe account and completes Stripe's business
      verification / KYC (identity, business details, bank account).
- [ ] Enable **Stripe Connect** (platform/marketplace model) in the Stripe
      dashboard; confirm the account is approved for the delayed-transfer
      pattern used here (charge on platform, transfer on release).
- [ ] Create the Pro subscription Price and set `STRIPE_PRO_PRICE_ID`.
- [ ] Put **test keys** in `api/.env`, re-run the full E2E suite against
      **Stripe test mode** (the suite is written to be env-switchable),
      verify transfers/refunds in the Stripe dashboard.
- [ ] Register the webhook endpoint (`/api/webhooks/stripe`) in Stripe and
      set `STRIPE_WEBHOOK_SECRET`.
- [ ] **Large-job review (jobs in the thousands):** review per-charge card
      limits with Stripe, and the **chargeback exposure** on $5,000–$6,000
      contractor jobs — a customer can dispute a card charge with their
      bank even after confirming a release; understand Stripe's dispute
      process, evidence requirements and timelines before taking big jobs.
- [ ] **Evaluate an ACH funding option for large jobs** as a later phase:
      ACH has lower fees and different dispute rules than cards and may
      suit $5k+ jobs better; card-only at launch is a deliberate, reviewed
      decision, not an oversight.
- [ ] Decide the final fee numbers (defaults already set: $2 + 3% split
      50/50; Pro $10/mo flat after a 3-day free trial, Pro fee $2 + 1%).
- [ ] Only after all of the above and the legal review: swap in live keys,
      set a real `ADMIN_PASSWORD` and `JWT_SECRET`, serve over HTTPS.

## 2. Legal

- [ ] **Licensed attorney review before live launch**: the payment-
      protection model, money-transmission / escrow-law exposure in each
      operating state, marketplace terms, and the dispute process.
- [ ] Publish Terms of Service and Privacy Policy (referenced by the app,
      the web pay pages and the marketing site).
- [ ] Confirm marketing language never promises "escrow" and never
      promises instant bank payouts.

## 3. Payout timing honesty (product rule)

- Releases land in a provider's Stripe balance near-instantly, but bank
  payouts follow Stripe's schedule (**~2 business days in the US**;
  instant payouts exist for eligible accounts at extra cost). The provider
  payouts screen already says this. Never advertise instant bank deposits.

## 4. App (launch first)

- [ ] Cory creates an **Expo / EAS account** and a project; replace the
      placeholder `extra.eas.projectId` in `mobile/app.json`.
- [ ] Cory creates an **Apple Developer account** ($99/yr) and a
      **Google Play developer account** ($25 one-time).
- [ ] Set `extra.apiBaseUrl` in `mobile/app.json` to the deployed API URL.
- [ ] `eas build` for Android + iOS, then `eas submit` — store review
      timelines are Apple's/Google's, not ours.
- [ ] After store approval, point the marketing site's store buttons at
      the real store listings (they are placeholders until then).

## 5. Website (launch second)

- [ ] Deploy `site/` on the production domain; confirm `ads.txt` is served
      at the domain root.
- [ ] Apply for Google AdSense; **only after approval** add the publisher
      ID to `ads.txt` and fill the marked ad slots — no ad code before
      approval.
- [ ] Point the site's CTAs at the live app store listings and the live
      provider signup.

## 6. Infrastructure

- [ ] Provision a real **PostgreSQL** database and set `DATABASE_URL`
      (the pg-mem fallback is dev/test only — data does not persist).
- [ ] Host the API over HTTPS; schedule database backups.
- [ ] Set production env: `JWT_SECRET`, `ADMIN_*`, `PUBLIC_BASE_URL`,
      fee + Pro config reviewed one final time.
