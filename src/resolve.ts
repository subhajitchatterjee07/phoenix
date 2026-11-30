/**
 * PLAN_FORMAT.md: turn a step's args into values. `$input.x.y` reads the task input, `$id` an
 * earlier step's saved result, `$id.field` a field of it. PURE (no I/O, no time), so a replay
 * rebuilds exactly the same args, and input_hash catches any difference. validatePlan
 * (PHX-051) already proved every reference points at something; loops (`$id[*]`, `{{name}}`)
 * are PHX-053.
 */
export type Scope = { input: Record<string, unknown>; results: Record<string, unknown> };

const at = (value: unknown, path: string[]): unknown =>
  path.reduce<unknown>((v, key) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[key] : undefined), value);

export function resolve(value: unknown, scope: Scope): unknown {
  if (Array.isArray(value)) return value.map((v) => resolve(v, scope));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, scope)]));
  }
  if (typeof value !== "string" || !value.startsWith("$")) return value; // a literal
  const [head, ...path] = value.slice(1).split(".");
  return head === "input" ? at(scope.input, path) : at(scope.results[head!], path);
}
