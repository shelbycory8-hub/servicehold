-- ServiceHold schema (PostgreSQL)
CREATE TABLE IF NOT EXISTS providers (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  business_name TEXT NOT NULL,
  owner_name TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  business_type TEXT DEFAULT '',
  tax_id_last4 TEXT DEFAULT '',
  address TEXT DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'pending', -- pending | submitted | verified
  stripe_account_id TEXT DEFAULT '',
  -- Subscription plan state. plan: 'standard' | 'pro'.
  -- plan_status: 'none' | 'trial' | 'active' | 'cancelled'.
  -- A provider is on Pro fee rates when plan_status='active', or when
  -- plan_status='trial' and trial_ends_at is in the future.
  plan TEXT NOT NULL DEFAULT 'standard',
  plan_status TEXT NOT NULL DEFAULT 'none',
  trial_ends_at TIMESTAMPTZ,
  pro_started_at TIMESTAMPTZ,
  intro_ends_at TIMESTAMPTZ,
  stripe_customer_id TEXT DEFAULT '',
  stripe_subscription_id TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT DEFAULT '',
  -- Admin TOTP MFA (Gate 1, Jan 1, 2027; see src/mfa.js). The secret is
  -- stored ONLY as AES-256-GCM ciphertext ("v1:...") under MFA_ENC_KEY.
  -- totp_pending_enc holds a staged secret during enrollment; it moves
  -- to totp_secret_enc and totp_enabled flips TRUE only after the admin
  -- proves possession with a valid code. totp_last_step is the
  -- anti-replay watermark: the highest TOTP time-step counter consumed.
  totp_secret_enc TEXT NOT NULL DEFAULT '',
  totp_pending_enc TEXT NOT NULL DEFAULT '',
  totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  totp_last_step BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Idempotent upgrades for databases created before the MFA columns.
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT NOT NULL DEFAULT '';
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_pending_enc TEXT NOT NULL DEFAULT '';
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_last_step BIGINT NOT NULL DEFAULT 0;

-- One-time admin recovery codes (bcrypt-hashed; see src/mfa.js).
-- Consumption is an atomic UPDATE ... WHERE used=FALSE, so a code can
-- never be spent twice. Regenerating deletes the whole previous set.
CREATE TABLE IF NOT EXISTS admin_recovery_codes (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id),
  code_hash TEXT NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS services (
  id SERIAL PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  price_cents INTEGER NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A "transaction" / service order. Customers are NOT accounts: they are
-- identified per-order by name/email and act through the pay token.
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  service_id INTEGER REFERENCES services(id),
  customer_name TEXT NOT NULL,
  customer_email TEXT DEFAULT '',
  customer_phone TEXT DEFAULT '',
  service_title TEXT NOT NULL,
  agreement TEXT DEFAULT '',
  amount_cents INTEGER NOT NULL,
  -- Fee snapshot (taken at creation; never recomputed afterwards)
  fee_payer TEXT NOT NULL DEFAULT 'provider',
  fee_schedule TEXT NOT NULL DEFAULT 'standard',
  fee_split_customer_percent INTEGER NOT NULL DEFAULT 50,
  fee_total_cents INTEGER NOT NULL DEFAULT 0,
  fee_customer_cents INTEGER NOT NULL DEFAULT 0,
  fee_provider_cents INTEGER NOT NULL DEFAULT 0,
  customer_total_cents INTEGER NOT NULL,
  -- Milestone bookkeeping: how much of the service price has been released
  -- so far, how much of the customer's prepaid fee share has been collected
  -- by per-release fees, and how much has been refunded.
  released_cents INTEGER NOT NULL DEFAULT 0,
  fee_customer_collected_cents INTEGER NOT NULL DEFAULT 0,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  pre_dispute_status TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'awaiting_payment',
  -- awaiting_payment | secured | completion_submitted | partially_released | released | disputed | refunded
  pay_token TEXT UNIQUE NOT NULL,
  completion_photo TEXT DEFAULT '',
  provider_note TEXT DEFAULT '',
  dispute_reason TEXT DEFAULT '',
  dispute_status TEXT DEFAULT '', -- '' | open | resolved_release | resolved_refund
  resolution_note TEXT DEFAULT '',
  stripe_payment_intent_id TEXT DEFAULT '',
  stripe_charge_id TEXT DEFAULT '',
  stripe_transfer_id TEXT DEFAULT '',
  stripe_refund_id TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  sender TEXT NOT NULL, -- 'customer' | 'provider'
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Milestone / partial releases. An order is funded in full up front; each
-- release is its own transfer event against the funded total, with its own
-- per-release platform fee. Order status derives from the amounts:
-- released_cents = 0 -> SECURED; 0 < released < amount -> PARTIALLY_RELEASED;
-- released = amount -> RELEASED.
CREATE TABLE IF NOT EXISTS release_requests (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  amount_cents INTEGER NOT NULL,
  percent INTEGER,
  note TEXT DEFAULT '',
  photo TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | confirmed | rejected
  fee_total_cents INTEGER NOT NULL DEFAULT 0,
  fee_customer_cents INTEGER NOT NULL DEFAULT 0,
  fee_provider_cents INTEGER NOT NULL DEFAULT 0,
  fee_customer_collected_cents INTEGER NOT NULL DEFAULT 0,
  stripe_transfer_id TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS disputes (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  release_request_id INTEGER REFERENCES release_requests(id),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open | resolved
  triage_recommendation TEXT DEFAULT '',
  triage_confidence TEXT DEFAULT '',
  triage_reasons JSONB DEFAULT '[]'::jsonb,
  resolution TEXT DEFAULT '', -- release | refund
  resolution_note TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS payouts (
  id SERIAL PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  order_id INTEGER NOT NULL REFERENCES orders(id),
  release_request_id INTEGER REFERENCES release_requests(id),
  gross_cents INTEGER NOT NULL,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  net_cents INTEGER NOT NULL,
  stripe_transfer_id TEXT DEFAULT '',
  simulated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only audit history: every state change, payment event and webhook.
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  order_id INTEGER REFERENCES orders(id),
  actor TEXT NOT NULL DEFAULT 'system', -- provider:<id> | admin:<id> | customer | system | stripe-webhook
  event TEXT NOT NULL,
  detail TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Append-only REVENUE LEDGER for Yawma Inc's books (C corporation).
-- One row per money event that changes what MSLink itself earns.
-- This is the tax record: it separates MSLink's INCOME (its fees and Pro
-- subscriptions) from PASS-THROUGH money (the job principal that moves
-- customer -> provider and is never Yawma income).
--   event_type:
--     'fee_earned'       — a release happened; the platform fee on that
--                          release is earned NOW (fee_cents = provider
--                          share deducted from the transfer + customer
--                          share collected from the prepaid fee pool).
--     'refund_reversal'  — a previously confirmed release was reversed
--                          (dispute): the fee earned on it is given back,
--                          so fee_cents (and gross_cents) are NEGATIVE.
--     'pro_subscription' — a Pro subscription payment was received
--                          (fee_cents = the amount paid; gross_cents = 0).
-- A plain refund of never-released money writes NO row: no fee was ever
-- earned on that money, so there is nothing to reverse.
-- gross_cents on fee rows = the job principal released in that event
-- (pass-through, for reconciliation — NOT income).
-- Rows are written by payments.js / billing.js at the moment the money
-- event happens. simulated=TRUE marks no-key simulation-mode rows so tax
-- exports can exclude them (real exports default to simulated=FALSE).
CREATE TABLE IF NOT EXISTS revenue_events (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  order_id INTEGER REFERENCES orders(id),
  provider_id INTEGER REFERENCES providers(id),
  release_request_id INTEGER REFERENCES release_requests(id),
  gross_cents INTEGER NOT NULL DEFAULT 0,
  fee_cents INTEGER NOT NULL DEFAULT 0,
  fee_customer_cents INTEGER NOT NULL DEFAULT 0,
  fee_provider_cents INTEGER NOT NULL DEFAULT 0,
  stripe_object_id TEXT DEFAULT '',
  note TEXT DEFAULT '',
  simulated BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Admin money movements (dispute release/refund decisions), recorded so
-- the step-up policy can enforce its rolling 1-hour cumulative arm:
-- several sub-threshold releases in a burst still demand a fresh TOTP.
-- (Declared last: it references both admins and orders.)
CREATE TABLE IF NOT EXISTS admin_money_actions (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id),
  order_id INTEGER REFERENCES orders(id),
  action TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Website intake-form submissions (Jan 2, 2027): one generic store for the
-- public forms on the marketing site (directory get-listed, rental listing,
-- marketplace sell-an-item, services join-the-list, professionals claim).
-- payload holds the validated, whitelisted fields as JSON. Submissions are
-- reviewed by a human before anything is published; nothing here is public.
CREATE TABLE IF NOT EXISTS submissions (
  id SERIAL PRIMARY KEY,
  form_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Pro invoices (Phase 5B, Jan 2, 2027): an invoice is a presentation
-- layer over ONE normal order — creating an invoice creates its order
-- (same insert + fee snapshot as POST /api/provider/orders), and the
-- invoice's Pay action is the order's existing /pay/:token flow. items
-- holds the validated line items [{description, amount_cents}]; the
-- token is the unguessable key for the public invoice page.
CREATE TABLE IF NOT EXISTS invoices (
  id SERIAL PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES providers(id),
  order_id INTEGER REFERENCES orders(id),
  client_name TEXT NOT NULL,
  client_email TEXT DEFAULT '',
  title TEXT NOT NULL,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_cents INTEGER NOT NULL,
  token TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
