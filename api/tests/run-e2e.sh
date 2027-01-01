#!/usr/bin/env bash
# Boot a FRESH seeded backend on port 3300 (simulation mode), run the E2E
# suite against it, and shut it down. The main dev server on 3200 (if any)
# is untouched.
set -u
cd "$(dirname "$0")/.."
PORT=3300 PUBLIC_BASE_URL=http://localhost:3300 node src/dev-run.js > /tmp/sh-e2e-server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null' EXIT
for i in $(seq 1 30); do
  curl -s http://localhost:3300/api/health > /dev/null && break
  sleep 1
done
BASE=http://localhost:3300 node tests/e2e.js
