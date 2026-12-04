import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chargeBrokenMoves, dueToday, emptyState, localTime, setZoneHistory, zonedTime, type GateState } from "../src/hygiene";
import { gateStatus, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { handleHygieneApi, setAuthenticator } from "../src/hygiene-api";

let dir: string;
let state: GateState;
let now: number;
let saved: Record<string, string | undefined>;
const night = "2026-12-03/night-teeth";
const morning = "2026-12-04/morning-teeth";
const iso = (time: string) => `2026-12-04T${time}:00.000Z`;
function move(name = night, to = "10:00") {
  state.moves ??= [];
  state.moves.push({ slot: name, from: iso("07:00"), to: iso(to), at: iso("08:26"), by: "alex", ...(name === night ? { deadline: iso("11:00") } : {}) });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hygiene-status-timing-"));
  saved = Object.fromEntries(["PROXY_STATE_DIR", "HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE"].map(k => [k, process.env[k]]));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  delete process.env.HYGIENE_GATE_REMOTE;
  now = Date.parse(iso("08:48"));
  state = emptyState("2026-12-01T00:00:00.000Z");
  state.filled["2026-12-03/shower"] = iso("07:10");
  setZoneHistory(undefined);
  resetGateCache();
  setGateDeps({ now: () => now });
  setAuthenticator(async () => ({ id: "test-phone", name: "test", role: "phone" }));
});
afterEach(() => {
  setGateDeps({}); setAuthenticator(); resetGateCache(); setZoneHistory(undefined);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(dir, { recursive: true, force: true });
});
async function status() {
  const bytes = JSON.stringify(state);
  writeFileSync(process.env.HYGIENE_GATE_STATE!, bytes);
  resetGateCache();
  const gate = gateStatus() as any;
  const url = new URL("http://localhost/hygiene/api/v1/status");
  const response = await handleHygieneApi(new Request(url, { headers: { authorization: "Bearer test" } }), url);
  expect(response?.status).toBe(200);
  const api = await response!.json() as any;
  expect(api.due_today).toEqual(gate.dueToday);
  expect(api.clear_until).toEqual(gate.clear_until);
  expect(api.due_today.map(({ slot, kind, label }: any) => ({ slot, kind, label }))).toEqual(dueToday(state, now));
  expect(readFileSync(process.env.HYGIENE_GATE_STATE!, "utf8")).toBe(bytes);
  return api;
}
test("yesterday's moved night slot retains its label and exposes its promise", async () => {
  move();
  expect(localTime(now)).toEqual({ day: "2026-12-04", minutes: 108 });
  const s = await status();
  expect(s.state).toBe("clear"); expect(s.today).toBe("2026-12-04");
  expect(s.due_today.find((r: any) => r.slot === night)).toEqual({ slot: night, kind: "teeth", label: "night teeth (Dec 3): moved to 03:00", day: "2026-12-03", moved_to: iso("10:00"), locks_at: iso("10:00"), skip_after: iso("11:00") });
  expect(s.clear_until).toEqual({ at: iso("10:00"), slots: [night], label: "Clear until 03:00 (night teeth)" });
});
test("today's moved morning slot uses midnight as its skip deadline", async () => {
  state.filled[night] = iso("07:20"); move(morning, "14:00"); now = Date.parse(iso("13:00"));
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === morning)).toMatchObject({ day: "2026-12-04", moved_to: iso("14:00"), locks_at: iso("14:00"), skip_after: "2026-12-05T07:00:00.000Z" });
  expect(s.clear_until.at).toBe(iso("14:00"));
});
test("the newest move wins", async () => {
  move(night, "09:00"); move();
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === night).moved_to).toBe(iso("10:00"));
  expect(s.clear_until.at).toBe(iso("10:00"));
});
test("a lapsed overnight move is a debt, not a future promise", async () => {
  move(); now = Date.parse(iso("11:01")); chargeBrokenMoves(state, now);
  const s = await status();
  expect(s.open_debts).toHaveLength(1);
  expect(s.due_today.some((r: any) => r.slot === night)).toBe(false);
  expect(s.clear_until).toBeNull();
});
test("a filled move disappears", async () => {
  move(); state.filled[night] = iso("08:40");
  const s = await status();
  expect(s.due_today.some((r: any) => r.slot === night)).toBe(false);
  expect(s.clear_until).toBeNull();
});
test("ordinary future items have structured timing without a clear-until promise", async () => {
  state.filled[night] = iso("08:40");
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === morning)).toMatchObject({ day: "2026-12-04", moved_to: null, locks_at: iso("12:00"), skip_after: null });
  expect(s.clear_until).toBeNull();
});
test("DELAY reports the actual morning lock and all tied slots", async () => {
  state.filled[night] = iso("08:40"); state.weighInStartsAt = state.startsAt;
  state.delay = { day: "2026-12-04", until: iso("15:00"), count: 1, history: [iso("13:00")] };
  now = Date.parse(iso("13:00"));
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === morning).locks_at).toBe(iso("15:00"));
  expect(s.clear_until).toEqual({ at: iso("15:00"), slots: [morning, "2026-12-04/morning-weight"], label: "Clear until 08:00 (morning teeth, morning weigh-in)" });
});
test("travel-excused morning never claims it will lock", async () => {
  state.filled[night] = iso("08:40");
  state.zones = [{ zone: "Asia/Tokyo", from: iso("08:00") }];
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === morning)).toMatchObject({ day: "2026-12-04", locks_at: null, moved_to: null, skip_after: null });
  expect(s.clear_until).toBeNull();
});
test("an earlier ordinary morning lock bounds a moved morning promise", async () => {
  state.filled[night] = iso("08:40"); state.weighInStartsAt = state.startsAt;
  move(morning, "14:00");
  const s = await status();
  expect(s.clear_until).toEqual({ at: iso("12:00"), slots: ["2026-12-04/morning-weight"], label: "Clear until 05:00 (morning weigh-in)" });
});
test("an armed gate never claims clear until", async () => {
  move(); delete state.filled["2026-12-03/shower"];
  const s = await status();
  expect(s.state).toBe("armed"); expect(s.clear_until).toBeNull();
});
test("a disabled gate never claims clear until", async () => {
  move(); writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "disabled");
  const s = await status();
  expect(s.state).toBe("disabled"); expect(s.clear_until).toBeNull();
});
test("gym rows expose their plan date and upcoming deadline", async () => {
  state.filled[night] = iso("08:40");
  state.gym = { plans: [{ id: "session", start: iso("17:00"), graceMin: 15, status: "planned", createdAt: iso("08:00"), log: [] }], sessions: [], checkins: [] };
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === "gym/session")).toMatchObject({ day: "2026-12-04", moved_to: null, locks_at: iso("17:15"), skip_after: null });
  expect(s.clear_until).toBeNull();
});
const localISO = (hour: number, minute = 0) => new Date(zonedTime("2026-12-04", hour * 60 + minute)).toISOString();
function deferredWithGym(mode: "MOVE" | "DELAY") {
  state.filled[night] = iso("08:40");
  const startHour = mode === "MOVE" ? 17 : 7;
  now = Date.parse(localISO(startHour - 1));
  if (mode === "MOVE") {
    move(morning);
    state.moves![0].to = localISO(19);
  } else {
    state.delay = { day: "2026-12-04", until: localISO(8), count: 1, history: [localISO(6)] };
  }
  state.gym = { plans: [{ id: "session", start: localISO(startHour), graceMin: 15, status: "planned", createdAt: iso("08:00"), log: [] }], sessions: [], checkins: [] };
  return startHour;
}
for (const mode of ["MOVE", "DELAY"] as const) {
  test(`an earlier gym deadline bounds ${mode}`, async () => {
    const hour = deferredWithGym(mode);
    const s = await status();
    expect(s.state).toBe("clear");
    expect(s.clear_until).toEqual({ at: localISO(hour, 15), slots: ["gym/session"], label: `Clear until ${String(hour).padStart(2, "0")}:15 (gym session)` });
    expect(s.due_today.find((r: any) => r.slot === "gym/session").locks_at).toBe(localISO(hour, 15));
  });
  test(`a past-deadline gym plan checking Uplifting suppresses ${mode}'s promise`, async () => {
    const hour = deferredWithGym(mode);
    now = Date.parse(localISO(hour, 16));
    const s = await status();
    expect(s.state).toBe("clear");
    expect(s.due_today.find((r: any) => r.slot === "gym/session").label).toContain("checking Uplifting");
    expect(s.clear_until).toBeNull();
  });
}
test("an in-progress gym plan with no known failure time suppresses a later promise", async () => {
  const hour = deferredWithGym("MOVE");
  now = Date.parse(localISO(hour, 10));
  state.gym!.checkins.push({ clientId: "active", kind: "start", at: localISO(hour), distanceM: 0, accuracyM: 5, receivedAt: localISO(hour) });
  const s = await status();
  expect(s.state).toBe("clear");
  expect(s.due_today.find((r: any) => r.slot === "gym/session")).toMatchObject({ label: "gym session in progress (tap Finish in Uplifting)", locks_at: null });
  expect(s.clear_until).toBeNull();
});
test("a travel-excused moved slot has no skip deadline", async () => {
  state.filled[night] = iso("08:40");
  move(morning, "14:00");
  state.zones = [{ zone: "Asia/Tokyo", from: iso("08:00") }];
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === morning)).toMatchObject({ moved_to: iso("14:00"), locks_at: null, skip_after: null });
  expect(s.clear_until).toBeNull();
});
function overnightGym(proof: "checkins" | "workout-tag", hour: number, syncedAt: string) {
  move();
  now = Date.parse(localISO(1));
  state.moves![0].at = localISO(0, 30);
  state.gym = { plans: [{ id: "overnight", start: `2026-12-03T${hour}:00:00-07:00`, graceMin: 30, proof, status: "planned", createdAt: "2026-12-03T12:00:00-07:00", log: [] }], sessions: [], checkins: [], syncedAt };
}
test("yesterday's workout-tag plan awaiting its failure time suppresses the night promise", async () => {
  overnightGym("workout-tag", 21, localISO(1));
  const s = await status();
  expect(s.state).toBe("clear");
  expect(s.due_today.some((r: any) => r.kind === "gym")).toBe(false);
  expect(s.clear_until).toBeNull();
});
test("yesterday's check-in plan awaiting a post-deadline read suppresses the night promise", async () => {
  overnightGym("checkins", 23, "2026-12-03T23:20:00-07:00");
  const s = await status();
  expect(s.state).toBe("clear");
  expect(s.due_today.some((r: any) => r.kind === "gym")).toBe(false);
  expect(s.clear_until).toBeNull();
});
test("a missed gym plan hidden by a stale read suppresses the night promise", async () => {
  overnightGym("checkins", 23, "2026-12-03T23:40:00-07:00");
  const s = await status();
  expect(s.state).toBe("clear");
  expect(s.due_today.some((r: any) => r.kind === "gym")).toBe(false);
  expect(s.clear_until).toBeNull();
});
test("an unlisted plan whose grace crosses midnight bounds the night promise", async () => {
  overnightGym("checkins", 23, localISO(1));
  state.gym!.plans[0].graceMin = 150;
  const s = await status();
  expect(s.state).toBe("clear");
  expect(s.due_today.some((r: any) => r.kind === "gym")).toBe(false);
  expect(s.clear_until).toEqual({ at: localISO(1, 30), slots: ["gym/overnight"], label: "Clear until 01:30 (gym session)" });
});
test("a stop before the move deadline removes its skip promise", async () => {
  move();
  state.cancellations = { "night-teeth": { at: iso("10:30"), reason: "scheduled stop" } };
  const s = await status();
  expect(s.due_today.find((r: any) => r.slot === night)).toMatchObject({ moved_to: iso("10:00"), locks_at: iso("10:00"), skip_after: null });
  expect(chargeBrokenMoves(state, Date.parse(iso("11:00")))).toEqual([]);
});
