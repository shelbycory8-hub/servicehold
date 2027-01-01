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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
