#!/usr/bin/env bash
# Boot a FRESH seeded backend on port 3400 (simulation mode) WITH
# MFA_ENC_KEY configured, run the admin MFA suite against it, verify the
# structured MFA log events were emitted, and shut everything down.
# The main dev server on 3200 (if any) is untouched.
set -u
cd "$(dirname "$0")/.."
LOG=/tmp/sh-mfa-server.log
export JWT_SECRET=mfa-test-secret
PORT=3400 PUBLIC_BASE_URL=http://localhost:3400 DATABASE_URL= STRIPE_SECRET_KEY= \
  MFA_ENC_KEY=$(node -e "console.log(Buffer.alloc(32,7).toString('base64'))") \
  node src/dev-run.js > "$LOG" 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT
for i in $(seq 1 30); do
  curl -s http://localhost:3400/api/health > /dev/null && break
  sleep 1
done
BASE=http://localhost:3400 node tests/mfa.test.js
TEST_RC=$?
echo ""
echo "--- Structured MFA log events in server log ---"
LOG_OK=1
for ev in admin_mfa_verified admin_mfa_failed admin_recovery_used; do
  if grep -q "\"event\":\"$ev\"" "$LOG"; then
    echo "PASS: log contains $ev"
  else
    echo "FAIL: log is missing $ev"
    LOG_OK=0
  fi
done
[[ $TEST_RC -eq 0 && $LOG_OK -eq 1 ]]
