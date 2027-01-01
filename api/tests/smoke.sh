#!/usr/bin/env bash
# ServiceHold API smoke tests — run against a seeded dev server:
#   node src/dev-run.js   (terminal 1)
#   bash tests/smoke.sh   (terminal 2)
set -u
BASE=${BASE:-http://localhost:3200}
PASS=0; FAIL=0
check() { # check <name> <expected-substring> <actual>
  if [[ "$3" == *"$2"* ]]; then echo "PASS: $1"; PASS=$((PASS+1)); else echo "FAIL: $1 — expected to contain [$2], got: $3"; FAIL=$((FAIL+1)); fi
}

echo "--- Happy path: register provider -> order -> pay -> photo -> confirm -> released ---"
UNIQ=$(date +%s%N)
REG=$(curl -s -X POST $BASE/api/auth/provider/register -H 'Content-Type: application/json' \
  -d "{\"email\":\"smoke+$UNIQ@salon.example\",\"password\":\"password123\",\"business_name\":\"Smoke Test Salon\"}")
PTOKEN=$(echo "$REG" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
check "provider register returns token" '"token"' "$REG"

ORDER=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Smoke Customer","customer_email":"smoke@example.com","service_title":"Silk Press","agreement":"Silk press, Friday 2pm.","amount_cents":10000}')
check "order created" '"pay_url"' "$ORDER"
# $100.00 at 3% + $2.00 flat = $5.00 fee; split 50/50 => customer share 250, provider share 250
check "fee snapshot total 500" '"fee_total_cents":500' "$ORDER"
check "fee snapshot customer share 250" '"fee_customer_cents":250' "$ORDER"
check "fee snapshot provider share 250" '"fee_provider_cents":250' "$ORDER"
check "customer total 10250" '"customer_total_cents":10250' "$ORDER"
PAYTOKEN=$(echo "$ORDER" | sed -n 's/.*"pay_token":"\([^"]*\)".*/\1/p')
OID=$(echo "$ORDER" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)

VIEW=$(curl -s $BASE/api/pay/$PAYTOKEN)
check "pay page shows Transaction fee line" '"label":"Transaction fee"' "$VIEW"
check 'pay page total is 102.50' '"total":"$102.50"' "$VIEW"

CHARGE=$(curl -s -X POST $BASE/api/pay/$PAYTOKEN/charge)
check "simulation charge secures payment" '"simulated":true' "$CHARGE"
VIEW2=$(curl -s $BASE/api/pay/$PAYTOKEN)
check "status secured after charge" '"status":"secured"' "$VIEW2"

echo "1x1 pixel test photo" > /tmp/photo.txt
printf '\xff\xd8\xff\xe0testjpeg' > /tmp/test.jpg
PHOTO=$(curl -s -X POST $BASE/api/provider/orders/$OID/photo -H "Authorization: Bearer $PTOKEN" -F photo=@/tmp/test.jpg)
check "photo upload ok" '"ok":true' "$PHOTO"
COMP=$(curl -s -X POST $BASE/api/provider/orders/$OID/complete -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' -d '{"note":"All done, photos attached for review."}')
check "completion submitted" '"ok":true' "$COMP"
CONF=$(curl -s -X POST $BASE/api/pay/$PAYTOKEN/confirm)
check "customer confirm releases" '"status":"released"' "$CONF"
PAYOUTS=$(curl -s $BASE/api/provider/payouts -H "Authorization: Bearer $PTOKEN")
check "payout itemizes provider fee deduction 250" '"fee_cents":250' "$PAYOUTS"
check "payout net 9750" '"net_cents":9750' "$PAYOUTS"

echo "--- Dispute path: pay -> dispute -> admin triage draft -> admin refund (full, incl. fee share) ---"
ORDER2=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Unhappy Customer","service_title":"Silk Press","agreement":"Silk press, Friday 2pm appointment.","amount_cents":10000}')
PAYTOKEN2=$(echo "$ORDER2" | sed -n 's/.*"pay_token":"\([^"]*\)".*/\1/p')
OID2=$(echo "$ORDER2" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
curl -s -X POST $BASE/api/pay/$PAYTOKEN2/charge > /dev/null
curl -s -X POST $BASE/api/pay/$PAYTOKEN2/messages -H 'Content-Type: application/json' -d '{"body":"Hi, I am at the studio and nobody is here."}' > /dev/null
DISP=$(curl -s -X POST $BASE/api/pay/$PAYTOKEN2/dispute -H 'Content-Type: application/json' \
  -d '{"reason":"The stylist never showed up for my 2pm appointment. I waited 40 minutes and had to leave. I want a full refund."}')
check "dispute opened" '"ok":true' "$DISP"

ALOGIN=$(curl -s -X POST $BASE/api/auth/admin/login -H 'Content-Type: application/json' -d '{"email":"admin@servicehold.example","password":"admin123"}')
ATOKEN=$(echo "$ALOGIN" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
check "admin login" '"token"' "$ALOGIN"
TRIAGE=$(curl -s -X POST $BASE/api/admin/transactions/$OID2/triage -H "Authorization: Bearer $ATOKEN")
check "triage drafts REFUND for no-show without photo" '"recommendation":"REFUND"' "$TRIAGE"
RES=$(curl -s -X POST $BASE/api/admin/transactions/$OID2/resolve -H "Authorization: Bearer $ATOKEN" -H 'Content-Type: application/json' -d '{"decision":"refund","note":"Verified no-show. Full refund including the customer fee share; no fee kept."}')
check "admin resolve refund ok" '"ok":true' "$RES"
VIEW3=$(curl -s $BASE/api/pay/$PAYTOKEN2)
check "order refunded" '"status":"refunded"' "$VIEW3"
AUDIT=$(curl -s "$BASE/api/admin/transactions/$OID2" -H "Authorization: Bearer $ATOKEN")
check "audit log records refund" 'payment_refunded' "$AUDIT"

echo "--- Pro tier: Pro member rates + free trial rates ---"
FLOGIN=$(curl -s -X POST $BASE/api/auth/provider/login -H 'Content-Type: application/json' -d '{"email":"fade@barber.example","password":"password123"}')
FTOKEN=$(echo "$FLOGIN" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
PORDER=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $FTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Pro Customer","service_title":"Haircut + Beard","agreement":"Cut and beard.","amount_cents":10000}')
check "pro schedule applied" '"fee_schedule":"pro"' "$PORDER"
check "pro fee total 300 (200 flat + 1%)" '"fee_total_cents":300' "$PORDER"
check "pro fee split 150/150" '"fee_customer_cents":150' "$PORDER"

TREG=$(curl -s -X POST $BASE/api/auth/provider/register -H 'Content-Type: application/json' \
  -d "{\"email\":\"trial+$UNIQ@salon.example\",\"password\":\"password123\",\"business_name\":\"Trial Salon\"}")
TTOKEN=$(echo "$TREG" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
TRIAL=$(curl -s -X POST $BASE/api/provider/plan/trial -H "Authorization: Bearer $TTOKEN")
check "trial starts" '"plan_status":"trial"' "$TRIAL"
TORDER=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $TTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Trial Customer","service_title":"Braids","agreement":"Braids Saturday.","amount_cents":10000}')
check "trial jobs use pro rates" '"fee_total_cents":300' "$TORDER"
STD=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Std Customer","service_title":"Silk Press","agreement":"Press.","amount_cents":10000}')
check "standard provider keeps standard rates" '"fee_total_cents":500' "$STD"

echo '--- Milestone path: 1000-dollar funded job, 50% partial release, then remainder ---'
MORDER=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Milestone Customer","service_title":"Bathroom Remodel","agreement":"$1,000 job. 50% at midpoint, balance at completion.","amount_cents":100000}')
MPAY=$(echo "$MORDER" | sed -n 's/.*"pay_token":"\([^"]*\)".*/\1/p')
MOID=$(echo "$MORDER" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
curl -s -X POST $BASE/api/pay/$MPAY/charge > /dev/null
REL=$(curl -s -X POST $BASE/api/provider/orders/$MOID/releases -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' -d '{"percent":50,"note":"Midpoint reached."}')
check "release request created" '"status":"pending"' "$REL"
RID=$(echo "$REL" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
CONF2=$(curl -s -X POST $BASE/api/pay/$MPAY/releases/$RID/confirm)
check "partial release -> partially_released" '"status":"partially_released"' "$CONF2"
check "remaining is 50000" '"remaining_cents":50000' "$CONF2"
MPAYOUTS=$(curl -s $BASE/api/provider/payouts -H "Authorization: Bearer $PTOKEN")
# fee on $500 release = 200 + 3% = 1700; provider share 850; net = 49150
check "partial payout net 49150" '"net_cents":49150' "$MPAYOUTS"
REL2=$(curl -s -X POST $BASE/api/provider/orders/$MOID/releases -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' -d '{"amount_cents":50000,"note":"Final walkthrough done."}')
RID2=$(echo "$REL2" | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
CONF3=$(curl -s -X POST $BASE/api/pay/$MPAY/releases/$RID2/confirm)
check "final release -> released" '"status":"released"' "$CONF3"
check "remaining is 0" '"remaining_cents":0' "$CONF3"

echo "--- Job amount cap ---"
TOOBIG=$(curl -s -X POST $BASE/api/provider/orders -H "Authorization: Bearer $PTOKEN" -H 'Content-Type: application/json' \
  -d '{"customer_name":"Big Job","service_title":"Whole House","agreement":"Too big.","amount_cents":1000001}')
check "over-cap order rejected with clear error" 'per-job limit' "$TOOBIG"

echo "--- Guards ---"
BAD=$(curl -s $BASE/api/pay/deadbeefdeadbeef)
check "bad token 404" 'not found' "$BAD"
NOAUTH=$(curl -s $BASE/api/provider/orders)
check "provider routes require auth" 'Missing bearer token' "$NOAUTH"

echo ""
echo "RESULT: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
