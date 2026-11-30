import { REGISTRY, STEP_TYPES, type StepType } from "./registry.js";
import { TaskFailed } from "./step.js";

// PLAN_FORMAT.md: a plan is a list of steps and loops.
export type StepItem = { id: string; type: StepType; args: Record<string, unknown> };
export type LoopItem = { forEach: string; as: string; do: PlanItem[] };
export type PlanItem = StepItem | LoopItem;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** A value whose content is only known at run time: a $reference or a {{template}}. */
const hasRef = (v: unknown): boolean =>
  typeof v === "string" ? v.startsWith("$") || v.includes("{{") : Array.isArray(v) ? v.some(hasRef) : isObject(v) && Object.values(v).some(hasRef);

/**
 * PHX-051 (D-47): check a plan before any of it runs. All problems are reported at once, each
 * naming where it is, as one TaskFailed (the task ends FAILED with that reason). Arg VALUES that
 * hold references are checked later, when the interpreter resolves them (PHX-052).
 */
export function validatePlan(plan: unknown, input: Record<string, unknown>, maxSteps: number): PlanItem[] {
  const issues: string[] = [];
  const ids = new Set<string>();
  const count = (items: unknown, path: string): number => {
    if (!Array.isArray(items) || items.length === 0) return issues.push(`${path}: must be a non-empty list`), 0;
    return items.reduce<number>((n, item, i) => n + checkItem(item, `${path}[${i}]`), 0);
  };
  const checkItem = (item: unknown, at: string): number => {
    if (isObject(item) && "forEach" in item) {
      const list = typeof item.forEach === "string" && /^\$input\.\w+$/.test(item.forEach) ? input[item.forEach.slice(7)] : undefined;
      if (!Array.isArray(list)) issues.push(`${at}.forEach: must be "$input.<a list in the task input>", got ${JSON.stringify(item.forEach)}`);
      if (typeof item.as !== "string" || !/^\w+$/.test(item.as)) issues.push(`${at}.as: must be a name`);
      return (Array.isArray(list) ? list.length : 0) * count(item.do, `${at}.do`);
    }
    if (!isObject(item) || typeof item.id !== "string" || !isObject(item.args)) {
      return issues.push(`${at}: must be { id, type, args } or { forEach, as, do }`), 0;
    }
    if (ids.has(item.id)) issues.push(`${at}.id: "${item.id}" is used twice`);
    ids.add(item.id);
    if (!STEP_TYPES.includes(item.type as StepType)) {
      return issues.push(`${at}.type: unknown step type ${JSON.stringify(item.type)} (known: ${STEP_TYPES.join(", ")})`), 1;
    }
    const shape = REGISTRY[item.type as StepType].args.shape as Record<string, { safeParse(v: unknown): { success: boolean } }>;
    for (const key of Object.keys(shape)) {
      if (!(key in item.args)) issues.push(`${at}.args: missing "${key}"`);
      else if (!hasRef(item.args[key]) && !shape[key]!.safeParse(item.args[key]).success) issues.push(`${at}.args.${key}: invalid value`);
    }
    for (const key of Object.keys(item.args)) if (!(key in shape)) issues.push(`${at}.args: unknown arg "${key}"`);
    return 1;
  };

  const steps = count(plan, "plan");
  if (steps + 1 > maxSteps) issues.push(`the plan expands to ${steps} steps; with make_plan that is over max_steps (${maxSteps})`);
  if (issues.length) throw new TaskFailed(`invalid plan: ${issues.join("; ")}`);
  return plan as PlanItem[];
}
