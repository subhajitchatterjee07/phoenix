import { afterAll, beforeEach, expect, it } from "vitest";
import { buildFakeWeb } from "../testing/fake-web.js";

const app = buildFakeWeb();
afterAll(() => app.close());
beforeEach(() => app.inject({ method: "POST", url: "/reset" }));
const get = (url: string) => app.inject({ url });

it("any path is a page whose text comes from the path: the same on every fetch, different per path", async () => {
  expect((await get("/schools/a")).body).toBe((await get("/schools/a")).body);
  expect((await get("/schools/a")).body).not.toBe((await get("/schools/b")).body);
  expect((await app.inject({ url: "/stats" })).json()).toEqual({ "/schools/a": 3, "/schools/b": 1 });
});

it("POST /pages sets a page; /missing/* is a 404; /redirect/* points off-site; faults give a 503", async () => {
  await app.inject({ method: "POST", url: "/pages", payload: { "/fees": "<p>Lunch: 40 INR</p>" } });
  expect((await get("/fees")).body).toBe("<p>Lunch: 40 INR</p>");
  expect((await get("/missing/x")).statusCode).toBe(404);
  expect((await get("/redirect/x")).headers.location).toBe("http://evil.example/internal");
  await app.inject({ method: "POST", url: "/faults", payload: { rate5xx: 1 } });
  expect((await get("/fees")).statusCode).toBe(503);
});
