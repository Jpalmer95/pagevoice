#!/usr/bin/env bash
# Start the pagevoice TTS server (defaults to dedicated port 8765, with
# automatic fallback across 8765-8775 if the port is already occupied).
# Activate a venv that already has kokoro + qwen-tts installed, or set PAGEVOICE_VENV.
set -euo pipefail

DEFAULT_PORT=8765
PORT_MIN=8765
PORT_MAX=8775
REQUESTED_PORT="${PORT:-$DEFAULT_PORT}"
AUTO_PORT="${PAGEVOICE_AUTO_PORT:-1}"
VENV="${PAGEVOICE_VENV:-/home/jonathan/dev/calibre-tts-venv}"
RUNTIME_PORT_FILE="${XDG_RUNTIME_DIR:-/tmp}/pagevoice.port"

is_port_free() {
  python3 - "$1" <<'PY'
import socket, sys
port = int(sys.argv[1])
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("127.0.0.1", port))
except OSError:
    sys.exit(1)
finally:
    s.close()
c = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
c.settimeout(0.2)
try:
    if c.connect_ex(("127.0.0.1", port)) == 0:
        sys.exit(1)
finally:
    c.close()
PY
}

CHOSEN_PORT=""
if is_port_free "$REQUESTED_PORT"; then
  CHOSEN_PORT="$REQUESTED_PORT"
elif [[ "$AUTO_PORT" != "0" ]]; then
  for p in $(seq "$PORT_MIN" "$PORT_MAX"); do
    if is_port_free "$p"; then
      CHOSEN_PORT="$p"
      echo "pagevoice: port $REQUESTED_PORT is in use; dynamically selected free port $CHOSEN_PORT" >&2
      break
    fi
  done
fi

if [[ -z "$CHOSEN_PORT" ]]; then
  echo "pagevoice: error — port $REQUESTED_PORT (and dynamic range ${PORT_MIN}-${PORT_MAX}) unavailable" >&2
  exit 1
fi

printf '%s\n' "$CHOSEN_PORT" > "$RUNTIME_PORT_FILE"

if [ -f "$VENV/bin/activate" ]; then
  source "$VENV/bin/activate"
fi

cd "$(dirname "$0")"
exec uvicorn app:app --host 127.0.0.1 --port "$CHOSEN_PORT"
