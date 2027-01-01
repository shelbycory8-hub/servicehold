# ServiceHold — production build

Service-payment protection for local service businesses. Customers pay up
front; the payment is held securely by the payment partner; the provider
submits photo proof; the customer confirms; the money releases. Milestone
(partial) releases, a split transaction fee, a Pro plan, and human-decided
dispute review are built in.

- `api/` — Node + Express + PostgreSQL backend (simulation mode without keys)
- `web/` — customer payment-link pages (no app, no account)
- `mobile/` — Expo / React Native app (Android + iOS, TypeScript)
- `site/` — marketing + download website
- `docs/` — ARCHITECTURE.md, GO-LIVE-CHECKLIST.md, TEST-ACCOUNTS.md
- `TEST-REPORT.md` — end-to-end simulation results (34/34, ledger reconciles)
- `BUILD-LOG.md` — phase-by-phase build record

## Run it (simulation mode)

```bash
cd api
npm install
node src/dev-run.js        # schema + seed + server on http://localhost:3200
bash tests/smoke.sh        # 36 API checks
bash tests/run-e2e.sh      # full E2E suite on a fresh instance (port 3300)
```

With a real PostgreSQL: set `DATABASE_URL` in `api/.env`, then
`node seed.js` and `npm start` as separate steps.

Seeded logins and pay links are printed at startup and listed in
`docs/TEST-ACCOUNTS.md`. Marketing site: http://localhost:3200/site/

## Mobile app

```bash
cd mobile
npm install
npx tsc --noEmit           # typecheck (clean)
npx expo start             # run in Expo Go / dev client
```

Native builds require Cory's Expo/EAS + store accounts — see
`docs/GO-LIVE-CHECKLIST.md` (launch order: app first, website second).
