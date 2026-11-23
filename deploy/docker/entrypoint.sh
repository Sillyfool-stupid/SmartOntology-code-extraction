#!/bin/sh
set -eu
umask 077

# DSH requires a concrete address. Compose publishes this bridge listener on the host.
bind_address=$(node -e '
  const interfaces = require("node:os").networkInterfaces();
  const address = Object.values(interfaces).flat().find(item => item.family === "IPv4" && !item.internal);
  if (!address) throw new Error("Smart-Ontology needs a Docker bridge IPv4 address");
  process.stdout.write(address.address);
')
if [ "${1:-}" = --healthcheck ]; then
  exec node -e '
    fetch("http://" + process.argv[1] + ":3081/api/smart-ontology")
      .then(response => process.exit(response.status === 401 ? 0 : 1), () => process.exit(1));
  ' "$bind_address"
fi

public_url=${SMART_ONTOLOGY_PUBLIC_URL:-http://127.0.0.1:${SMART_ONTOLOGY_PORT:-3081}/}
trusted_host=$(node -e '
  const url = new URL(process.argv[1]);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("SMART_ONTOLOGY_PUBLIC_URL must be an HTTP(S) base URL");
  }
  process.stdout.write(url.host);
' "$public_url")

exec node scripts/start.mjs --host "$bind_address" --public-url "$public_url" --trusted-host "$trusted_host" "$@"
