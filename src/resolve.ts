/**
 * PLAN_FORMAT.md: turn a step's args into values. PURE (no I/O, no time), so a replay rebuilds
 * exactly the same args, and input_hash catches any difference. validatePlan (PHX-051) already
 * proved every reference points at something.
 *   $input.x.y      the task input           $id, $id.field   an earlier step's result
 *   $id[*]          every loop iteration's result of step id, in input order
 *   {{name.field}}  the current loop element; a whole-string {{name}} keeps its type
 */
export type Scope = {
  input: Record<string, unknown>;
  results: Record<string, unknown>;
  all?: Record<string, unknown[]>; // per step id, every result so far (what $id[*] reads)
  vars?: Record<string, unknown>; // loop variables: `as` → the current element
};

const at = (value: unknown, path: string[]): unknown =>
  path.reduce<unknown>((v, key) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[key] : undefined), value);
const TEMPLATE = /\{\{\s*([\w.]+)\s*\}\}/g;

export function resolve(value: unknown, scope: Scope): unknown {
  if (Array.isArray(value)) return value.map((v) => resolve(v, scope));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope)]));
  }
  if (typeof value !== "string") return value; // a literal
  const variable = (path: string) => at(scope.vars, path.split("."));
  const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(value);
  if (whole) return variable(whole[1]!);
  if (value.includes("{{")) {
    return value.replace(TEMPLATE, (_, path: string) => {
      const v = variable(path);
      return typeof v === "string" ? v : JSON.stringify(v);
    });
  }
  if (!value.startsWith("$")) return value; // a literal
  const every = /^\$(\w+)\[\*\]$/.exec(value);
  if (every) return scope.all?.[every[1]!] ?? [];
  const [head, ...path] = value.slice(1).split(".");
  return head === "input" ? at(scope.input, path) : at(scope.results[head!], path);
}
