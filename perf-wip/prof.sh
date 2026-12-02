#!/bin/sh
# Usage: prof.sh <label> [build]
S=/local/home/angryang/.kiro/crew/scratch/07b9d3ef
W=$S/vroom
N=$HOME/.local/share/mise/installs/node/22.22.3/bin
OUT=$S/prof-$1
mkdir -p "$OUT"
export DATABASE_URL=$S/vitals.db
if [ ! -f "$S/seed.json" ]; then
  (cd "$W/backend" && bun run db:seed > "$S/seed.log" 2>&1 && bun ../frontend/scripts/web-vitals-seed.mjs > "$S/seed.json") || exit 3
fi
SESSION=$(jq -r .session "$S/seed.json")
if [ "$2" = build ]; then
  (cd "$W/frontend" && PATH="$N:$PATH" npx vite build --sourcemap > "$OUT/build.log" 2>&1) || exit 4
fi
cd "$W/backend"
PORT=3417 HOST=127.0.0.1 FRONTEND_URL=http://127.0.0.1:5417 CORS_ORIGINS=http://127.0.0.1:5417 \
  DISABLE_RATE_LIMIT=true LOG_LEVEL=warn bun src/index.ts > "$OUT/backend.log" 2>&1 &
BPID=$!
cd "$W/frontend"
PORT=5417 HOST=127.0.0.1 PUBLIC_API_URL=http://127.0.0.1:3417 PATH="$N:$PATH" node build > "$OUT/frontend.log" 2>&1 &
FPID=$!
trap 'kill $BPID $FPID 2>/dev/null; wait 2>/dev/null' EXIT
curl --retry 30 --retry-delay 1 --retry-all-errors -fsS -o /dev/null http://127.0.0.1:3417/api/v1/auth/me -b "auth_session=$SESSION"
curl --retry 30 --retry-delay 1 --retry-all-errors -fsS -o /dev/null http://127.0.0.1:5417/auth
VITALS_BASE_URL=http://127.0.0.1:5417 VITALS_SESSION="$SESSION" OUT="$OUT" RUNS="${RUNS:-7}" PROFILE="${PROFILE:-0}" \
  VITALS_CHROMIUM="$HOME/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell" \
  PATH="$N:$PATH" node zz-profile.mjs 2>&1 | tee "$OUT/prof.log" | tail -12
