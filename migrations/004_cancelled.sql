-- PHX-081 (D-58): a task can be cancelled by a person. CANCELLED is final unless resumed
-- (CANCELLED/FAILED -> PENDING). The claim allowlist (PENDING, RUNNING) never picks it.
ALTER TABLE tasks DROP CONSTRAINT tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('PENDING','RUNNING','WAITING_APPROVAL','DONE','FAILED','CANCELLED'));
