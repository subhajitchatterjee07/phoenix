-- L5 (PHX-069, LLD §12): the workflow version a task started on. Replay always runs that
-- version's code, so a deploy that moves steps can't break tasks already in flight.
ALTER TABLE tasks ADD COLUMN workflow_version INT NOT NULL DEFAULT 1;
