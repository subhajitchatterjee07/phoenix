#!/usr/bin/env bash
# Chaos 6, the phase 6 gate (PHX-047), HLD P6: a task waiting for approval survives restarts.
# Everything goes through the API. 1. POST a task that needs approval and sends an email; wait
# for WAITING_APPROVAL. 2. Restart EVERYTHING (docker compose down + up; the volume keeps the
# data, and the fakes start with fresh counters). 3. One poll cycle later, nobody has claimed it.
# 4. Approve the step it waits at. Pass: DONE; 0 LLM calls for any step before the approval
# since the restart; the decision saved as a step; the email SENT and delivered once.
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "FAIL: $*"; exit 1; }
api() { curl -sf "localhost:8000$1" "${@:2}"; }
token() { docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -Atc 'SELECT fencing_token FROM tasks WHERE task_id = $id'"; }
field() { node -e 'console.log(JSON.parse(require("fs").readFileSync(0))[process.argv[1]])' "$1"; }
status() { api "/tasks/$id" | field status; }
wait_api() { # "container running" is not "listening on 8000": wait for any HTTP answer
  for _ in $(seq 1 30); do [ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8000/)" != 000 ] && return 0; sleep 1; done
  fail "the API is not answering on 8000"
}
wait_status() { # $1 = status, $2 = seconds
  for _ in $(seq 1 "$2"); do [ "$(status)" = "$1" ] && return 0; sleep 1; done
  fail "task $id is $(status), not $1, after $2 s"
}

out=$(docker compose up -d --build --wait 2>&1) || fail "compose up failed:\n$out"
wait_api
# Workflow v2 (PHX-053): the planner decides the steps, so tell the fake planner to plan an
# approval and an email (summaries → report → approval → email to $input.boss).
curl -sf localhost:9001/plan -X POST -H 'content-type: application/json' -d '[
  {"forEach": "$input.sources", "as": "source", "do": [{"id": "summary", "type": "llm_summarize", "args": {"text": "{{source}}", "focus": "key facts"}}]},
  {"id": "report", "type": "write_report", "args": {"from": "$summary[*]"}},
  {"id": "approval", "type": "request_approval", "args": {"report": "$report"}},
  {"id": "mail", "type": "send_email", "args": {"to": "$input.boss", "brief": "$report", "guarantee": "AT_LEAST_ONCE"}}]' >/dev/null
id=$(api /tasks -X POST -H 'content-type: application/json' -d '{"goal": "chaos 6", "input": {"sources": ["a", "b", "c"],
  "boss": "boss@example.com"}}' | field taskId)
wait_status WAITING_APPROVAL 60
before=$(api "/tasks/$id/steps" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).length)')
tok=$(token) # every claim bumps it: unchanged after the restart = nobody claimed the waiting task
echo "task $id: WAITING_APPROVAL after $before saved steps (token $tok)"

out=$(docker compose down 2>&1) || fail "compose down failed:\n$out" # every container gone; the data stays
out=$(docker compose up -d --wait 2>&1) || fail "compose up after the restart failed:\n$out"
wait_api
sleep 7 # POLL_MS 5 s + jitter 1 s: every worker has polled at least once
[ "$(status)" = WAITING_APPROVAL ] && [ "$(token)" = "$tok" ] || fail "after the restart task $id is $(status), token $(token): a worker took a waiting task"
echo "restarted everything; task $id still WAITING_APPROVAL, unclaimed"

step=$((before + 1)) # it waits at its first unsaved step
api "/tasks/$id/steps/$step/approve" -X POST -H 'content-type: application/json' -d '{"decidedBy": "chaos-6"}' >/dev/null \
  || fail "approve step $step was refused"
wait_status DONE 60
api "/tasks/$id/steps" | node -e '
  const steps = JSON.parse(require("fs").readFileSync(0)), at = +process.argv[1];
  const approval = steps.find((s) => s.stepId === at);
  if (approval?.stepType !== "request_approval" || approval.result.decision !== "APPROVED") { console.log("no APPROVED approval step"); process.exit(1); }' "$step" \
  || fail "task $id: the decision was not saved as step $step"
curl -sf localhost:9001/stats | node -e '
  const stats = JSON.parse(require("fs").readFileSync(0)), [id, before] = process.argv.slice(1);
  const repaid = Object.keys(stats).filter((k) => k.startsWith(id + ":") && +k.split(":")[1] <= +before);
  if (repaid.length) { console.log(repaid.join(", ")); process.exit(1); }' "$id" "$before" \
  || fail "task $id: steps before the approval were paid again after the restart"
for _ in $(seq 1 30); do [ "$(api "/tasks/$id/outbox" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0))[0]?.status)')" = SENT ] && break; sleep 1; done
deliveries=$(curl -sf localhost:9002/stats | node -e 'const s = JSON.parse(require("fs").readFileSync(0)); console.log(Object.values(s).reduce((a, k) => a + k.deliveries, 0))')
[ "$deliveries" = 1 ] || fail "expected 1 email delivered, got $deliveries"
echo "approved step $step: task $id DONE; 0 LLM calls for steps 1-$before since the restart; 1 email delivered"
echo "PASS: phase 6 approval"
