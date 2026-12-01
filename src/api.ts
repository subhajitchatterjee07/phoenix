import { pathToFileURL } from "node:url";
import Fastify, { type FastifyReply } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { config } from "./config.js"; // validates the environment before anything starts
import { pool } from "./db.js";
import { log } from "./log.js";
import { cancelTask, createTask, decide, getTask, listOutbox, listSteps, listTasks, replanTask, resumeTask, stuckDeliveries, stuckTasks } from "./queries.js";
import { CURRENT_WORKFLOW_VERSION } from "./workflows.js";

// LLD §8. The API writes only `tasks` (and later `decisions`), never `events` or `outbox`.
const NewTaskBody = z.object({
  goal: z.string().min(1),
  input: z.record(z.string(), z.unknown()), // v2: the planner reads it; validatePlan checks the plan against it (D-49)
  maxSteps: z.number().int().positive().optional(),
  tokenBudget: z.number().int().positive().optional(),
  mode: z.enum(["auto", "approve"]).optional(), // PHX-085: approve = plan review + OK before steps that act
});
const TaskId = z.coerce.number().int().positive();
const DecisionBody = z.object({ decidedBy: z.string().min(1), comment: z.string().optional() }); // no auth yet (D-41)
const ChangesBody = z.object({ decidedBy: z.string().min(1), comment: z.string().min(1) }); // PHX-085: what to change

/** zod in each handler (D-39): the parsed value, or a 400 already sent. */
function parse<T>(schema: z.ZodType<T>, value: unknown, reply: FastifyReply): T | undefined {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  void reply.code(400).send({ error: z.prettifyError(result.error) });
  return undefined;
}

export function buildApi(db: pg.Pool = pool) {
  const app = Fastify();

  app.post("/tasks", async (req, reply) => {
    const body = parse(NewTaskBody, req.body, reply);
    if (!body) return reply;
    return reply.code(201).send({ taskId: await createTask({ ...body, workflowVersion: CURRENT_WORKFLOW_VERSION }, db) });
  });

  app.get<{ Querystring: { limit?: string } }>("/tasks", async (req, reply) => {
    const limit = parse(z.coerce.number().int().min(1).max(100).default(10), req.query.limit, reply);
    return limit === undefined ? reply : listTasks(limit, db); // PHX-078: the terminal's /list
  });

  app.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
    const id = parse(TaskId, req.params.id, reply);
    if (id === undefined) return reply;
    return (await getTask(id, db)) ?? reply.code(404).send({ error: `no task ${id}` });
  });

  // A task's steps and its outbox: 404 if there is no such task, [] if it has none yet.
  for (const [path, list] of [["steps", listSteps], ["outbox", listOutbox]] as const) {
    app.get<{ Params: { id: string } }>(`/tasks/:id/${path}`, async (req, reply) => {
      const id = parse(TaskId, req.params.id, reply);
      if (id === undefined) return reply;
      if (!(await getTask(id, db))) return reply.code(404).send({ error: `no task ${id}` });
      return list(id, db);
    });
  }

  // LLD §5.7: a person decides on the approval step the task is waiting at.
  // revise (PHX-085): ask for a changed plan; the comment says how. Only a plan review accepts it.
  for (const [action, decision] of [["approve", "APPROVED"], ["reject", "REJECTED"], ["revise", "CHANGES"]] as const) {
    app.post<{ Params: { id: string; step: string } }>(`/tasks/:id/steps/:step/${action}`, async (req, reply) => {
      const id = parse(TaskId, req.params.id, reply);
      const stepId = id === undefined ? undefined : parse(TaskId, req.params.step, reply);
      const body = stepId === undefined ? undefined : parse(decision === "CHANGES" ? ChangesBody : DecisionBody, req.body, reply);
      if (id === undefined || stepId === undefined || !body) return reply;
      const task = await getTask(id, db);
      if (!task) return reply.code(404).send({ error: `no task ${id}` });
      const waiting = (task.waitingFor as { kind?: string } | null)?.kind;
      if (decision === "CHANGES" && task.status === "WAITING_APPROVAL" && waiting !== "plan") {
        return reply.code(409).send({ error: `task ${id} is waiting on a ${waiting ?? "report"}, not a plan: approve or reject it` });
      }
      const status = await decide(id, stepId, { decision, decidedBy: body.decidedBy, comment: body.comment ?? null }, db);
      if (!status) return reply.code(409).send({ error: `task ${id} is not waiting for approval at step ${stepId}` });
      return { taskId: id, status };
    });
  }

  // PHX-081: stop a task, or run a cancelled / failed one again (409 when the status doesn't allow it).
  app.post<{ Params: { id: string }; Body: { by?: string } }>("/tasks/:id/cancel", async (req, reply) => {
    const id = parse(TaskId, req.params.id, reply);
    if (id === undefined) return reply;
    const task = await getTask(id, db);
    if (!task) return reply.code(404).send({ error: `no task ${id}` });
    const status = await cancelTask(id, req.body?.by || "someone", db);
    return status ? { taskId: id, status } : reply.code(409).send({ error: `task ${id} is ${task.status}: nothing to cancel` });
  });
  app.post<{ Params: { id: string } }>("/tasks/:id/resume", async (req, reply) => {
    const id = parse(TaskId, req.params.id, reply);
    if (id === undefined) return reply;
    const task = await getTask(id, db);
    if (!task) return reply.code(404).send({ error: `no task ${id}` });
    const status = await resumeTask(id, db);
    return status ? { taskId: id, status } : reply.code(409).send({ error: `task ${id} is ${task.status}: only CANCELLED or FAILED tasks resume` });
  });

  // PHX-084: a finished task, run again as a new task planned afresh → 201 { taskId } (the new one).
  app.post<{ Params: { id: string } }>("/tasks/:id/replan", async (req, reply) => {
    const id = parse(TaskId, req.params.id, reply);
    if (id === undefined) return reply;
    const task = await getTask(id, db);
    if (!task) return reply.code(404).send({ error: `no task ${id}` });
    const taskId = await replanTask(id, CURRENT_WORKFLOW_VERSION, db);
    return taskId ? reply.code(201).send({ taskId }) : reply.code(409).send({ error: `task ${id} is ${task.status}: only a finished task runs again` });
  });

  // L5 alerts (LLD §12): a monitor polls this; two empty lists = healthy.
  app.get("/alerts", async () => ({
    stuckTasks: await stuckTasks(config.STUCK_TASK_MINUTES, db),
    stuckDeliveries: await stuckDeliveries(config.STUCK_OUTBOX_MINUTES, db),
  }));

  return app;
}

// Entry: node dist/src/api.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildApi().listen({ host: "0.0.0.0", port: 8000 });
  log.info("api listening on 8000");
}
