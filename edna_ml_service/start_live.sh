#!/usr/bin/env bash
set -e
cd "$HOME/edna_ml_service"

# 1. Start the ML FastAPI server in the background
"$HOME/miniforge3/envs/edna-core/bin/python" -m uvicorn app.service:app --host 127.0.0.1 --port 8001 &
UVICORN_PID=$!

# Automatically stop uvicorn when you press Ctrl+C
trap "kill $UVICORN_PID 2>/dev/null || true" EXIT

sleep 2

# 2. Start ngrok on your permanent static domain
ngrok http --domain=earthlike-schedule-preset.ngrok-free.dev 8001
