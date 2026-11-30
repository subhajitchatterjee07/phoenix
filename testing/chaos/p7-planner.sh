#!/usr/bin/env bash
# Chaos 7, the phase 7 gate (PHX-054): the plan is a saved step, so a crash can't change it.
# A v2 task (via the API) is planned as make_plan + 30 summaries + a report (32 steps). With 24
# steps saved, kill -9 its worker (step 25 in flight), then switch the fake planner to a
# DIFFERENT plan before anyone resumes it. Pass: DONE; step 1 still holds the FIRST plan; the
# same 32 steps ran; the planner was asked exactly once; no finished step was paid again
# (at most 1 extra call: the step in flight at the kill).
# Lease expiry is fast-forwarded, as in Chaos 2 / 4; Chaos 5 proves the real one.
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "FAIL: $*"; exit 1; }
api() { curl -sf "localhost:8000$1" "${@:2}"; }
fake() { curl -sf "localhost:9001$1" -X POST -H 'content-type: application/json' -d "$2" >/dev/null; }
sql() { docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1' <<<"$1"; }
json() { node -e "const v = JSON.parse(require('fs').readFileSync(0)); console.log($1)"; }
wait_api() {
  for _ in $(seq 1 30); do [ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8000/)" != 000 ] && return 0; sleep 1; done
  fail "the API is not answering on 8000"
}

out=$(docker compose up -d --build --wait 2>&1) || fail "compose up failed:\n$out"
wait_api
curl -sf -X POST localhost:9001/reset >/dev/null # the default plan: forEach source -> summary; report
trap 'fake /faults "{\"latencyMs\":0}" || true; curl -sf -X POST localhost:9001/reset >/dev/null || true' EXIT
fake /faults '{"latencyMs":200}' # slow enough for the kill to land mid-plan

sources=$(node -e 'console.log(JSON.stringify(Array.from({ length: 30 }, (_, i) => `source ${i}`)))')
id=$(api /tasks -X POST -H 'content-type: application/json' -d "{\"goal\": \"chaos 7\", \"input\": {\"sources\": $sources}}" | json 'v.taskId')
for _ in $(seq 1 60); do [ "$(sql "SELECT count(*) FROM events WHERE task_id = $id")" -ge 24 ] && break; sleep 0.5; done
plan1=$(api "/tasks/$id/steps" | json 'JSON.stringify(v[0].result)')
owner=$(sql "SELECT owner FROM tasks WHERE task_id = $id")
[ -n "$owner" ] || fail "task $id has no owner at the kill (finished too fast?)"
docker kill --signal KILL "$owner" >/dev/null
fake /plan '[{"id": "other", "type": "write_report", "args": {"from": ["a different plan"]}}]'
sql "UPDATE tasks SET lease_expires_at = now() WHERE task_id = $id AND status = 'RUNNING'" >/dev/null
echo "task $id: killed $owner with $(sql "SELECT count(*) FROM events WHERE task_id = $id") steps saved; the fake now plans differently"

for _ in $(seq 1 90); do [ "$(api "/tasks/$id" | json 'v.status')" = DONE ] && break; sleep 1; done
steps=$(api "/tasks/$id/steps")
[ "$(echo "$steps" | json 'v.length')" = 32 ] || fail "task $id: expected 32 steps, got $(echo "$steps" | json 'v.length')"
[ "$(echo "$steps" | json 'JSON.stringify(v[0].result)')" = "$plan1" ] || fail "task $id: step 1 no longer holds the first plan"
[ "$(echo "$steps" | json 'v.slice(1, 31).every((s) => s.stepType === "llm_summarize") && v[31].stepType === "write_report"')" = true ] \
  || fail "task $id: the steps that ran are not the first plan's"
curl -sf localhost:9001/stats | node -e '
  const s = JSON.parse(require("fs").readFileSync(0)), id = process.argv[1];
  const calls = (n) => s[`${id}:${n}`] ?? 0;
  if (calls(1) !== 1) { console.log(`the planner was asked ${calls(1)} times`); process.exit(1); }
  const repaid = Array.from({ length: 23 }, (_, i) => i + 2).filter((n) => calls(n) !== 1);
  const extra = Array.from({ length: 32 }, (_, i) => calls(i + 1)).reduce((a, b) => a + b, 0) - 32;
  if (repaid.length || extra > 1) { console.log(`steps paid again: ${repaid.join(",")}; extra calls ${extra}`); process.exit(1); }
  console.log(`planner asked once; extra LLM calls ${extra} (the step in flight at the kill)`);' "$id" || fail "task $id: re-paid work"
docker compose up -d --no-deps --scale worker=3 worker >/dev/null 2>&1 # replace the killed one
echo "task $id DONE with the first plan: 32 steps, same layout"
echo "PASS: phase 7 planner"
