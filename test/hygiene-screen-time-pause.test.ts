/**
 * Bubble's pause of every Cairn Screen Time lock (Alex, 01:09 MST Dec 6: "I want to disable
 * the screen time locks we've set up in cairn. It's too much change ... all at once.").
 * While paused nothing bedtime or adult-filter costs a bypass or a debt, and no switch can be
 * turned back on from here. The hygiene photo gate is unchanged.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { setAuthenticator } from "../src/hygiene-api";
import { emptyState } from "../src/hygiene";
import { flushWakes, loadState, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { callHygieneTool, setHygieneFetcher, ROUTES, HYGIENE_TOOL_NAMES } from "../src/hygiene-mcp";

const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
const OTHER_CHAT = "01a22444-f531-7490-b7bd-978a7062e4c0";
// 09:05 Vancouver: with the gate started a day earlier, the morning photos lock it.
const START = Date.parse("2026-11-24T17:05:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
let clock = START;
let dir: string;
let saved: Record<string, string | undefined>;
let wakes: Array<{ id: string; thread: string; text: string }>;
beforeEach(() => {
  saved = Object.fromEntries(["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY"].map(k => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "screen-time-pause-test-"));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  clock = START;
  wakes = [];
  resetGateCache();
  setGateDeps({ now: () => clock, bypassWords: () => "apple birch cloud", wake: async w => { wakes.push(w); return "sent"; } });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(iso(START + 86400_000))));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
  setHygieneFetcher(async (route, body) => {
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
const status = async () => (await http("/hygiene/api/v1/status", undefined, "phone", true, "GET")).body;
const pause = (paused: boolean, meta: unknown = { threadId: BUBBLE }, reason = "Alex: too much change at once") =>
  callHygieneTool("screen_time_pause", { paused, reason }, meta);
const bubbleSet = (field: string, value: unknown) =>
  callHygieneTool("screen_time_set", { field, value, reason: "Alex asked in chat" }, { threadId: BUBBLE });
const nothingCounted = () => {
  const s = loadState();
  expect(s.bypass.count).toBe(0);
  expect(s.bypass.history).toEqual([]);
  expect(s.debts).toEqual([]);
};

test("only Bubble pauses and lifts the locks, with a reason; the pause is saved and logged", async () => {
  expect(HYGIENE_TOOL_NAMES).toContain("screen_time_pause");
  expect((await pause(true, { threadId: OTHER_CHAT })).isError).toBe(true);
  expect((await pause(true, null)).isError).toBe(true);
  expect((await pause(true, { threadId: BUBBLE }, " ")).isError).toBe(true);
  expect((await local("/hygiene/screen-time/pause", { paused: true, reason: "x", by: `chat:${OTHER_CHAT}` })).code).toBe(403);
  expect((await http("/hygiene/screen-time/pause", { paused: true, reason: "x", by: `chat:${BUBBLE}` }, "local-test-key", true)).code).toBe(403);
  expect((await local("/hygiene/screen-time/pause", { paused: "yes", reason: "x", by: `chat:${BUBBLE}` })).code).toBe(400);
  expect(loadState().screenTimePause).toBeUndefined();

  const on = await pause(true);
  expect(on.isError).toBe(false);
  expect(on.text).toContain("paused");
  resetGateCache();
  expect(loadState().screenTimePause).toMatchObject({
    paused: true, at: iso(START), by: `chat:${BUBBLE}`, reason: "Alex: too much change at once",
    history: [{ paused: true, at: iso(START), by: `chat:${BUBBLE}`, reason: "Alex: too much change at once" }],
  });
  // Repeating it changes nothing.
  clock += MIN;
  expect((await pause(true)).isError).toBe(false);
  expect(loadState().screenTimePause!.history).toHaveLength(1);
  expect(loadState().screenTimePause!.at).toBe(iso(START));
  const view = await callHygieneTool("screen_time_lock_status", {}, { threadId: BUBBLE });
  expect(view.text).toContain(`Locks paused since ${iso(START)}`);
  expect(view.text).toContain("too much change at once");
  const log = readFileSync(join(dir, "hygiene-mcp.jsonl"), "utf8");
  expect(log).toContain("screen_time_pause");

  clock += MIN;
  const off = await pause(false, { threadId: BUBBLE }, "Alex wants bedtime back");
  expect(off.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: false, at: iso(clock), reason: "Alex wants bedtime back" });
  expect(loadState().screenTimePause!.history.map(h => h.paused)).toEqual([true, false]);
  expect((await callHygieneTool("screen_time_lock_status", {}, { threadId: BUBBLE })).text).toContain("Locks not paused");
  await flushWakes();
  expect(wakes).toEqual([]);
});

test("while paused no bedtime path counts a bypass or makes a debt, and each says the lock is paused", async () => {
  await pause(true);
  // BYPASS needs no phrase: nothing is counted.
  const bypass = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(bypass.body).toMatchObject({ ok: true, granted: true });
  expect(bypass.body.message).toContain("paused");
  expect(bypass.body.gate.bedtime_unlock_until).toBe(iso(clock + 15 * MIN));
  expect(loadState().bedtime?.phrase).toBeUndefined();
  nothingCounted();

  // The bedtime shield's Emergency button.
  clock += 20 * MIN;
  const tap = await api("/bypass", { source: "cairn-bedtime", at: iso(clock), minutes: 15 });
  expect(tap.body).toMatchObject({ ok: true, applied: true, debt_id: null, until: iso(clock + 15 * MIN) });
  nothingCounted();

  // A request Bubble approves.
  clock += 20 * MIN;
  expect((await api("/bedtime/request", { id: "req-1", reason: "taxi" })).code).toBe(200);
  await flushWakes();
  expect(wakes.at(-1)!.text).toContain("paused");
  const approve = await callHygieneTool("bedtime_unlock_approve", { id: "req-1", reason: "ok" }, { threadId: BUBBLE });
  expect(approve.isError).toBe(false);
  expect(approve.text).toContain("paused");
  expect(loadState().bedtime!.requests[0]).toMatchObject({ status: "approved", unlockUntil: iso(clock + 15 * MIN) });
  expect(loadState().bedtime!.requests[0].debtId).toBeUndefined();
  nothingCounted();

  // The free unlock is not spent on a paused lock.
  clock += 20 * MIN;
  const free = await http("/hygiene/api/v1/bedtime/free", { id: "free-1" });
  expect(free.body).toMatchObject({ ok: true, granted: true });
  expect(free.body.message).toContain("paused");
  expect(loadState().bedtime!.freeUnlocks ?? []).toEqual([]);
  expect((await status()).bedtime_free.available).toBe(true);
  nothingCounted();
});

test("while paused the adult-filter bypass counts nothing, past midnight or without a phone clock", async () => {
  await pause(true);
  // No Screen Time report: unpaused, this fails closed.
  const r = await api("/adult-filter/bypass", { phrase: "BYPASS" });
  expect(r.body).toMatchObject({ ok: true, granted: true });
  expect(r.body.message).toContain("paused");
  expect(r.body.gate.adult_filter_unlock_until).toBe(iso(clock + 15 * MIN));
  expect(loadState().adultFilter?.phrase).toBeUndefined();
  nothingCounted();
});

test("the hygiene photo gate is not paused: a hygiene shield tap still costs a debt", async () => {
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(emptyState(iso(START - 86400_000))));
  resetGateCache();
  await pause(true);
  const r = await api("/bypass", { source: "cairn-shield", at: iso(clock), minutes: 30 });
  expect(r.body.applied).toBe(true);
  expect(r.body.debt_id).not.toBeNull();
  expect(loadState().bypass.count).toBe(1);
  expect(loadState().debts).toHaveLength(1);
});

test("while paused Bubble cannot turn a lock back on, by its own change or an approval; lifting the pause allows it", async () => {
  // Sent before the pause and not yet applied: the pause replaces it.
  expect((await bubbleSet("bedtime_enabled", true)).isError).toBe(false);
  const earlier = loadState().settingsLock!.requests[0].id;
  const paused = await pause(true);
  expect(paused.text).toContain("Bedtime block");
  expect(loadState().settingsLock!.requests.find(r => r.id === earlier)!.status).toBe("superseded");
  expect((await status()).screen_time_lock.changes).toEqual([]);

  for (const field of ["bedtime_enabled", "gate_enabled", "adult_filter_enabled"]) {
    const r = await bubbleSet(field, true);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("paused");
  }
  expect((await local("/hygiene/screen-time/set", { field: "gate_enabled", value: true, reason: "x", by: `chat:${BUBBLE}` })).code).toBe(409);
  // Turning off, the wake time and app picks still work.
  expect((await bubbleSet("adult_filter_enabled", false)).isError).toBe(false);
  expect((await bubbleSet("wake_minute", 480)).isError).toBe(false);
  expect((await bubbleSet("late_apps", "pick")).isError).toBe(false);

  // Alex asks from the phone: Bubble may deny it, not approve it.
  for (const id of ["on-1", "on-2"])
    expect((await api("/screen-time/change", { id, reason: "I want it back", change: { field: "gate_enabled", before: false, after: true } })).code).toBe(200);
  await flushWakes();
  expect(wakes.at(-1)!.text).toContain("paused");
  const approve = await callHygieneTool("screen_time_change_approve", { id: "on-1", reason: "ok" }, { threadId: BUBBLE });
  expect(approve.isError).toBe(true);
  expect(approve.text).toContain("paused");
  expect(loadState().settingsLock!.requests.find(r => r.id === "on-1")!.status).toBe("pending");
  expect((await callHygieneTool("screen_time_change_deny", { id: "on-2", reason: "paused" }, { threadId: BUBBLE })).isError).toBe(false);
  expect((await api("/screen-time/change", { id: "off-1", reason: "off", change: { field: "bedtime_enabled", before: true, after: false } })).code).toBe(200);
  expect((await callHygieneTool("screen_time_change_approve", { id: "off-1", reason: "ok" }, { threadId: BUBBLE })).isError).toBe(false);

  await pause(false);
  expect((await callHygieneTool("screen_time_change_approve", { id: "on-1", reason: "ok" }, { threadId: BUBBLE })).isError).toBe(false);
  expect((await bubbleSet("bedtime_enabled", true)).isError).toBe(false);
  expect((await status()).screen_time_lock.changes.map((c: any) => c.field).sort()).toEqual(["adult_filter_enabled", "bedtime_enabled", "gate_enabled", "late_apps", "wake_minute"]);
});

test("once the pause is lifted the bedtime and adult-filter bypasses count again", async () => {
  await pause(true);
  await pause(false);
  const r = await api("/bedtime/bypass", { phrase: "BYPASS" });
  expect(r.body.granted).toBe(false);
  expect(r.body.message).toContain("BYPASS apple birch cloud");
  expect((await api("/bedtime/bypass", { phrase: "BYPASS apple birch cloud" })).body.granted).toBe(true);
  expect(loadState().bypass.count).toBe(1);
  expect(loadState().debts).toHaveLength(1);
  // No phone clock: unpaused, the adult filter fails closed again.
  expect((await api("/adult-filter/bypass", { phrase: "BYPASS" })).body.granted).toBe(false);
});
