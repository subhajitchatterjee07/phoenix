#!/usr/bin/env bash
# Chaos 7b, the phase 7b gate (PHX-059): a tool call is a durable step.
# Plan: calculate a, calculate b, then a report (4 steps with make_plan).
#   A. kill -9 phoenix-tools while it computes step 2, then start it again: the step is retried
#      (a connection error is transient) and succeeds, so attempts >= 2 and the value is right.
#   B. with both calculations saved and the report in flight, kill -9 the worker: the new worker
#      replays steps 2 and 3 from events and makes 0 new MCP calls.
# The server is stateless, so it can't count calls across a restart: it logs one line per call,
# and `docker compose logs` keeps them across a kill. Lease expiry is fast-forwarded (see Chaos 7).
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "FAIL: $*"; exit 1; }
api() { curl -sf "localhost:8000$1" "${@:2}"; }
fake() { curl -sf "localhost:9001$1" -X POST -H 'content-type: application/json' -d "$2" >/dev/null; }
sql() { docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1' <<<"$1"; }
json() { node -e "const v = JSON.parse(require('fs').readFileSync(0)); console.log($1)"; }
tool_calls() { docker compose logs --no-color phoenix-tools 2>/dev/null | grep -c "call calculate" || true; }
saved() { sql "SELECT count(*) FROM events WHERE task_id = $id"; }
wait_api() {
  for _ in $(seq 1 30); do [ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8000/)" != 000 ] && return 0; sleep 1; done
  fail "the API is not answering on 8000"
}

out=$(docker compose up -d --build --wait 2>&1) || fail "compose up failed:\n$out"
# A fresh tools container (empty logs) that takes 2 s per call, so the kill lands mid-call.
TOOLS_DELAY_MS=2000 docker compose up -d --wait --force-recreate phoenix-tools >/dev/null 2>&1 || fail "phoenix-tools did not start"
wait_api
curl -sf -X POST localhost:9001/reset >/dev/null
trap 'fake /faults "{\"latencyMs\":0}" || true; curl -sf -X POST localhost:9001/reset >/dev/null || true
  docker compose up -d --force-recreate phoenix-tools >/dev/null 2>&1 || true' EXIT
fake /plan '[{"id": "a", "type": "calculate", "args": {"expression": "7000 * 12"}},
  {"id": "b", "type": "calculate", "args": {"expression": "9500 * 12"}},
  {"id": "report", "type": "write_report", "args": {"from": ["$a", "$b"]}}]'
fake /faults '{"latencyMs":3000}' # the report is in flight long enough for the worker kill (B)

id=$(api /tasks -X POST -H 'content-type: application/json' -d '{"goal": "chaos 7b", "input": {}}' | json 'v.taskId')

# A. Kill the tools server mid-call.
for _ in $(seq 1 60); do [ "$(tool_calls)" -ge 1 ] && break; sleep 0.25; done
[ "$(tool_calls)" -ge 1 ] || fail "task $id: no calculate call reached phoenix-tools"
[ "$(saved)" = 1 ] || fail "task $id: step 2 finished before the kill (only make_plan should be saved)"
docker compose kill -s KILL phoenix-tools >/dev/null 2>&1
echo "A. killed phoenix-tools mid-call (step 2 in flight)"
sleep 1
docker compose start phoenix-tools >/dev/null 2>&1

# B. Kill the worker while the report runs; both calculations are saved by then.
for _ in $(seq 1 90); do [ "$(saved)" -ge 3 ] && break; sleep 0.25; done
[ "$(saved)" = 3 ] || fail "task $id: expected 3 saved steps before the worker kill, got $(saved)"
calls_at_kill=$(tool_calls)
owner=$(sql "SELECT owner FROM tasks WHERE task_id = $id")
[ -n "$owner" ] || fail "task $id has no owner at the kill (finished too fast?)"
docker kill --signal KILL "$owner" >/dev/null
sql "UPDATE tasks SET lease_expires_at = now() WHERE task_id = $id AND status = 'RUNNING'" >/dev/null
echo "B. killed worker $owner with both calculations saved ($calls_at_kill MCP calls so far)"

for _ in $(seq 1 90); do [ "$(api "/tasks/$id" | json 'v.status')" = DONE ] && break; sleep 1; done
[ "$(api "/tasks/$id" | json 'v.status')" = DONE ] || fail "task $id is not DONE: $(api "/tasks/$id")"
steps=$(api "/tasks/$id/steps")
[ "$(echo "$steps" | json 'v[1].result + "," + v[2].result')" = "84000,114000" ] || fail "task $id: wrong results: $steps"
attempts=$(echo "$steps" | json 'v[1].attempts')
[ "$attempts" -ge 2 ] || fail "task $id: step 2 attempts = $attempts; the kill should have forced a retry"
replay_calls=$(( $(tool_calls) - calls_at_kill ))
[ "$replay_calls" = 0 ] || fail "task $id: the replay made $replay_calls MCP calls (expected 0)"
docker compose up -d --no-deps --scale worker=3 worker >/dev/null 2>&1 # replace the killed one
echo "task $id DONE: step 2 retried and succeeded (attempts $attempts, 84000); replay MCP calls 0"
echo "PASS: phase 7b tools"
