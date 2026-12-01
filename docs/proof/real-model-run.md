# Proof: Phoenix on a real model

Everything else in this repo is proven against a **fake** LLM (free, deterministic, with fault
injection). This page records two runs against a **real** one, to show the planner, the tools,
approvals, the outbox and crash recovery work with a model nobody controls.

| | |
|---|---|
| Date | 1 December 2026 |
| Model | `deepseek/deepseek-v4.1-flash-1017` via OpenRouter |
| Code | `dev` at `784cefd` (PHX-059) |
| Everything else | the fake web, fake email and the real `phoenix-tools` server, all in Docker Compose |
| **Cost of both runs** | **$0.0019** (OpenRouter's usage for the key) |
| Raw data | [`task-1432.json`](task-1432.json), [`task-1433.json`](task-1433.json): the task row, every event, outbox and decision row, exported from Postgres unedited (only the worker's container ID removed) |

## Run 1: plan, tools, approval, email (task 1432)

The goal and the input, through the API. No plan was given; the model wrote it.

```json
{ "goal": "Compare the lunch prices of these schools, get my approval, then email the comparison to my boss",
  "input": { "sources": ["St Marys: lunch is 40 INR a day, with fruit on Fridays.",
                         "Greenwood High: a monthly lunch plan costs 1100 INR for 22 school days.",
                         "Oakridge: lunch 55 INR per day, pay at the counter."],
             "boss": "boss@example.com" },
  "maxSteps": 30, "tokenBudget": 50000 }
```

What ran (each row is a saved step in `events`):

| Step | Type | Result | Tokens |
|---|---|---|---|
| 1 | `make_plan` | 7-step plan, valid on the first try | 1,919 |
| 2 | `calculate` | `1100 / 22` = **50** (computed by the Python tools server) | 0 |
| 3 | `calculate` | `40 * 22` = **880** | 0 |
| 4 | `calculate` | `55 * 22` = **1210** | 0 |
| 5 | `write_report` | a comparison table: St Marys 40/day, Greenwood 50/day, Oakridge 55/day | 1,657 |
| 6 | `request_approval` | task parked `WAITING_APPROVAL`; approved through the API | 0 |
| 7 | `llm_summarize` | the email brief, with yearly savings | 1,429 |
| 8 | `send_email` | outbox row **SENT, 1 attempt** (the model chose `AT_MOST_ONCE`) | 683 |

**DONE, 5,688 of 50,000 tokens.** The model reached for `calculate` on its own, to put a monthly
plan and two daily prices on the same basis. The email it sent:

> Subject: Lunch comparison approved — St Mary's recommended
>
> Hi [Boss], The lunch comparison has been reviewed and approved. St Mary's is the cheapest at
> INR 40/day (INR 880/month, with fruit on Fridays), followed by Greenwood High at INR 50/day
> (INR 1,100/month for 22 days) and Oakridge at INR 55/day (INR 1,210/month, pay at counter).
> Choosing St Mary's saves INR 220/month (~INR 2,640/year) vs Greenwood and INR 330/month
> (~INR 3,960/year) vs Oakridge. […]

`fencing_token` ends at 2: claimed once to run, then claimed again after the approval.

## Run 2: kill -9 during a real-model task (task 1433)

```json
{ "goal": "Summarise each note in one line, then write a short report of the three",
  "input": { "notes": ["The bus leaves at 7:40.", "Fees are due on the 5th.", "Sports day is on Friday."] },
  "maxSteps": 15, "tokenBudget": 20000 }
```

The model planned a loop (`forEach` over `$input.notes`, one summary each) and a report. With 2
steps saved, the worker running it was `kill -9`'d and its lease fast-forwarded (as in the chaos
tests); another worker claimed it (`fencing_token` 2), replayed the saved steps and finished.

**DONE, 2,214 tokens.** Each step really ran exactly once across all workers. A step is logged
`step N saved` only when it actually runs (a replayed step returns its saved result silently):

```
1 step 1 saved      make_plan
1 step 2 saved      llm_summarize (note 1)
1 step 3 saved      llm_summarize (note 2)
1 step 4 saved      llm_summarize (note 3)
1 step 5 saved      write_report
```

Nothing was paid twice: the kill landed between two calls, so not even an in-flight call was lost.

## What the real model did that the fake doesn't

Worth knowing, kept as found:

- **Run 1 hard-coded values into the plan.** The `email_brief` step's `focus` repeats the prices
  (and "50 INR/day", which the model worked out itself) as literal text instead of referencing
  the `calculate` results. It worked, and the plan is saved, so a replay is unaffected. But
  [PLAN_FORMAT](../PLAN_FORMAT.md) asks for references, and validation doesn't catch copied values.
- **Run 2 nested a reference:** `"from": ["$summarize_note[*]"]` (a list inside a list), not
  `"from": "$summarize_note[*]"`. It ran only because PHX-058 made `write_report` accept any
  values; before that it would have failed validation.
- The email starts "Hi [Boss]": the model wasn't told the boss's name.

## Limits

This is a record of two runs, not a guarantee: a real model's plans vary from run to run.
What *is* guaranteed is what happens to a bad plan: validation fails the task with a named reason
before any step runs (PHX-051). The heavy chaos tests (20 kills, 30 % rate limits, frozen workers)
run on the fake LLM, where they are free and repeatable.

## Reproduce it

Add to `.env` (git-ignored), then `docker compose up -d --build --wait`:

```
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=sk-or-...
LLM_MODEL=deepseek/deepseek-v4.1-flash-1017
```

Then `POST /tasks` with the bodies above, approve with
`POST /tasks/<id>/steps/6/approve` `{"decidedBy": "you"}`, and read `GET /tasks/<id>/steps`.
Comment the three lines out again before running the chaos suite: it makes hundreds of calls.
