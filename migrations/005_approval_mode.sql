-- PHX-085 (D-61): approval mode. A task runs in 'auto' (as before: the default, so existing tasks
-- replay unchanged) or 'approve': its plan is reviewed, and steps that act wait for an OK.
ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'approve'));
-- What a WAITING_APPROVAL task is waiting on: { kind: 'plan' | 'step' | 'report', ... }, so the
-- app can show the question and decide() knows that a denied step means "skip", not "fail".
ALTER TABLE tasks ADD COLUMN waiting_for JSONB;
-- CHANGES: "revise the plan" with the reviewer's feedback in `comment`.
ALTER TABLE decisions DROP CONSTRAINT decisions_decision_check;
ALTER TABLE decisions ADD CONSTRAINT decisions_decision_check CHECK (decision IN ('APPROVED', 'REJECTED', 'CHANGES'));
