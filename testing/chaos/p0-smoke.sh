#!/usr/bin/env bash
# Phase 0 chaos test: the whole stack starts, migrations run first, the schema exists.
# Non-destructive: keeps your database volume. For a truly fresh start run `npm run db:reset` first.
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "FAIL: $*"; exit 1; }

out=$(docker compose up -d --build --wait api worker dispatcher fake-llm fake-email fake-web phoenix-tools 2>&1) || fail "compose up failed:\n$out"

[ "$(docker compose ps -a migrate --format '{{.ExitCode}}')" = "0" ] || fail "migrate did not exit 0"
[ "$(docker compose ps worker --status running -q | wc -l)" -eq 3 ] || fail "expected 3 running workers"
for svc in api dispatcher fake-llm fake-email fake-web phoenix-tools; do
  [ -n "$(docker compose ps "$svc" --status running -q)" ] || fail "$svc is not running"
done

tables=$(docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
  "SELECT string_agg(tablename, \$\$,\$\$ ORDER BY tablename) FROM pg_tables WHERE schemaname = \$\$public\$\$"')
[ "$tables" = "decisions,events,outbox,provider_cooldown,schema_migrations,tasks" ] || fail "unexpected tables: $tables"

[ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8000/)" = "404" ] || fail "api not answering on 8000"
curl -sf localhost:9001/stats >/dev/null || fail "fake-llm not answering on 9001"

# PHX-055: the tools server answers a real MCP call from inside the compose network.
calc=$(docker compose exec -T api node -e 'fetch("http://phoenix-tools:8100/mcp", { method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "calculate", arguments: { expression: "2*(3+4)" } } }),
}).then((r) => r.json()).then((j) => console.log(JSON.stringify(j.result.structuredContent)))') || fail "MCP call to phoenix-tools failed"
[ "$calc" = '{"result":14}' ] || fail "calculate(2*(3+4)) gave $calc, expected 14"

echo "PASS: phase 0 (migrate exit 0, 3 workers, api, dispatcher, fake-llm, fake-email, fake-web, phoenix-tools up, 6 tables, calculate = 14)"
