/**
 * Bubble-only gym tools and their local authority routes resolve the calling
 * chat's engine (Codex) thread id to its Today thread, and only Bubble's Today
 * thread passes. Codex stamps `_meta.threadId` with the engine id, which changes
 * whenever Bubble's engine is replaced, so comparing it with Bubble's fixed Today
 * id never matched (bubble-engine-attribution, Dec 6).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { flushWakes, loadState, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { callHygieneTool, setHygieneFetcher, ROUTES } from "../src/hygiene-mcp";
import {
  ARCHIVED_ENGINE, BUBBLE, BUBBLE_AGY_ENGINE, BUBBLE_ENGINE, BUBBLE_OLD_ENGINE, OTHER_AGY_ENGINE, OTHER_ENGINE, UNBOUND_AGY_ENGINE, UNBOUND_ENGINE, bindEngine, fakeTodayDb, setArchived,
} from "./today-db";

const START = Date.parse("2026-12-06T17:40:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
let clock = START;
let dir: string;
let todayDb: string;
let saved: Record<string, string | undefined>;
let fetches: number;
beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY", "TODAY_DB_PATH"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "bubble-identity-test-"));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  todayDb = fakeTodayDb(dir);
  clock = START;
  fetches = 0;
  resetGateCache();
  setGateDeps({ now: () => clock, bypassWords: () => "apple birch cloud", wake: async () => "sent" });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(iso(START + 86400_000))));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
  setHygieneFetcher(async (route, body) => {
    fetches++;
    const r = ROUTES[route];
    const reply = await http(r.path, body, "local-test-key", false, r.method);
    return { status: reply.code, body: reply.body };
  });
});
afterEach(async () => {
  await flushWakes();
  setAuthenticator();
  setHygieneFetcher();
  setGateDeps({});
  resetGateCache();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});
async function http(path: string, body?: unknown, token = "phone", forwarded = true, method = "POST") {
  const r = await handleRequest(new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(forwarded ? { "x-forwarded-for": "100.64.1.1" } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), "127.0.0.1");
  return { code: r.status, body: await r.json() as any };
}
const api = (path: string, body?: unknown) => http(`/hygiene/api/v1${path}`, body);
const local = (path: string, body?: unknown) => http(path, body, "local-test-key", false);
const bedtimeRequest = (id: string) => api("/bedtime/request", { id, reason: "I need to call a taxi" });
const changeRequest = (id: string) => api("/screen-time/change", { id, reason: "Flight lands at 02:00", change: { field: "bedtime_enabled", before: true, after: false } });
const lockRequest = (id: string) => loadState().settingsLock?.requests.find(r => r.id === id);
const bedtimeEntry = (id: string) => loadState().bedtime?.requests.find(r => r.id === id);

/** Every Bubble-only tool, with arguments that pass validation; ids are made by `pending`. */
const TOOLS: Array<[string, Record<string, unknown>]> = [
  ["screen_time_pause", { paused: true, reason: "Alex: too much change at once" }],
  ["screen_time_set", { field: "gate_enabled", value: false, reason: "Alex asked in chat" }],
  ["bedtime_unlock_approve", { id: "bed-1", reason: "Travel emergency" }],
  ["bedtime_unlock_deny", { id: "bed-1", reason: "Not tonight" }],
  ["screen_time_change_approve", { id: "chg-1", reason: "Travel" }],
  ["screen_time_change_deny", { id: "chg-1", reason: "No" }],
  ["screen_time_passcode_reset", { reason: "Alex mistyped offline" }],
  ["hygiene_move", { item: "teeth", to: "18:30", reason: "Alex asked to push it" }],
];
/** The same, at the local authority routes the tools reach. */
const ROUTE_BODIES: Array<[string, Record<string, unknown>]> = [
  ["/hygiene/screen-time/pause", { paused: true, reason: "x" }],
  ["/hygiene/screen-time/set", { field: "gate_enabled", value: false, reason: "x" }],
  ["/hygiene/bedtime/approve", { id: "bed-1", reason: "x" }],
  ["/hygiene/bedtime/deny", { id: "bed-1", reason: "x" }],
  ["/hygiene/screen-time/change/approve", { id: "chg-1", reason: "x" }],
  ["/hygiene/screen-time/change/deny", { id: "chg-1", reason: "x" }],
  ["/hygiene/screen-time/passcode/reset", { reason: "x" }],
  ["/hygiene/move", { item: "teeth", to: "18:30", reason: "x" }],
];
async function pending() {
  expect((await bedtimeRequest("bed-1")).code).toBe(200);
  expect((await changeRequest("chg-1")).code).toBe(200);
}
/** Everything a Bubble-only call could change. */
const touched = () => {
  const s = loadState();
  return JSON.stringify([s.screenTimePause, s.settingsLock?.requests, s.settingsLock?.resetGeneration, s.bedtime?.requests, s.bypass, s.debts, s.moves]);
};

