#!/bin/sh
# Runs the server tests against a local copy of the Worker (wrangler dev, with local D1 + R2 — your
# real Cloudflare data is never touched). Needs Node.js and wrangler.
#   sh server/tests/run.sh
# Set WRANGLER to use a specific wrangler, e.g. WRANGLER=~/.gig-tools/wrangler/node_modules/.bin/wrangler
cd "$(dirname "$0")/.." || exit 1
W="${WRANGLER:-npx wrangler}"
export WRANGLER_SEND_METRICS=false
rm -rf .wrangler/test-state
mkdir -p .wrangler
$W dev --ip 127.0.0.1 --port 8788 --persist-to .wrangler/test-state > .wrangler/test-server.log 2>&1 &
PID=$!
i=0; until curl -s -m 2 http://127.0.0.1:8788/ > /dev/null 2>&1 || [ $i -ge 60 ]; do sleep 1; i=$((i + 1)); done
node tests/booking.test.mjs http://127.0.0.1:8788; STATUS=$?
kill $PID 2> /dev/null; pkill -f "wrangler dev --ip 127.0.0.1 --port 8788" 2> /dev/null
rm -rf .wrangler/test-state
exit $STATUS
