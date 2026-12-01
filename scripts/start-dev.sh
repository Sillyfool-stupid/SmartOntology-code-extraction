#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="${SMART_ONTOLOGY_DEV_CONFIG:-$ROOT_DIR/deploy/local/dev.env}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  printf 'Missing local config: %s\n' "$CONFIG_FILE" >&2
  printf 'Create it first:\n  cp deploy/local/dev.env.example deploy/local/dev.env\n' >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$CONFIG_FILE"
set +a

if [[ -z "${JOERN_HOME:-}" ]]; then
  printf 'JOERN_HOME is not set in %s\n' "$CONFIG_FILE" >&2
  exit 1
fi
if [[ ! -x "$JOERN_HOME/joern" ]]; then
  printf 'Joern executable not found or not executable: %s/joern\n' "$JOERN_HOME" >&2
  exit 1
fi

if [[ -z "${JAVA_HOME:-}" ]]; then
  printf 'JAVA_HOME is not set in %s\n' "$CONFIG_FILE" >&2
  exit 1
fi
if [[ ! -x "$JAVA_HOME/bin/java" ]]; then
  printf 'Java executable not found or not executable: %s/bin/java\n' "$JAVA_HOME" >&2
  exit 1
fi
export PATH="$JAVA_HOME/bin:$PATH"

if [[ -z "${SMART_ONTOLOGY_PYTHON:-}" && -x "$ROOT_DIR/.venv/bin/python" ]]; then
  export SMART_ONTOLOGY_PYTHON="$ROOT_DIR/.venv/bin/python"
fi

PORT="${SMART_ONTOLOGY_PORT:-3081}"
printf 'Starting Smart-Ontology with %s on port %s\n' "$CONFIG_FILE" "$PORT"
cd "$ROOT_DIR"
exec npm run dev -- --port "$PORT"