test("Bubble's current engine passes screen_time_pause, screen_time_set and bedtime_unlock_approve, and records keep the engine", async () => {
  await pending();
  const by = `chat:${BUBBLE_ENGINE}`;
  const meta = { threadId: BUBBLE_ENGINE };

  const pause = await callHygieneTool("screen_time_pause", { paused: true, reason: "Alex: too much change at once" }, meta);
  expect(pause.text).toContain("Screen Time locks paused");
  expect(pause.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: true, by });
  expect((await callHygieneTool("screen_time_pause", { paused: false, reason: "Alex wants them back" }, meta)).isError).toBe(false);

  const set = await callHygieneTool("screen_time_set", { field: "gate_enabled", value: false, reason: "Alex asked in chat" }, meta);
  expect(set.isError).toBe(false);
  expect(loadState().settingsLock?.requests.find(r => r.source === "bubble")).toMatchObject({ by, decidedBy: by, status: "approved" });

  const approve = await callHygieneTool("bedtime_unlock_approve", { id: "bed-1", reason: "Travel emergency" }, meta);
  expect(approve.isError).toBe(false);
  expect(bedtimeEntry("bed-1")).toMatchObject({ status: "approved", decidedBy: by });

  expect((await callHygieneTool("screen_time_change_approve", { id: "chg-1", reason: "Travel" }, meta)).isError).toBe(false);
  expect(lockRequest("chg-1")).toMatchObject({ status: "approved", decidedBy: by });
  expect((await callHygieneTool("screen_time_passcode_reset", { reason: "Alex mistyped offline" }, meta)).isError).toBe(false);
  expect(loadState().settingsLock?.resets?.at(-1)?.by).toBe(by);

  expect((await bedtimeRequest("bed-2")).code).toBe(200);
  expect((await callHygieneTool("bedtime_unlock_deny", { id: "bed-2", reason: "Not tonight" }, meta)).isError).toBe(false);
  expect((await changeRequest("chg-2")).code).toBe(200);
  expect((await callHygieneTool("screen_time_change_deny", { id: "chg-2", reason: "No" }, meta)).isError).toBe(false);
  expect(bedtimeEntry("bed-2")?.status).toBe("denied");
  expect(lockRequest("chg-2")?.status).toBe("denied");
});

test("an engine Bubble ran on before a refresh still resolves to Bubble", async () => {
  const r = await callHygieneTool("screen_time_pause", { paused: true, reason: "x" }, { threadId: BUBBLE_OLD_ENGINE });
  expect(r.isError).toBe(false);
  expect(loadState().screenTimePause?.by).toBe(`chat:${BUBBLE_OLD_ENGINE}`);
});

