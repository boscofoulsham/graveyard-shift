#!/usr/bin/env bash
# Demo run against the bundled fake agent with a fake clock, so a night of
# waiting plays out in a second. No real agent, account or network is used.
# Used by demo.tape and for the README terminal block.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
cd "$work"
export TZ=UTC
export GRAVEYARD_SHIFT_FAKE_NOW="2026-12-01T23:10:00Z"
export FAKE_AGENT_STATE="$work/.fake"
export FAKE_AGENT_SCENARIO="limit,success+mark"
export FAKE_RESET="3am (UTC)"
node "$here/bin/graveyard-shift.js" run --agent claude \
  --bin "$here/test/fixtures/fake-agent.js" \
  --until 07:00 --done-when "test -f .fake/done.marker" \
  -- "Fix the failing tests in src/" --permission-mode acceptEdits
