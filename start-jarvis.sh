#!/bin/bash
# One-step JARVIS launcher: backend + frontend + Chrome. Ctrl-C stops everything.
cd "$(dirname "$0")" || exit 1
export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH

if [ ! -f cert.pem ] || [ ! -f key.pem ]; then
  echo "Generating self-signed certificate..."
  openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes -subj '/CN=localhost' || exit 1
fi

PYTHON=python
[ -x .venv/bin/python ] && PYTHON=.venv/bin/python

BACKEND_LOG=/tmp/jarvis-backend.log
FRONTEND_LOG=/tmp/jarvis-frontend.log
PIDS=()

cleanup() {
  trap - EXIT INT TERM
  echo "Stopping JARVIS..."
  for pid in "${PIDS[@]}"; do
    # Kill each child's whole process group (npm spawns vite as a grandchild).
    kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null
  done
  wait 2>/dev/null
}
trap cleanup EXIT
trap 'exit 130' INT TERM

set -m  # job control: each background job gets its own process group

"$PYTHON" server.py --host 127.0.0.1 >"$BACKEND_LOG" 2>&1 &
PIDS+=($!)
(cd frontend && exec npm run dev) >"$FRONTEND_LOG" 2>&1 &
PIDS+=($!)

echo "Backend log:  $BACKEND_LOG"
echo "Frontend log: $FRONTEND_LOG"
echo "Waiting for http://localhost:5173 ..."
until curl -s -o /dev/null http://localhost:5173; do
  for pid in "${PIDS[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "A process exited early; check the logs above." >&2
      exit 1
    fi
  done
  sleep 1
done

open -a "Google Chrome" http://localhost:5173
echo "JARVIS is running. Press Ctrl-C to stop."
wait