test("the local authority routes accept Bubble's engine", async () => {
  await pending();
  const by = `chat:${BUBBLE_ENGINE}`;
  for (const [path, body] of ROUTE_BODIES) {
    // A move needs a movable item; hygiene-bubble-move.test.ts moves one through this route.
    if (path.endsWith("/deny") || path === "/hygiene/move") continue;
    const r = await local(path, { ...body, by });
    expect({ path, code: r.code, error: r.body.error }).toEqual({ path, code: 200, error: undefined });
  }
  expect(loadState().screenTimePause?.by).toBe(by);
  expect(bedtimeEntry("bed-1")?.decidedBy).toBe(by);
  expect(lockRequest("chg-1")?.decidedBy).toBe(by);
  expect((await bedtimeRequest("bed-2")).code).toBe(200);
  expect((await local("/hygiene/bedtime/deny", { id: "bed-2", reason: "x", by })).code).toBe(200);
  expect((await changeRequest("chg-2")).code).toBe(200);
  expect((await local("/hygiene/screen-time/change/deny", { id: "chg-2", reason: "x", by })).code).toBe(200);
});

// Literal `chat:<Bubble's Today id>` is no engine Codex stamps, so it resolves to nothing.
const REFUSED_ENGINES: Array<[string, unknown]> = [
  ["unbound engine", { threadId: UNBOUND_ENGINE }],
  ["another chat's engine", { threadId: OTHER_ENGINE }],
  ["an archived chat's engine", { threadId: ARCHIVED_ENGINE }],
  ["Bubble's Today id", { threadId: BUBBLE }],
  ["malformed", { threadId: "bad/id" }],
  ["too long", { threadId: "x".repeat(81) }],
  ["empty", { threadId: "" }],
  ["blank", { threadId: "   " }],
  ["not a string", { threadId: 42 }],
  ["no stamp", undefined],
];

test("every Bubble-only tool refuses non-Bubble callers before reaching the gate", async () => {
  await pending();
  const before = touched();
  for (const [label, meta] of REFUSED_ENGINES)
    for (const [name, args] of TOOLS) {
      const r = await callHygieneTool(name, args, meta);
      expect({ label, name, isError: r.isError, onlyBubble: /only Bubble may/.test(r.text) }).toEqual({ label, name, isError: true, onlyBubble: true });
    }
  expect(fetches).toBe(0);
  expect(touched()).toBe(before);
});

test("the local authority routes refuse every `by` that is not Bubble's engine, Bubble's Today id included", async () => {
  await pending();
  const before = touched();
  const bad: unknown[] = [
    undefined, null, 42, "", "chat:", `chat:${BUBBLE}`, `chat:${UNBOUND_ENGINE}`, `chat:${OTHER_ENGINE}`, `chat:${ARCHIVED_ENGINE}`,
    "chat:bad/id", `chat: ${BUBBLE_ENGINE}`, `chat:${BUBBLE_ENGINE} `, `Chat:${BUBBLE_ENGINE}`, BUBBLE_ENGINE, `cairn:${BUBBLE_ENGINE}`,
    "mcp (unattributed)",
  ];
  for (const by of bad)
    for (const [path, body] of ROUTE_BODIES) {
      const r = await local(path, { ...body, ...(by === undefined ? {} : { by }) });
      expect({ by, path, code: r.code, onlyBubble: /only Bubble may/.test(r.body.error) }).toEqual({ by, path, code: 403, onlyBubble: true });
    }
  expect(touched()).toBe(before);
});

test("an archived Bubble thread passes nowhere, and passes again once restored", async () => {
  await pending();
  setArchived(todayDb, BUBBLE, true);
  const before = touched();
  for (const meta of [{ threadId: BUBBLE_ENGINE }, { threadId: BUBBLE_OLD_ENGINE }])
    expect((await callHygieneTool("screen_time_pause", { paused: true, reason: "x" }, meta)).isError).toBe(true);
  expect(fetches).toBe(0);
  for (const [path, body] of ROUTE_BODIES)
    expect((await local(path, { ...body, by: `chat:${BUBBLE_ENGINE}` })).code).toBe(403);
  expect(touched()).toBe(before);
  setArchived(todayDb, BUBBLE, false);
  expect((await callHygieneTool("screen_time_pause", { paused: true, reason: "x" }, { threadId: BUBBLE_ENGINE })).isError).toBe(false);
});

