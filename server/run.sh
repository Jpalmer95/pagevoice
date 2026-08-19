#!/usr/bin/env bash
# Start the pagevoice TTS server (defaults to port 8000).
# Activate a venv that already has kokoro + qwen-tts installed, or set PAGEPVOICE_VENV.
set -euo pipefail

PORT="${PORT:-8000}"
VENV="${PAGEVOICE_VENV:-/home/jonathan/dev/calibre-tts-venv}"

if [ -f "$VENV/bin/activate" ]; then
  source "$VENV/bin/activate"
fi

cd "$(dirname "$0")"
exec uvicorn app:app --host 127.0.0.1 --port "$PORT"
