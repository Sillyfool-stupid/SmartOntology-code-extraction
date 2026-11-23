#!/bin/bash
set -eu

mineru-kit api-server --host 127.0.0.1 --port 8000 --tier basic \
  --upload-dir /tmp/mineru-uploads --retention-seconds 3600 &
api=$!
MINERU_WRAPPER_HOST=0.0.0.0 MINERU_WRAPPER_STATE=/tmp/mineru-file-parse python /opt/mineru-wrapper.py &
wrapper=$!

trap 'kill "$api" "$wrapper" 2>/dev/null || true; wait "$api" "$wrapper" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
wait -n "$api" "$wrapper"
