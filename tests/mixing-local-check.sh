#!/usr/bin/env bash
# Local end-to-end check of /mixing with placeholder audio (never production).
# Needs a finished `npm run build`. Starts `next start` on a free local port
# with a throw-away store, then runs:
#   e2e  two sessions + anonymous client, then again after a server restart
#   ui   headless browser (phone, iPad, desktop widths, A/B switching,
#        multitrack player on the synthetic stems of tests/fixtures/mixing-stems)
#   hoermix  Hörmix upload with the real tool into a local audio dir, import,
#        access rules, seek past 3 MiB, download, notes, sharing; then the
#        browser view (needs playwright-core from the ui stage)
# Usage: bash tests/mixing-local-check.sh [e2e] [ui] [hoermix]   (default: all)
# Env: MIXING_CHECK_DIR (work dir, default mktemp), MIXING_CHECK_PORT (3197),
#      PW_DIR (dir for playwright-core, default $MIXING_CHECK_DIR/pw),
#      PW_EXE (optional browser executable), PW_ENGINES ("chromium" or "chromium webkit").
set -u
cd "$(dirname "$0")/.." || exit 2
STAGES="${*:-e2e ui hoermix}"
PORT="${MIXING_CHECK_PORT:-3197}"
BASE="http://localhost:$PORT"
WORK="${MIXING_CHECK_DIR:-$(mktemp -d)}"
mkdir -p "$WORK"
ADMIN_PW=local-Admin-Fixture-2468-abc   # local fixtures, same as tests/mixing-e2e.mjs
BAND_PW=local-Band-Fixture-1357
unset VERCEL VERCEL_ENV
has() { case " $STAGES " in *" $1 "*) return 0 ;; esac; return 1; }
step() { echo; echo "=== $1 $(date +%T)"; }

TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
DIGEST=$(node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" "$TOKEN")
SERVER=
# Ids listed here are served as replaced in the folder after the import.
REPLACED="$WORK/replaced.json"
start_server() { # <store dir> <log name>
  if curl -s -o /dev/null "$BASE/"; then echo "port $PORT is busy"; return 1; fi
  echo "[]" > "$REPLACED"
  MIXING_STORE_DIR="$1" MIXING_SOURCE=placeholder MIXING_SETUP_TOKEN_SHA256="$DIGEST" MIXING_STEM_FIXTURES="$PWD/tests/fixtures/mixing-stems" \
    MIXING_PLACEHOLDER_REPLACED="$REPLACED" MIXING_AUDIO_DIR="${HM_AUDIO:-}" \
    node node_modules/next/dist/bin/next start -p "$PORT" > "$WORK/server-$2.log" 2>&1 &
  SERVER=$!
  for _ in $(seq 90); do
    curl -s -o /dev/null "$BASE/mixing" && return 0
    sleep 1
  done
  echo "server did not start"; tail -20 "$WORK/server-$2.log"; return 1
}
stop_server() {
  [ -n "$SERVER" ] || return 0
  kill "$SERVER" 2>/dev/null
  wait "$SERVER" 2>/dev/null
  if curl -s -o /dev/null "$BASE/" && command -v taskkill > /dev/null; then # Windows fallback
    pid=$(netstat -ano | tr -s ' ' | grep -E "TCP [^ ]+:$PORT [^ ]+ LISTENING" | awk '{print $NF}' | head -1)
    [ -n "$pid" ] && taskkill //F //PID "$pid" > /dev/null 2>&1
  fi
  SERVER=
  sleep 1
}
trap stop_server EXIT
setup() {
  curl -s -o /dev/null -w "setup %{http_code}\n" -X POST "$BASE/api/mixing/setup" -H "authorization: Bearer $TOKEN" \
    -H "content-type: application/json" --data "{\"adminPassword\":\"$ADMIN_PW\",\"bandPassword\":\"$BAND_PW\"}"
}
rc=0

if has e2e; then
  step e2e-phase1
  rm -rf "$WORK/store"; mkdir -p "$WORK/store"
  start_server "$WORK/store" p1 || exit 20
  MIXING_E2E_BASE=$BASE MIXING_E2E_TOKEN=$TOKEN MIXING_E2E_STATE=$WORK/state.json MIXING_E2E_REPLACED=$REPLACED MIXING_E2E_STORE=$WORK/store node tests/mixing-e2e.mjs phase1 || rc=21
  stop_server
  step e2e-phase2-after-restart
  start_server "$WORK/store" p2 || exit 22
  MIXING_E2E_BASE=$BASE MIXING_E2E_STATE=$WORK/state.json node tests/mixing-e2e.mjs phase2 || rc=23
  stop_server
  grep -iE "error|warn" "$WORK"/server-p*.log | head -20
fi

if has ui; then
  step ui
  PW_DIR="${PW_DIR:-$WORK/pw}"
  if [ ! -d "$PW_DIR/node_modules/playwright-core" ]; then
    mkdir -p "$PW_DIR" && (cd "$PW_DIR" && npm init -y > /dev/null && npm install --no-audit --no-fund playwright-core@1 > /dev/null) || exit 30
  fi
  for engine in ${PW_ENGINES:-chromium}; do
    if [ -z "${PW_EXE:-}" ]; then (cd "$PW_DIR" && npx --no-install playwright-core install "$engine" > /dev/null) || { echo "browser $engine not installable"; rc=31; continue; }; fi
    rm -rf "$WORK/ui-store"; mkdir -p "$WORK/ui-store"
    start_server "$WORK/ui-store" "ui-$engine" || exit 32
    setup
    node tests/mixing-ui.mjs "$BASE" "$ADMIN_PW" "$BAND_PW" "$WORK/shots" "$PW_DIR" "$engine" || rc=33
    stop_server
  done
  echo "screenshots: $WORK/shots"
fi

if has hoermix; then
  step hoermix
  rm -rf "$WORK/hm-store" "$WORK/hm-audio" "$WORK/hoermix-export"; mkdir -p "$WORK/hm-store" "$WORK/hm-audio"
  HM_AUDIO="$WORK/hm-audio" start_server "$WORK/hm-store" hoermix || exit 40
  setup
  node tests/mixing-hoermix-e2e.mjs "$BASE" "$ADMIN_PW" "$BAND_PW" "$WORK" || rc=41
  HM_PW="${PW_DIR:-$WORK/pw}"
  if [ -d "$HM_PW/node_modules/playwright-core" ]; then
    node tests/mixing-hoermix-ui.mjs "$BASE" "$ADMIN_PW" "$BAND_PW" "$WORK/shots" "$HM_PW" "$WORK" || rc=42
  else
    echo "hoermix browser check skipped: no playwright-core (run the ui stage too)"; rc=43
  fi
  stop_server
  grep -iE "error|warn" "$WORK/server-hoermix.log" | head -20
fi
echo; echo "=== done rc=$rc"
exit $rc