test("an unreadable or missing Today database refuses (fail closed) and says why", async () => {
  await pending();
  const before = touched();
  const garbage = join(dir, "garbage.sqlite");
  writeFileSync(garbage, "this is not a database");
  for (const path of [garbage, join(dir, "missing.sqlite")]) {
    process.env.TODAY_DB_PATH = path;
    for (const [name, args] of TOOLS) {
      const r = await callHygieneTool(name, args, { threadId: BUBBLE_ENGINE });
      expect({ path, name, isError: r.isError }).toEqual({ path, name, isError: true });
      expect(r.text).toContain("only Bubble may");
      expect(r.text).toContain("Today's database");
    }
    expect(fetches).toBe(0);
    for (const [route, body] of ROUTE_BODIES) {
      const r = await local(route, { ...body, by: `chat:${BUBBLE_ENGINE}` });
      expect({ path, route, code: r.code }).toEqual({ path, route, code: 503 });
      expect(r.body.error).toContain("only Bubble may");
      expect(r.body.error).toContain("Today's database");
    }
  }
  expect(touched()).toBe(before);
});

test("Bubble's Antigravity engine (<64-hex>/<uuid>) passes Bubble-only tools and local routes, while non-Bubble and malformed slash ids stay refused", async () => {
  await pending();
  bindEngine(todayDb, BUBBLE, BUBBLE_AGY_ENGINE);
  bindEngine(todayDb, "today-other", OTHER_AGY_ENGINE);

  // Bubble's Antigravity engine passes MCP tool and local authority routes.
  const by = `chat:${BUBBLE_AGY_ENGINE}`;
  const pause = await callHygieneTool("screen_time_pause", { paused: true, reason: "Alex asked on Neon" }, { threadId: BUBBLE_AGY_ENGINE });
  expect(pause.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: true, by });
  expect((await callHygieneTool("screen_time_pause", { paused: false, reason: "Resume" }, { threadId: BUBBLE_AGY_ENGINE })).isError).toBe(false);
  expect((await local("/hygiene/screen-time/set", { field: "gate_enabled", value: false, reason: "x", by })).code).toBe(200);
  expect((await local("/hygiene/bedtime/approve", { id: "bed-1", reason: "x", by })).code).toBe(200);
  expect(bedtimeEntry("bed-1")).toMatchObject({ status: "approved", decidedBy: by });
  expect((await local("/hygiene/screen-time/change/approve", { id: "chg-1", reason: "x", by })).code).toBe(200);
  expect(lockRequest("chg-1")).toMatchObject({ status: "approved", decidedBy: by });
  expect((await local("/hygiene/screen-time/passcode/reset", { reason: "x", by })).code).toBe(200);

  // Non-Bubble Antigravity engine, unbound Antigravity engine, and malformed slash ids stay refused.
  const before = touched();
  const fetchesBefore = fetches;
  const badAgy = [
    OTHER_AGY_ENGINE,
    UNBOUND_AGY_ENGINE,
    `${"a".repeat(63)}/11111111-2222-4333-8444-555555555555`,
    `${"A".repeat(64)}/11111111-2222-4333-8444-555555555555`,
    `${"a".repeat(64)}/not-a-uuid`,
    "bad/id",
  ];
  for (const id of badAgy) {
    for (const [name, args] of TOOLS) {
      const r = await callHygieneTool(name, args, { threadId: id });
      expect({ id, name, isError: r.isError, onlyBubble: /only Bubble may/.test(r.text) }).toEqual({ id, name, isError: true, onlyBubble: true });
    }
    for (const [path, body] of ROUTE_BODIES) {
      const r = await local(path, { ...body, by: `chat:${id}` });
      expect({ id, path, code: r.code, onlyBubble: /only Bubble may/.test(r.body.error) }).toEqual({ id, path, code: 403, onlyBubble: true });
    }
  }
  expect(fetches).toBe(fetchesBefore);
  expect(touched()).toBe(before);
});
