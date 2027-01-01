'use strict';
/**
 * triage.js — AI dispute triage (DRAFT ONLY).
 *
 * Ported and extended from the Phase 0 web MVP (service-escrow-app/triage.js).
 * It reads a disputed order — transaction details, the agreement text, the
 * message thread between customer and provider, and whether completion
 * photos exist — and drafts a recommendation for a HUMAN administrator:
 * 'RELEASE' (pay the provider), 'REFUND' (pay the customer back) or 'SPLIT',
 * with a plain-language explanation.
 *
 * It NEVER decides a dispute and NEVER releases or refunds funds. Only a
 * human admin can do that, in the admin dashboard.
 *
 * The engine is transparent rules so any reviewer can see exactly why a
 * draft came out the way it did.
 */

/**
 * @param {object} order   Row from the orders table.
 * @param {object} ctx     { priorDisputes:number, messages:Array<{sender,body}>,
 *                           hasPhoto:boolean }
 * @returns {{recommendation:string, confidence:string, reasons:string[],
 *            summary:string, score:number, generated_at:string, engine:string}}
 */
function triage(order, ctx) {
  const reasons = [];
  let score = 0; // positive leans RELEASE, negative leans REFUND

  const messages = (ctx && ctx.messages) || [];
  const hasPhoto = !!(ctx && ctx.hasPhoto) || !!order.completion_photo;
  const providerNote = (order.provider_note || '').trim();
  const hasProviderNote = providerNote.length >= 10;
  const dispute = (order.dispute_reason || '').trim();
  const disputeDetailed = dispute.length >= 40;
  const priorDisputes = (ctx && ctx.priorDisputes) || 0;
  const agreement = (order.agreement || '').trim();

  const disputeLower = dispute.toLowerCase();
  const claimsNotDone = /never|didn'?t show|no.?show|not done|didn'?t do|nothing/.test(disputeLower);

  // --- Provider evidence ---
  if (hasPhoto) {
    if (claimsNotDone) {
      // A photo alone cannot prove THIS customer's appointment happened.
      score += 1;
      reasons.push("Provider uploaded a completion photo, but the customer claims the work never happened — a photo by itself does not prove this customer's job was done, so it counts for less here.");
    } else {
      score += 2;
      reasons.push('Provider uploaded a completion photo — there is visual evidence the work was presented as done.');
    }
  } else {
    score -= 2;
    reasons.push('Provider uploaded NO completion photo — there is no visual evidence the work was done.');
  }
  if (hasProviderNote) {
    score += 1;
    reasons.push('Provider left a substantive note describing the completed work.');
  } else if (claimsNotDone) {
    score -= 1;
    reasons.push("Provider left no meaningful description of the completed work — nothing on their side rebuts the customer's claim that it never happened.");
  } else {
    reasons.push('Provider left no meaningful description of the completed work.');
  }

  // --- Agreement ---
  if (agreement.length >= 20) {
    score += 1;
    reasons.push('A written service agreement was recorded before payment, so both sides can be measured against what was actually agreed.');
  } else {
    reasons.push('No detailed written agreement was recorded for this job — expectations may genuinely have differed.');
  }

  // --- Message thread ---
  const customerMsgs = messages.filter((m) => m.sender === 'customer');
  const providerMsgs = messages.filter((m) => m.sender === 'provider');
  const threadText = messages.map((m) => m.body.toLowerCase()).join(' ');
  if (messages.length === 0) {
    reasons.push('Neither side used the message thread — there is no written back-and-forth to weigh.');
  } else {
    reasons.push(`Message thread has ${messages.length} message(s): ${customerMsgs.length} from the customer, ${providerMsgs.length} from the provider.`);
    if (providerMsgs.length === 0) {
      score -= 1;
      reasons.push('The provider never replied in the message thread — silence from the provider weakens their side.');
    }
    if (/thank|looks great|looks good|love it|happy with/.test(threadText) && customerMsgs.length > 0) {
      score += 1;
      reasons.push("The customer's own messages include positive comments about the work, which sits oddly with a full refund.");
    }
    if (/refund|scam|never came|didn'?t show/.test(threadText) && claimsNotDone) {
      reasons.push('The thread echoes the no-show claim — a human should compare timestamps with the completion photo.');
    }
  }

  // --- Customer's stated reason ---
  if (!dispute) {
    score += 1;
    reasons.push('Customer opened a dispute without giving a reason — weakens the dispute.');
  } else if (disputeDetailed) {
    score -= 1;
    reasons.push('Customer gave a detailed written reason for the dispute (40+ characters) — the complaint is specific, not a tap-through.');
  } else {
    reasons.push('Customer gave only a brief dispute reason — specifics are thin on both sides.');
  }
  if (claimsNotDone) {
    score -= 2;
    reasons.push("Customer's reason claims the work was never performed at all — if true, that points to a refund; a human should verify against the photo and any appointment record.");
  }
  if (/happy|great|love|looks good|satisfied/.test(disputeLower)) {
    score += 1;
    reasons.push("Customer's own words include positive comments about the work, which sits oddly with a full refund.");
  }

  // --- History ---
  if (priorDisputes >= 2) {
    score -= 1;
    reasons.push(`This provider has ${priorDisputes} prior disputed/refunded jobs on the platform — a pattern a human should weigh.`);
  } else if (priorDisputes === 0) {
    reasons.push('Provider has no prior disputes on the platform.');
  }

  // --- Amount sanity ---
  if (order.amount_cents >= 50000) {
    reasons.push('This is a high-value job ($500+) — recommend a human reviews the photo closely before any release.');
  }

  let recommendation;
  let confidence;
  if (score >= 3) {
    recommendation = 'RELEASE';
    confidence = 'moderate';
  } else if (score <= -3) {
    recommendation = 'REFUND';
    confidence = 'moderate';
  } else {
    recommendation = 'SPLIT';
    confidence = 'low';
    reasons.push('Evidence is mixed or thin on both sides — a split (partial release / partial refund) is the cautious draft. A human admin records the split arrangement in the resolution note.');
  }

  const summary =
    `Draft summary: ${order.customer_name} paid $${(order.customer_total_cents / 100).toFixed(2)} for "${order.service_title}". ` +
    (hasPhoto ? 'The provider submitted a completion photo. ' : 'The provider submitted no completion photo. ') +
    `The customer disputed, saying: "${dispute || '(no reason given)'}". ` +
    `Rules-based draft recommendation: ${recommendation} (confidence ${confidence}).`;

  reasons.push('DRAFT ONLY: generated by transparent rules in triage.js. A human administrator must review the evidence and decide. This system never decides a dispute or moves money on its own.');

  return { recommendation, confidence, reasons, summary, score, generated_at: new Date().toISOString(), engine: 'rules-v2' };
}

async function countPriorDisputes(pool, providerId, excludeOrderId) {
  const row = await pool.query(
    `SELECT COUNT(*)::int AS n FROM orders
     WHERE provider_id = $1 AND id != $2 AND status IN ('disputed','refunded')`,
    [providerId, excludeOrderId]
  );
  return row.rows[0] ? row.rows[0].n : 0;
}

module.exports = { triage, countPriorDisputes };
