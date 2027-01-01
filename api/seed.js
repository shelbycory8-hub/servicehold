'use strict';
/**
 * seed.js — sample data for ServiceHold (simulation/test only).
 * Creates: 1 admin, 2 providers, services, and orders across every status:
 * awaiting_payment, secured, completion_submitted, released, disputed,
 * refunded — with sample messages, a sample dispute (with triage draft),
 * a payout, and audit entries.
 *
 * Run: node seed.js   (after the server has created the schema once, or this
 * script will init it itself). Prints the seeded logins and pay links.
 */
require('dotenv').config();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { pool, initDb, audit } = require('./src/db');
const { computeFees, scheduleFor } = require('./src/fees');
const { triage } = require('./src/triage');
const config = require('./src/config');

function token() { return crypto.randomBytes(18).toString('hex'); }

async function main() {
  await initDb();
  const pw = await bcrypt.hash('password123', 10);

  const adminEmail = process.env.ADMIN_EMAIL || 'admin@servicehold.example';
  // UPSERT, not DO NOTHING: re-running the seed must REPAIR a stale admin
  // row (e.g. one created when ADMIN_PASSWORD had a different value) —
  // with DO NOTHING the old password hash survived forever and the seeded
  // admin login failed in every suite.
  await pool.query(
    `INSERT INTO admins (email, password_hash, name) VALUES ($1,$2,$3)
     ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, name=EXCLUDED.name`,
    [adminEmail, await bcrypt.hash(process.env.ADMIN_PASSWORD || 'admin123', 10), 'ServiceHold Admin']);

  const providers = [];
  const defs = [
    { email: 'glow@styles.example', business: 'Glow & Co. Hair Studio', owner: 'Maya Thompson', type: 'Hair salon' },
    { email: 'fade@barber.example', business: 'Fade Factory Barbers', owner: 'Dre Williams', type: 'Barbershop' },
  ];
  for (const d of defs) {
    const r = await pool.query(
      `INSERT INTO providers (email, password_hash, business_name, owner_name, business_type, verification_status, stripe_account_id)
       VALUES ($1,$2,$3,$4,$5,'verified',$6) ON CONFLICT (email) DO UPDATE SET business_name=EXCLUDED.business_name RETURNING *`,
      [d.email, pw, d.business, d.owner, d.type, 'acct_test_' + d.business.replace(/[^a-z]/gi, '').slice(0, 8)]
    );
    providers.push(r.rows[0]);
  }
  const [glow, fade] = providers;
  // Fade Factory is a Pro member (active, inside the intro-pricing window),
  // so their seeded orders carry the Pro fee schedule.
  await pool.query(
    `UPDATE providers SET plan='pro', plan_status='active', pro_started_at=NOW(), intro_ends_at=NOW() + INTERVAL '3 months' WHERE id=$1`,
    [fade.id]
  );
  fade.plan = 'pro'; fade.plan_status = 'active';

  const svc = async (providerId, title, description, price) => {
    const r = await pool.query('INSERT INTO services (provider_id, title, description, price_cents) VALUES ($1,$2,$3,$4) RETURNING *',
      [providerId, title, description, price]);
    return r.rows[0];
  };
  const silk = await svc(glow.id, 'Silk Press + Trim', 'Wash, silk press and trim. About 90 minutes.', 8500);
  const braids = await svc(glow.id, 'Knotless Braids (medium)', 'Medium knotless braids, hair included.', 22000);
  const haircut = await svc(fade.id, 'Haircut + Beard', 'Cut, beard sculpt and hot towel finish.', 4500);

  async function order(providerId, service, customer, amount, agreement) {
    const prov = providerId === fade.id ? fade : glow;
    const sched = scheduleFor(prov, new Date());
    const fees = computeFees(amount, sched.feeConfig);
    const r = await pool.query(
      `INSERT INTO orders (provider_id, service_id, customer_name, customer_email, service_title, agreement,
         amount_cents, fee_payer, fee_schedule, fee_split_customer_percent, fee_total_cents, fee_customer_cents, fee_provider_cents, customer_total_cents, pay_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [providerId, service.id, customer, customer.toLowerCase().replace(/[^a-z]/g, '') + '@example.com',
       service.title, agreement, amount, fees.fee_payer, sched.schedule, sched.feeConfig.splitCustomerPercent,
       fees.fee_total_cents, fees.fee_customer_cents, fees.fee_provider_cents, fees.customer_total_cents, token()]
    );
    await audit(r.rows[0].id, 'system', 'order_created', 'seed');
    return r.rows[0];
  }
  const setStatus = (o, sql, args) => pool.query(`UPDATE orders SET ${sql} WHERE id=$1`, [o.id, ...args]);

  // 1. awaiting_payment
  const o1 = await order(glow.id, silk, 'Jasmine Carter', 8500, 'Silk press and trim, Saturday 11am appointment.');

  // 2. secured
  const o2 = await order(fade.id, haircut, 'Marcus Lee', 4500, 'Haircut and beard, walk-in same day.');
  await setStatus(o2, `status='secured', paid_at=NOW(), stripe_payment_intent_id='sim_pi_seed2'`, []);

  // 3. completion_submitted
  const o3 = await order(glow.id, braids, 'Tiana Brooks', 22000, 'Medium knotless braids, hair included, up to waist length.');
  await setStatus(o3, `status='completion_submitted', paid_at=NOW(), completed_at=NOW(), provider_note='Finished — waist-length knotless braids, edges laid, photos attached.'`, []);

  // 4. released (+ payout)
  const o4 = await order(fade.id, haircut, 'Chris Johnson', 4500, 'Haircut and beard.');
  const net4 = o4.amount_cents - o4.fee_provider_cents;
  await pool.query('UPDATE orders SET released_cents=$1, fee_customer_collected_cents=$2 WHERE id=$3',
    [o4.amount_cents, o4.fee_customer_cents, o4.id]);
  await setStatus(o4, `status='released', paid_at=NOW(), completed_at=NOW(), released_at=NOW(), stripe_transfer_id='sim_tr_seed4'`, []);
  await pool.query('INSERT INTO payouts (provider_id, order_id, gross_cents, fee_cents, net_cents, stripe_transfer_id, simulated) VALUES ($1,$2,$3,$4,$5,$6,TRUE)',
    [fade.id, o4.id, o4.amount_cents, o4.fee_provider_cents, net4, 'sim_tr_seed4']);
  await audit(o4.id, 'customer', 'customer_confirmed_release', 'seed');

  // 5. disputed (with messages + triage draft)
  const o5 = await order(glow.id, silk, 'Alicia Gomez', 8500, 'Silk press and trim, Friday 2pm appointment.');
  await setStatus(o5, `status='disputed', paid_at=NOW(), dispute_status='open',
     dispute_reason='I had a 2pm appointment and the stylist never showed up. I waited 40 minutes and had to leave. I want my money back.'`, []);
  await pool.query('INSERT INTO messages (order_id, sender, body) VALUES ($1,$2,$3)',
    [o5.id, 'customer', 'Hi, I am outside the studio and nobody is here. My appointment was at 2.']);
  await pool.query('INSERT INTO messages (order_id, sender, body) VALUES ($1,$2,$3)',
    [o5.id, 'customer', 'It is 2:40 now and I have to leave. Please refund me.']);
  const d5 = await pool.query('INSERT INTO disputes (order_id, reason) VALUES ($1,$2) RETURNING *',
    [o5.id, 'I had a 2pm appointment and the stylist never showed up. I waited 40 minutes and had to leave. I want my money back.']);
  const msgs5 = (await pool.query('SELECT * FROM messages WHERE order_id=$1 ORDER BY id', [o5.id])).rows;
  const fresh5 = (await pool.query('SELECT * FROM orders WHERE id=$1', [o5.id])).rows[0];
  const draft = triage(fresh5, { priorDisputes: 0, messages: msgs5, hasPhoto: false });
  await pool.query('UPDATE disputes SET triage_recommendation=$1, triage_confidence=$2, triage_reasons=$3 WHERE id=$4',
    [draft.recommendation, draft.confidence, JSON.stringify(draft.reasons), d5.rows[0].id]);
  await audit(o5.id, 'customer', 'dispute_opened', 'seed');

  // 6. refunded
  const o6 = await order(fade.id, haircut, 'Devon Parker', 4500, 'Haircut and beard, Sunday appointment.');
  await pool.query('UPDATE orders SET refunded_cents=$1 WHERE id=$2', [o6.customer_total_cents, o6.id]);
  await setStatus(o6, `status='refunded', paid_at=NOW(), refunded_at=NOW(), stripe_refund_id='sim_re_seed6',
     dispute_status='resolved_refund', resolution_note='Barber had a family emergency; admin refunded in full. No fee kept.'`, []);

  // 7. Contractor milestone job — $6,000 kitchen remodel, funded in full,
  // 50% ($3,000) milestone release confirmed; $3,000 still secured.
  const rayRes = await pool.query(
    `INSERT INTO providers (email, password_hash, business_name, owner_name, business_type, verification_status, stripe_account_id)
     VALUES ($1,$2,$3,$4,$5,'verified',$6) ON CONFLICT (email) DO UPDATE SET business_name=EXCLUDED.business_name RETURNING *`,
    ['ray@remodel.example', pw, "Ray's Remodeling", 'Ray Delgado', 'General contractor', 'acct_test_RaysRemo']
  );
  const ray = rayRes.rows[0];
  const remodelSvc = await svc(ray.id, 'Kitchen Remodel', 'Full kitchen remodel: cabinets, counters, flooring. Milestone billing.', 600000);
  const o7 = await order(ray.id, remodelSvc, 'The Henderson Family', 600000,
    'Kitchen remodel, $6,000 total. 50% releases at midpoint (cabinets installed), balance on final walkthrough.');
  // Release math for the $3,000 milestone (standard schedule, split 50/50):
  // fee on 300000 = 100 + 3% = 9100; provider share 4550; customer share 4550
  // drawn from the prepaid pool; transfer = 300000 - 4550 = 295450.
  const rel7 = await pool.query(
    `INSERT INTO release_requests (order_id, amount_cents, percent, note, status, fee_total_cents,
       fee_customer_cents, fee_provider_cents, fee_customer_collected_cents, stripe_transfer_id, confirmed_at)
     VALUES ($1,300000,50,'Midpoint: cabinets installed, counters templated.','confirmed',9100,4550,4550,4550,'sim_tr_seed7',NOW()) RETURNING *`,
    [o7.id]
  );
  await pool.query(
    `UPDATE orders SET status='partially_released', paid_at=NOW(), released_cents=300000,
       fee_customer_collected_cents=4550 WHERE id=$1`, [o7.id]);
  await pool.query(
    `INSERT INTO payouts (provider_id, order_id, release_request_id, gross_cents, fee_cents, net_cents, stripe_transfer_id, simulated)
     VALUES ($1,$2,$3,300000,4550,295450,'sim_tr_seed7',TRUE)`,
    [ray.id, o7.id, rel7.rows[0].id]);
  await audit(o7.id, 'customer', 'customer_confirmed_partial_release', 'seed: 50% milestone');
  await audit(o6.id, 'system', 'payment_refunded', 'seed');

  console.log('Seed complete.');
  console.log('Admin login:    ', adminEmail, '/', process.env.ADMIN_PASSWORD || 'admin123');
  console.log('Provider login: ', 'glow@styles.example / password123');
  console.log('Provider login: ', 'fade@barber.example / password123');
  console.log('Provider login: ', 'ray@remodel.example / password123 (contractor, milestone demo)');
  for (const o of [o1, o2, o3, o4, o5, o6, o7]) {
    const fresh = (await pool.query('SELECT status, pay_token FROM orders WHERE id=$1', [o.id])).rows[0];
    console.log(`Order #${o.id} [${fresh.status}] pay link: ${config.publicBaseUrl}/pay/${fresh.pay_token}`);
  }
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { runSeed: main };
