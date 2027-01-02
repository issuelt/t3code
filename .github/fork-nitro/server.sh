#!/usr/bin/env bash
# Starts a T3 server from this checkout with a fresh data folder, the showcase fixture
# project and the Replay (dev) provider, then prints an emulator pairing URL.
# Usage: server.sh <start|stop|up|pair> <base-dir> <port>
# Run it from the root of the checkout under test.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
seed="$here/seed.ts"

command="$1"
base="$2"
port="$3"
pid_file="$base/server.pid"
log="$base/server.log"

stop() {
  if [ -f "$pid_file" ]; then
    pid="$(cat "$pid_file")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 30); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    rm -f "$pid_file"
  fi
}

start() {
  # VITE_DEV_SERVER_URL makes a source server register the free Replay (dev) provider.
  # The imports answer a made-up usage limit source, so the usage widget has accounts to show, and the
  # hosted speech provider with a made-up tone, so read aloud needs no key.
  VITE_DEV_SERVER_URL=http://127.0.0.1:5733 node --import "$here/made-up-limits.mjs" --import "$here/made-up-speech.mjs" \
    apps/server/src/bin.ts serve \
    --host 0.0.0.0 --port "$port" --base-dir "$base" --no-browser --log-level info \
    "$workspace" >>"$log" 2>&1 &
  echo $! >"$pid_file"
  for _ in $(seq 120); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$port/"; then return 0; fi
    kill -0 "$(cat "$pid_file")" 2>/dev/null || { tail -50 "$log"; exit 1; }
    sleep 1
  done
  tail -50 "$log"
  echo "The server did not start." >&2
  exit 1
}

# Each pairing code works once, so the upgrade check mints its own for the old app.
pair() {
  credential="$(NO_COLOR=1 node apps/server/src/bin.ts auth pairing create --base-dir "$base" --json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s.slice(s.indexOf("{"),s.lastIndexOf("}")+1));process.stdout.write(j.credential)})')"
  echo "http://10.0.2.2:$port/#token=$credential"
}

case "$command" in
  stop) stop ;;
  start)
    mkdir -p "$base"
    workspace="$(node "$seed" workspace "$base")"
    mkdir -p "$workspace"
    start
    node "$seed" seed "$base" "${4:-}"
    # Fixture threads move into V2 at startup, so restart once after seeding.
    stop
    start
    pair
    ;;
  # Starts it again on the same data, without seeding.
  up)
    workspace="$(node "$seed" workspace "$base")"
    start
    ;;
  pair) pair ;;
  *) echo "Usage: $0 <start|stop|up|pair> <base-dir> <port>" >&2; exit 2 ;;
esac
