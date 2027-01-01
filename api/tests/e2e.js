'use strict';
/**
 * e2e.js — End-to-end simulation suite for ServiceHold.
 *
 * Runs the complete product the way a real user would, against a fresh
 * backend in SIMULATION mode (see tests/run-e2e.sh, which boots a seeded
 * dev server on port 3300). The identical scenarios re-run against Stripe
 * TEST MODE later by pointing BASE at a server started with test keys —
 * only the charge step differs (test card confirmation); every assertion
 * here is about API-visible state and ledger math.
 *
 * Scenarios: 1 happy path, 2 milestone path, 3 pro path, 4 dispute path,
 * 5 wrong-person guards, 6 timing audit, 7 ledger reconciliation.
 */
const BASE = process.env.BASE || 'http://localhost:3300';
const results = [];
let failures = 0;

function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || '' });
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
async function timed(label, fn) {
  const t0 = Date.now();
  const out = await fn();
  const ms = Date.now() - t0;
  timings.push({ label, ms });
  return out;
}
const timings = [];

async function req(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function registerProvider(tag) {
  const email = `e2e-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await req('POST', '/api/auth/provider/register', {
    body: { email, password: 'password123', business_name: 'E2E ' + tag },
  });
  if (r.status !== 201) throw new Error('register failed: ' + JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.provider.id, email };
}

async function makePaidOrder(provider, { amount, title, agreement }) {
  const o = await req('POST', '/api/provider/orders', {
    token: provider.token,
    body: { customer_name: 'E2E Customer', customer_email: 'cust@example.com', service_title: title, agreement, amount_cents: amount },
  });
  if (o.status !== 201) throw new Error('order failed: ' + JSON.stringify(o.data));
  const order = o.data.order;
  await timed(`charge ${title}`, () => req('POST', `/api/pay/${order.pay_token}/charge`));
  const view = await req('GET', `/api/pay/${order.pay_token}`);
  return { order, view: view.data };
}

async function payoutsOf(provider) {
  const r = await req('GET', '/api/provider/payouts', { token: provider.token });
  return r.data;
}

async function main() {
  console.log('ServiceHold E2E suite against ' + BASE + '\n');

  // ---------- Scenario 1: happy path (salon, $300) ----------
  console.log('--- Scenario 1: happy path, $300 salon job ---');
  const salon = await registerProvider('salon');
  const s1 = await makePaidOrder(salon, { amount: 30000, title: 'Silk Press Deluxe', agreement: 'Silk press, Saturday 11am.' });
  check('S1 customer charged $305.00 total', s1.order.customer_total_cents === 30500, `total=${s1.order.customer_total_cents}`);
  check('S1 status SECURED after payment', s1.view.status === 'secured', s1.view.status);
  check('S1 ledger holds the full $300 service amount', s1.view.remaining_cents === 30000, `remaining=${s1.view.remaining_cents}`);
  const photoForm = new FormData();
  // Real JPEG magic bytes (JFIF header) as a Uint8Array — a plain JS string
  // would be UTF-8 encoded by Blob (U+00FF -> 0xC3 0xBF) and the bytes would
  // NOT be a JPEG signature, which the server's magic-byte upload check
  // (Jan 1, 2027 hardening) correctly rejects.
  photoForm.append('photo', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48])], { type: 'image/jpeg' }), 'done.jpg');
  const photoRes = await fetch(`${BASE}/api/provider/orders/${s1.order.id}/photo`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + salon.token }, body: photoForm,
  });
  check('S1 provider uploads completion photo', photoRes.status === 200, 'HTTP ' + photoRes.status);
  await timed('complete S1', () => req('POST', `/api/provider/orders/${s1.order.id}/complete`, {
    token: salon.token, body: { note: 'Done — photos attached.' },
  }));
  const conf = await timed('customer confirm S1', () => req('POST', `/api/pay/${s1.order.pay_token}/confirm`));
  check('S1 status RELEASED after confirm', conf.data.receipt.status === 'released', conf.data.receipt.status);
  const s1Payouts = await payoutsOf(salon);
  const s1Pay = s1Payouts.payouts.find((p) => p.order_id === s1.order.id);
  check('S1 payout recorded to the correct provider', !!s1Pay, s1Pay ? 'payout #' + s1Pay.id : 'none');
  check('S1 provider payout is $295.00', s1Pay && s1Pay.net_cents === 29500, s1Pay && `net=${s1Pay.net_cents}`);
  check('S1 provider fee share is $5.00', s1Pay && s1Pay.fee_cents === 500, s1Pay && `fee=${s1Pay.fee_cents}`);
  check('S1 platform fee total is $10.00 ($1 + 3%)',
    s1.order.fee_total_cents === 1000 && s1Pay && (s1Pay.fee_cents + s1.order.fee_customer_cents) === 1000,
    `order fee_total=${s1.order.fee_total_cents}`);

  // ---------- Scenario 2: milestone path (contractor, $1,000) ----------
  console.log('--- Scenario 2: milestone path, $1,000 contractor job ---');
  const contractor = await registerProvider('contractor');
  const s2 = await makePaidOrder(contractor, {
    amount: 100000, title: 'Bathroom Remodel',
    agreement: '$1,000 job. 50% at midpoint, balance at final walkthrough.',
  });
  check('S2 funded in full (SECURED $1,000)', s2.view.status === 'secured' && s2.view.remaining_cents === 100000);
  const rel = await req('POST', `/api/provider/orders/${s2.order.id}/releases`, {
    token: contractor.token, body: { percent: 50, note: 'Midpoint: rough-in complete.' },
  });
  check('S2 provider requests 50% release', rel.status === 201, 'HTTP ' + rel.status);
  const confPart = await timed('customer confirm 50% release', () =>
    req('POST', `/api/pay/${s2.order.pay_token}/releases/${rel.data.release.id}/confirm`));
  check('S2 status PARTIALLY_RELEASED', confPart.data.status === 'partially_released', confPart.data.status);
  check('S2 $500 still secured', confPart.data.receipt.remaining_cents === 50000, `remaining=${confPart.data.receipt.remaining_cents}`);
  const s2Payouts1 = await payoutsOf(contractor);
  const s2Pay1 = s2Payouts1.payouts.find((p) => p.order_id === s2.order.id);
  // Per-release fee on $500 = $1 + 3% = $16.00; provider share $8.00; net $492.00.
  check('S2 partial payout net $492.00 with its own per-release fee',
    s2Pay1 && s2Pay1.net_cents === 49200 && s2Pay1.fee_cents === 800,
    s2Pay1 && `net=${s2Pay1.net_cents} fee=${s2Pay1.fee_cents}`);
  const rel2 = await req('POST', `/api/provider/orders/${s2.order.id}/releases`, {
    token: contractor.token, body: { amount_cents: 50000, note: 'Final walkthrough done.' },
  });
  const confFinal = await req('POST', `/api/pay/${s2.order.pay_token}/releases/${rel2.data.release.id}/confirm`);
  check('S2 final release -> RELEASED, nothing left secured',
    confFinal.data.status === 'released' && confFinal.data.receipt.remaining_cents === 0,
    confFinal.data.status);

  // ---------- Scenario 3: Pro path ----------
  console.log('--- Scenario 3: Pro trial rates vs standard rates ($200 job) ---');
  const trialProv = await registerProvider('trial');
  await req('POST', '/api/provider/plan/trial', { token: trialProv.token });
  const s3pro = await makePaidOrder(trialProv, { amount: 20000, title: 'Pro Job', agreement: 'During trial.' });
  check('S3 trial provider order uses pro schedule', s3pro.order.fee_schedule === 'pro', s3pro.order.fee_schedule);
  await req('POST', `/api/provider/orders/${s3pro.order.id}/complete`, { token: trialProv.token, body: { note: 'Done.' } });
  await req('POST', `/api/pay/${s3pro.order.pay_token}/confirm`);
  const proPayouts = await payoutsOf(trialProv);
  const proPay = proPayouts.payouts.find((p) => p.order_id === s3pro.order.id);
  // Pro fee on $200 = $2 + 1% = $4.00; provider share $2.00.
  check('S3 Pro release fee share is $2.00 (pro rates)', proPay && proPay.fee_cents === 200, proPay && `fee=${proPay.fee_cents}`);
  const stdProv = await registerProvider('standard');
  const s3std = await makePaidOrder(stdProv, { amount: 20000, title: 'Standard Job', agreement: 'Standard plan.' });
  await req('POST', `/api/provider/orders/${s3std.order.id}/complete`, { token: stdProv.token, body: { note: 'Done.' } });
  await req('POST', `/api/pay/${s3std.order.pay_token}/confirm`);
  const stdPayouts = await payoutsOf(stdProv);
  const stdPay = stdPayouts.payouts.find((p) => p.order_id === s3std.order.id);
  // Standard fee on $200 = $1 + 3% = $7.00; provider share $3.50.
  check('S3 standard provider fee share is $3.50 (standard rates)', stdPay && stdPay.fee_cents === 350, stdPay && `fee=${stdPay.fee_cents}`);

  // ---------- Scenario 4: dispute path ----------
  console.log('--- Scenario 4: dispute path (no-show claim) ---');
  const s4prov = await registerProvider('disputed');
  const s4 = await makePaidOrder(s4prov, { amount: 12000, title: 'House Call Braids', agreement: 'Friday 2pm at customer home.' });
  await req('POST', `/api/pay/${s4.order.pay_token}/messages`, { body: 'I am home waiting. It is 2:40 and nobody has come.' });
  const disp = await timed('customer opens dispute', () => req('POST', `/api/pay/${s4.order.pay_token}/dispute`, {
    body: { reason: 'The stylist never showed up for my 2pm appointment. I waited 40 minutes. I want my money back.' },
  }));
  check('S4 dispute opens', disp.status === 201, 'HTTP ' + disp.status);
  const frozen = await req('GET', `/api/pay/${s4.order.pay_token}`);
  check('S4 funds stay frozen while disputed', frozen.data.status === 'disputed' && frozen.data.remaining_cents === 12000);
  const admin = await req('POST', '/api/auth/admin/login', { body: { email: 'admin@servicehold.example', password: 'admin123' } });
  const at = admin.data.token;
  check('S4 admin login', !!at);
  const tri = await timed('admin generates triage draft', () =>
    req('POST', `/api/admin/transactions/${s4.order.id}/triage`, { token: at }));
  check('S4 triage draft is REFUND (no-show rule)',
    tri.data.triage && tri.data.triage.recommendation === 'REFUND',
    tri.data.triage && tri.data.triage.recommendation);
  const resolved = await req('POST', `/api/admin/transactions/${s4.order.id}/resolve`, {
    token: at, body: { decision: 'refund', note: 'Verified no-show. Full refund.' },
  });
  check('S4 admin refund resolves', resolved.status === 200, 'HTTP ' + resolved.status);
  const after = await req('GET', `/api/pay/${s4.order.pay_token}`);
  check('S4 customer side shows REFUNDED', after.data.status === 'refunded', after.data.status);
  check('S4 refund equals the full amount paid (incl. fee share)',
    after.data.refunded_cents === s4.order.customer_total_cents,
    `refunded=${after.data.refunded_cents} paid=${s4.order.customer_total_cents}`);

  // ---------- Scenario 5: wrong-person guards ----------
  console.log('--- Scenario 5: wrong-person guards ---');
  const other = await registerProvider('intruder');
  const g1 = await req('GET', `/api/provider/orders/${s1.order.id}`, { token: other.token });
  check('S5 provider B cannot view provider A order', g1.status === 404, 'HTTP ' + g1.status);
  const g2 = await req('POST', `/api/provider/orders/${s1.order.id}/complete`, { token: other.token, body: { note: 'hijack' } });
  check('S5 provider B cannot act on provider A order', g2.status === 404, 'HTTP ' + g2.status);
  const otherPayouts = await payoutsOf(other);
  check('S5 provider B payouts contain none of A orders',
    !otherPayouts.payouts.some((p) => p.order_id === s1.order.id));
  const g3 = await req('GET', '/api/pay/tamperedtoken1234567890');
  check('S5 tampered customer token rejected', g3.status === 404, 'HTTP ' + g3.status);
  const g4 = await req('POST', '/api/pay/tamperedtoken1234567890/confirm');
  check('S5 tampered token cannot confirm a release', g4.status === 404, 'HTTP ' + g4.status);
  const g5 = await req('GET', '/api/admin/transactions', { token: salon.token });
  check('S5 provider token rejected on admin endpoints', g5.status === 403, 'HTTP ' + g5.status);
  const g6 = await req('GET', '/api/provider/orders', { token: at });
  check('S5 admin token rejected on provider endpoints', g6.status === 403, 'HTTP ' + g6.status);

  // ---------- Scenario 8: revenue ledger / tax export ----------
  console.log('--- Scenario 8: revenue ledger (Yawma Inc tax records) ---');
  const qIdx = Math.floor(new Date().getMonth() / 3);
  const year = new Date().getFullYear();
  const guardRes = await fetch(`${BASE}/api/admin/revenue/export.csv`, { headers: { Authorization: 'Bearer ' + salon.token } });
  check('S8 revenue export rejects a provider token', guardRes.status === 403, 'HTTP ' + guardRes.status);
  const csvRes = await fetch(`${BASE}/api/admin/revenue/export.csv?from=2020-01-01&to=2100-01-01&include_simulated=1`, {
    headers: { Authorization: 'Bearer ' + at },
  });
  const csv = await csvRes.text();
  check('S8 admin CSV export returns 200', csvRes.status === 200, 'HTTP ' + csvRes.status);
  const s1Row = csv.split('\n').find((l) => l.includes('fee_earned') && l.includes(`,${s1.order.id},`));
  check('S8 CSV has the S1 fee_earned row at $10.00 total fee', !!s1Row && s1Row.includes(',30000,1000,500,500,'), s1Row || 'row missing');
  const s4Row = csv.split('\n').find((l) => l.includes('fee_earned') && l.includes(`,${s4.order.id},`));
  check('S8 refunded S4 job earned NO fee (no fee_earned row)', !s4Row);
  check('S8 CSV carries the totals block', csv.includes('TOTAL_FEES_EARNED') && csv.includes('TOTAL_MSLINK_REVENUE')
    && csv.includes('TOTAL_PASS_THROUGH_RELEASED_NOT_INCOME'));
  const qRes = await req('GET', `/api/admin/revenue/quarterly?year=${year}&include_simulated=1`, { token: at });
  const q = qRes.data.quarters && qRes.data.quarters[qIdx];
  // Scenario fees earned: S1 1000 + S2 1600 + S2 final 1550 (customer share
  // capped at the prepaid pool — MSLink absorbs 50) + S3 pro 400 + S3 std 700.
  check('S8 quarterly fees earned = $52.50 across scenarios', q && q.fees_earned_cents === 5250, q && `fees=${q.fees_earned_cents}`);
  check('S8 quarterly Pro revenue is $0 (trials only, no payments)',
    q && q.pro_revenue_cents === 0 && q.total_mslink_revenue_cents === q.fees_earned_cents + q.pro_revenue_cents);
  check('S8 quarterly pass-through released = $1,700 principal (not income)',
    q && q.pass_through_released_cents === 170000, q && `pass_through=${q.pass_through_released_cents}`);

  // ---------- Scenario 7: reconciliation audit ----------
  console.log('--- Scenario 7: ledger reconciliation (all orders incl. seed) ---');
  const all = await req('GET', '/api/admin/transactions', { token: at });
  const orders = all.data.transactions.filter((o) => o.paid_at);
  // Payout ledger per provider (seeded providers + scenario providers).
  const providerTokens = [salon, contractor, trialProv, stdProv, s4prov, other];
  for (const creds of [
    { email: 'glow@styles.example' }, { email: 'fade@barber.example' }, { email: 'ray@remodel.example' },
  ]) {
    const login = await req('POST', '/api/auth/provider/login', { body: { email: creds.email, password: 'password123' } });
    providerTokens.push({ token: login.data.token });
  }
  let payoutNet = 0, providerShares = 0;
  const seenPayout = new Set();
  for (const p of providerTokens) {
    const po = await payoutsOf(p);
    for (const row of po.payouts) {
      if (seenPayout.has(row.id)) continue;
      seenPayout.add(row.id);
      payoutNet += row.net_cents;
      providerShares += row.fee_cents;
    }
  }
  let charges = 0, customerCollected = 0, refunded = 0, stillSecured = 0;
  for (const o of orders) {
    charges += o.customer_total_cents;
    customerCollected += o.fee_customer_collected_cents;
    refunded += o.refunded_cents;
    if (o.status !== 'refunded') {
      stillSecured += (o.amount_cents - o.released_cents) + (o.fee_customer_cents - o.fee_customer_collected_cents);
    }
  }
  const accounted = payoutNet + providerShares + customerCollected + refunded + stillSecured;
  console.log(`  charges (paid orders)      = ${charges}`);
  console.log(`  payout nets                = ${payoutNet}`);
  console.log(`  provider fee shares        = ${providerShares}`);
  console.log(`  customer fee shares kept   = ${customerCollected}`);
  console.log(`  refunds                    = ${refunded}`);
  console.log(`  still secured              = ${stillSecured}`);
  console.log(`  accounted total            = ${accounted}`);
  check('S7 ledger reconciles to the cent, zero unexplained', accounted === charges,
    `diff=${accounted - charges} cents across ${orders.length} paid orders`);

  console.log('\n--- Scenario 6: timing (simulation) ---');
  for (const t of timings) console.log(`  ${t.label}: ${t.ms} ms`);
  check('S6 all measured transitions under 2s in simulation', timings.every((t) => t.ms < 2000));

  console.log(`\nE2E RESULT: ${results.filter((r) => r.pass).length} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error('E2E crashed:', e); process.exit(2); });
