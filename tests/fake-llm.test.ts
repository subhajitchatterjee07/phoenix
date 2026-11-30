import OpenAI from "openai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildFakeLlm, DEFAULT_PLAN, PLANNER_MARKER, type Faults } from "../testing/fake-llm.js";

// Talks to the fake through the official `openai` client, exactly as Phoenix will talk
// to OpenRouter. If this passes, swapping to a real model is a config change.
const app = buildFakeLlm();
let llm: OpenAI;
const messages = [{ role: "user" as const, content: "Summarise pricing" }];
const forStep = (task: number, step: number) => ({
  headers: { "X-Phoenix-Task": String(task), "X-Phoenix-Step": String(step) },
});

beforeAll(async () => {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  llm = new OpenAI({ baseURL: `${address}/v1`, apiKey: "not-needed" });
});
afterAll(() => app.close());
beforeEach(() => app.inject({ method: "POST", url: "/reset" }));

it("answers like OpenRouter: same prompt, same answer; model echoed; usage filled", async () => {
  const a = await llm.chat.completions.create({ model: "deepseek/deepseek-chat", messages }, forStep(42, 3));
  const b = await llm.chat.completions.create({ model: "deepseek/deepseek-chat", messages }, forStep(42, 3));
  expect(a.model).toBe("deepseek/deepseek-chat");
  expect(a.choices[0]?.message.content).toMatch(/^fake answer [0-9a-f]{12}$/);
  expect(b.choices[0]?.message.content).toBe(a.choices[0]?.message.content);
  expect(a.usage?.total_tokens).toBeGreaterThan(0);
});

it("counts calls per (task, step) and resets", async () => {
  await llm.chat.completions.create({ model: "m", messages }, forStep(42, 3));
  await llm.chat.completions.create({ model: "m", messages }, forStep(42, 3));
  await llm.chat.completions.create({ model: "m", messages }, forStep(42, 4));
  expect((await app.inject({ url: "/stats" })).json()).toEqual({ "42:3": 2, "42:4": 1 });
  await app.inject({ method: "POST", url: "/reset" });
  expect((await app.inject({ url: "/stats" })).json()).toEqual({});
});

it("rejects a request without messages with a 400, like the real API", async () => {
  await expect(llm.chat.completions.create({ model: "m", messages: [] })).rejects.toMatchObject({ status: 400 });
});

it("latency: waits before answering, but counts the call as soon as it arrives", async () => {
  const slow = buildFakeLlm({ latencyMs: 300 });
  const client = new OpenAI({ baseURL: `${await slow.listen({ host: "127.0.0.1", port: 0 })}/v1`, apiKey: "k" });
  const started = Date.now();
  const pending = client.chat.completions.create({ model: "m", messages }, forStep(9, 1));
  await new Promise((r) => setTimeout(r, 100));
  expect((await slow.inject({ url: "/stats" })).json()).toEqual({ "9:1": 1 }); // counted before the answer
  await pending;
  expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  await slow.close();
});

describe("fault knobs", () => {
  const start = async (faults: Partial<Faults>, timeoutMs = 5_000) => {
    const app = buildFakeLlm(faults);
    // maxRetries 0, as in Phoenix: we want to see each fault, not the library hiding it.
    const client = new OpenAI({ baseURL: `${await app.listen({ host: "127.0.0.1", port: 0 })}/v1`, apiKey: "k", maxRetries: 0, timeout: timeoutMs });
    return { app, call: () => client.chat.completions.create({ model: "m", messages }, forStep(5, 1)) };
  };

  it("429 with Retry-After, still counted as a call", async () => {
    const { app, call } = await start({ rate429: 1, retryAfterS: 7 });
    const err = (await call().catch((e: unknown) => e)) as { status: number; headers: Headers };
    expect(err.status).toBe(429);
    expect(err.headers.get("retry-after")).toBe("7");
    expect((await app.inject({ url: "/stats" })).json()).toEqual({ "5:1": 1 });
    await app.close();
  });

  it("500 for the 5xx knob", async () => {
    const { app, call } = await start({ rate5xx: 1 });
    await expect(call()).rejects.toMatchObject({ status: 500 });
    await app.close();
  });

  it("hang: never answers, so the caller's timeout fires", async () => {
    const { app, call } = await start({ rateHang: 1 }, 200);
    await expect(call()).rejects.toThrow(/timed out/i);
    await app.close();
  });

  it("POST /faults changes behaviour at runtime; GET /faults shows it", async () => {
    const { app, call } = await start({});
    await expect(call()).resolves.toBeTruthy();
    await app.inject({ method: "POST", url: "/faults", payload: { rate429: 1 } });
    await expect(call()).rejects.toMatchObject({ status: 429 });
    expect((await app.inject({ url: "/faults" })).json()).toMatchObject({ rate429: 1, rate5xx: 0 });
    await app.close();
  });
});

it("answers a planner prompt with a plan (JSON), changeable with POST /plan; /reset restores the default", async () => {
  const planner = [{ role: "system" as const, content: `${PLANNER_MARKER}\nplan this` }, { role: "user" as const, content: "goal" }];
  const ask = async () => JSON.parse((await llm.chat.completions.create({ model: "m", messages: planner })).choices[0]!.message.content!);
  expect(await ask()).toEqual(DEFAULT_PLAN);
  const other = [{ id: "report", type: "write_report", args: { from: ["x"] } }];
  await app.inject({ method: "POST", url: "/plan", payload: other });
  expect(await ask()).toEqual(other);
  await app.inject({ method: "POST", url: "/reset" });
  expect(await ask()).toEqual(DEFAULT_PLAN);
  expect((await llm.chat.completions.create({ model: "m", messages })).choices[0]?.message.content).toMatch(/^fake answer /);
});

it("GET /tokens: the tokens of every answered call per (task, step), the same numbers the client sees", async () => {
  const a = await llm.chat.completions.create({ model: "m", messages }, forStep(42, 3));
  const b = await llm.chat.completions.create({ model: "m", messages }, forStep(42, 3));
  expect((await app.inject({ url: "/tokens" })).json()).toEqual({ "42:3": a.usage!.total_tokens + b.usage!.total_tokens });
  await app.inject({ method: "POST", url: "/reset" });
  expect((await app.inject({ url: "/tokens" })).json()).toEqual({});
});
