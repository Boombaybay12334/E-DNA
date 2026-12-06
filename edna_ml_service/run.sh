#!/usr/bin/env bash
cd "$(dirname "$0")"
exec uvicorn app.service:app --host 0.0.0.0 --port 8001
