/**
 * dhg3 M1: the gate's run core (design-r5 §4.4-4.5): staged saves, the commit step, effects
 * at DONE and FAILED, the wake fence and its settle. Rows: X-3, Z-1, P-5, P-6, P-17, P-18,
 * P-19, X-4, X-5, X-6, X-8, X-9, X-10, X-11, T-8. (MF1-MF3: hygiene-run-mf.test.ts;
 * X-7/T-13: hygiene-ask.test.ts.)
 *
 * Permits are written into the permit file by hand: the route that grants them is M2.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emptyState, setZoneHistory, zoneAt, zonedTime, type GateState } from "../src/hygiene";
import {
  bedtimeAction,
  flushWakes,
  gateRequest,
  gateStatus,
  handleHygieneRoute,
  refreshFaults,
  resetGateCache,
  setGateDeps,
  testOnlyRunInternals,
} from "../src/hygiene-gate";
import { PERMIT_MS, permitsPath, type Permit } from "../src/hygiene-permits";
import { liveRuns, monoMs, self, setRunTestHooks } from "../src/hygiene-run";
import { noteLockReport } from "../src/hygiene-settings-lock";
import { flushWakes as flushQueue, type Fence } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";
const C = "01a15cc2-0000-7000-8000-00000000000c";
/** Bubble: bedtime requests and lock notices go to it. */
const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
const GATE_OWNER = "1da90fc5-6b97-4945-9127-7e46e50c6a23";

let directory = "";
let run = 0;
let clock = at("05:30");
let wakes: Array<{ id: string; thread: string; text: string }> = [];
let verdict: { kind: string; confidence: number; reason: string } = { kind: "none", confidence: 0.9, reason: "no person" };
let fixClosed = false;
const saved: Record<string, string | undefined> = {};

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const stateDir = () => dirname(statePath());
const heldPath = () => join(stateDir(), "hygiene-held.json");
const disk = (): GateState => JSON.parse(readFileSync(statePath(), "utf8"));
const store = (): { held: Array<{ thread: string; key: string }>; wakes: Array<Record<string, any>> } => JSON.parse(readFileSync(heldPath(), "utf8"));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = (startsAt = at("05:00")) => ({
  version: 1,
  startsAt: new Date(startsAt).toISOString(),
  images: [],
  filled: {},
  bypass: { count: 0, until: null, history: [] },
  debts: [],
  notes: [],
  extraGatedTriggers: [],
});
const heldEntry = (thread: string, key: string, text: string, when = at("04:30")) => ({ thread, key, at: new Date(when).toISOString(), text, attachments: 0 });
const putStore = (held: unknown[], wakeList: unknown[] = []) => writeFileSync(heldPath(), JSON.stringify({ held, wakes: wakeList }));

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-run-"));
  for (const key of ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR"]) saved[key] = process.env[key];
});
afterAll(() => {
  setGateDeps({});
  resetGateCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  run++;
  const dir = join(directory, `state-${run}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, `disabled-${run}`);
  clock = at("05:30");
  wakes = [];
  verdict = { kind: "none", confidence: 0.9, reason: "no person" };
  fixClosed = false;
  setRunTestHooks({});
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async (wake) => {
      wakes.push(wake);
      return "sent";
    },
    classify: async () => verdict as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
    fixStatus: () => (fixClosed ? "closed" : "open"),
  });
  put(baseState());
});

afterEach(async () => {
  setRunTestHooks({});
  await flushWakes();
  setGateDeps({});
  resetGateCache();
});

// ---- Fixtures ----

const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const text = (t: string) => ({ type: "input_text", text: t });
const photo = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`, detail: "auto" });
const user = (...content: unknown[]): ResponseInputItem => ({ type: "message", role: "user", content }) as ResponseInputItem;
const env = user(text("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"));
const turn = (thread: string, ...content: unknown[]): ResponsesRequest =>
  ({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, user(...content)] }) as ResponsesRequest;
const sha = (name: string) => createHash("sha256").update(Buffer.from(name)).digest("hex");

const route = async (path: string, body: unknown) => {
  const url = new URL(`http://localhost/hygiene/${path}`);
  return (await handleHygieneRoute(new Request(url, { method: "POST", body: JSON.stringify(body) }), url)) ?? new Response(null, { status: 404 });
};

/** A permit granted `PERMIT_MS - ttlMs` ago on this boot: it closes in `ttlMs`. */
const permit = (ttlMs: number, over: Partial<Permit> = {}): Permit => ({
  id: `p-${Math.random().toString(16).slice(2)}`,
  kind: "release",
  shas: [],
  boot: self.boot,
  grantedAtMono: monoMs() - (PERMIT_MS - ttlMs),
  grantedAtWall: Date.now(),
  by: self,
  ...over,
});
const openPermit = (...permits: Permit[]) => writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits, hold: null, copies: [] }));

// A peer's lock, taken in this process on its own open file (flock is per open file, so
// src/filelock's own attempt fails exactly as it would against another proxy copy).
const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
function grabLock(path: string): () => void {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  if (libc.symbols.flock(fd, 2 | 4) !== 0) throw new Error(`could not take ${path}`);
  let open = true;
  return () => {
    if (open) closeSync(fd);
    open = false;
  };
}
const permitLock = () => join(stateDir(), "hygiene-permits.lock");

const wakesFor = (thread: string) => wakes.filter((w) => w.thread === thread);

// ---- X-3 and Z-1 ----

test("X-3: saveState refuses to run outside a serialized run", () => {
  expect(() => testOnlyRunInternals.saveState(emptyState(new Date(clock).toISOString()))).toThrow(/SaveOutsideRun/);
});

test("Z-1: a zone-change save is judged under each state's own zones, and the global history is restored", () => {
  // 04:30 in Vancouver: the morning teeth slot (05:00) is not due; in Chicago it is 06:30, past
  // it (a 2 h shift opens no travel window).
  clock = at("04:30");
  const old = { ...emptyState(new Date(at("01:00")).toISOString()), zones: [] } as GateState;
  const next = structuredClone(old);
  next.zones = [{ zone: "America/Chicago", from: new Date(at("03:30")).toISOString(), seenAt: new Date(at("03:30")).toISOString() }];
  setZoneHistory(old.zones);
  const before = zoneAt(clock);
  const found = testOnlyRunInternals.conflicting(next, old, [permit(5_000)]);
  expect(zoneAt(clock)).toBe(before);
  // Arming under Chicago, clear under Vancouver: a W1 conflict. The same zones both ways: none.
  expect(found).toHaveLength(1);
  expect(testOnlyRunInternals.conflicting(structuredClone(old), old, [permit(5_000)])).toHaveLength(0);
});

// ---- Holds (W1, W3) and disarms ----

describe("a save that makes an open permit wrong waits for it; nothing else does", () => {
  const openDebt = () => {
    const state = baseState(at("05:00", "2026-10-09"));
    (state.debts as unknown[]).push({ id: "a", at: new Date(at("04:00")).toISOString(), skipped: ["morning teeth"], items: ["morning-teeth"], status: "open" });
    put(state);
  };

  test("P-5: a ruling that opens a penance is renamed only once the release permit closes; its reply follows", async () => {
    openDebt();
    expect(gateStatus().armed).toBe(false);
    openPermit(permit(900));
    const started = Date.now();
    const answer = route("debt/a/resolve", { verdict: "unjustified", reason: "skipped it", penance: "brush twice" });
    await Bun.sleep(300);
    // Still the pre-ruling state on disk while the permit is open.
    expect(disk().debts[0].status).toBe("open");
    // The waiting save set this process's hold marker (no new permit while it lives).
    const during = JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
    expect(during.hold?.pid).toBe(process.pid);
    expect(during.hold?.phase).toBe("holding");
    const response = await answer;
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(disk().debts[0].status).toBe("penance");
    expect(gateStatus().armed).toBe(true);
    // The queue is empty: the marker is gone.
    await Bun.sleep(50);
    expect(JSON.parse(readFileSync(permitsPath(statePath()), "utf8")).hold).toBeNull();
  });

  test("P-18: a run that throws after staging still commits, after the permit closes, then rethrows", async () => {
    openPermit(permit(500));
    putStore([heldEntry(B, "k3", "held in B")]);
    clock = at("04:59");
    const order: string[] = [];
    const started = Date.now();
    const run = testOnlyRunInternals.serialized(async () => {
      const state = disk();
      state.debts.push({ id: "z", at: new Date(clock - 60_000).toISOString(), skipped: [], items: [], status: "open" });
      // Arms the gate (a penance due now) while the release permit is open: staged.
      state.debts.push({ id: "p", at: new Date(clock - 60_000).toISOString(), skipped: [], items: [], status: "penance", ruledAt: new Date(clock - 60_000).toISOString(), penance: { description: "x", setAt: new Date(clock - 60_000).toISOString() } } as never);
      testOnlyRunInternals.saveState(state);
      order.push("staged");
      throw new Error("boom after staging");
    });
    await expect(run).rejects.toThrow("boom after staging");
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(disk().debts.map((d) => d.id)).toEqual(["z", "p"]);
    expect(order).toEqual(["staged"]);
  });

  test("P-17 / T-2: a disarming or neutral save never waits on an open permit", async () => {
    openDebt();
    openPermit(permit(3_000));
    const started = Date.now();
    const response = await route("debt/a/resolve", { verdict: "justified", reason: "was ill" });
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(500);
    expect(disk().debts[0].status).toBe("justified");
  });

  test("P-17: BYPASS while armed is renamed at once with a release permit open", async () => {
    expect((await gateRequest(turn(A, text("hello")))).action).toBe("respond");
    openPermit(permit(3_000));
    const started = Date.now();
    const decision = await gateRequest(turn(A, text("BYPASS maple river otter")));
    expect(decision.action).toBe("respond");
    expect(Date.now() - started).toBeLessThan(500);
    expect(gateStatus().armed).toBe(false);
  });

  test("P-6, X-4, P-19, T-8: a photo that withholds a carried sha waits; no hold is removed and no wake sent before the rename", async () => {
    // Armed (morning teeth since 05:00); B holds h3. A lookup permit carries the photo A is about to send.
    putStore([heldEntry(B, "k3", "held in B")]);
    openPermit(permit(900, { kind: "lookup", shas: [sha("teeth-1")] }));
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    let lag = 0;
    let last = Date.now();
    const ticker = setInterval(() => {
      lag = Math.max(lag, Date.now() - last - 10);
      last = Date.now();
    }, 10);
    const started = Date.now();
    const decision = gateRequest(turn(A, text("here"), photo("teeth-1")));
    await Bun.sleep(300);
    // A flush already running, and both copies' timers, during the hold: nothing goes out.
    await flushQueue(statePath(), async (w) => (wakes.push(w), "sent"), () => clock);
    expect(wakes).toHaveLength(0);
    expect(store().held).toHaveLength(1);
    expect(gateStatus().armed).toBe(true);
    const answer = await decision;
    clearInterval(ticker);
    expect(answer.action).toBe("forward");
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(lag).toBeLessThan(50);
    await flushWakes();
    expect(wakesFor(B)).toHaveLength(1);
    expect(wakesFor(B)[0].text).toContain("held in B");
    expect(store().held).toHaveLength(0);
    await flushWakes();
    expect(wakesFor(B)).toHaveLength(1);
  });

  test("P-6 control: a lookup permit for another sha holds nothing", async () => {
    openPermit(permit(3_000, { kind: "lookup", shas: [sha("other")] }));
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    const started = Date.now();
    expect((await gateRequest(turn(A, text("here"), photo("teeth-1")))).action).toBe("forward");
    expect(Date.now() - started).toBeLessThan(500);
  });
});

// ---- Gate faults: X-5, X-8, X-9 ----

describe("gate-fault rulings", () => {
  const fault = { verdict: "justified", reasonClass: "gate_fault", reason: "cancel did not stick", item: "morning-walk", fixRef: { kind: "q", id: "gate-fault-escalation" } };
  beforeEach(() => {
    clock = zonedTime("2026-11-04", 360);
    const state = emptyState(new Date(zonedTime("2026-11-04", 300)).toISOString());
    state.walkStartsAt = state.startsAt;
    state.filled["2026-11-04/morning-teeth"] = new Date(clock).toISOString();
    state.debts = ["a", "b"].map((id) => ({ id, at: new Date(clock).toISOString(), skipped: ["15-min outdoor walk"], items: ["morning-walk"], status: "open" as const }));
    put(state);
  });
  const faultWakes = () => wakesFor(GATE_OWNER);

  test("X-5: a fault wake queued in a held run is never sent by any flush before the rename; once after", async () => {
    expect((await route("debt/a/resolve", fault)).status).toBe(200);
    const release = grabLock(permitLock());
    const ruling = route("debt/b/resolve", fault);
    await Bun.sleep(200);
    // This copy's timer and the peer's both reach flushOnce during the hold.
    await flushQueue(statePath(), async (w) => (wakes.push(w), "sent"), () => clock);
    await flushQueue(statePath(), async (w) => (wakes.push(w), "sent"), () => clock);
    expect(faultWakes()).toHaveLength(0);
    expect(store().wakes.some((w) => w.fence)).toBe(true);
    release();
    expect((await ruling).status).toBe(200);
    await flushWakes();
    expect(faultWakes()).toHaveLength(1);
    await flushWakes();
    expect(faultWakes()).toHaveLength(1);
  });

  test("X-9: a release an earlier rename justified survives a later failed commit; the fault wake is queued again", async () => {
    expect((await route("debt/a/resolve", fault)).status).toBe(200);
    putStore([heldEntry(B, "k3", "held in B", clock - 60_000)]);
    // :2159 renames directly; the next save (queueFaults' marker) meets a busy permit lock and
    // its commit fails.
    let saves = 0;
    let release: (() => void) | null = null;
    setRunTestHooks({
      beforeSave: () => {
        if (++saves === 2) {
          release = grabLock(permitLock());
          setTimeout(() => release!(), 100);
        }
      },
      commitWrite: () => {
        throw new Error("EIO: injected commit failure");
      },
    });
    const response = await route("debt/b/resolve", fault);
    setRunTestHooks({});
    expect(response.status).toBe(200);
    expect(disk().debts.find((d) => d.id === "b")!.status).toBe("justified");
    // FAILED deleted the fault wake whose marker never reached disk; its kick's refreshFaults
    // queues it again. B is released from the committed ruling. Each is sent exactly once.
    await flushWakes();
    expect(wakesFor(B)).toHaveLength(1);
    expect(faultWakes()).toHaveLength(1);
    await flushWakes();
    expect(wakesFor(B)).toHaveLength(1);
    expect(faultWakes()).toHaveLength(1);
  });

  test("X-8: refreshFaults whose only save fails at the commit resolves; the wake is deleted, then queued and sent once", async () => {
    const state = disk();
    // Already carries the repair status a read adds, so queueFaults makes the run's only save.
    state.suspensions = [{ item: "morning-walk", at: new Date(clock).toISOString(), debtId: "b", fixRef: { kind: "q", id: "x" }, repairStatus: "open" }] as never;
    put(state);
    let release: (() => void) | null = null;
    setRunTestHooks({
      beforeSave: () => {
        release ??= grabLock(permitLock());
        setTimeout(() => release!(), 50);
      },
      commitWrite: () => {
        throw new Error("ENOSPC: injected commit failure");
      },
    });
    await refreshFaults();
    setRunTestHooks({});
    expect(store().wakes).toHaveLength(0);
    expect(disk().suspensions?.[0].notificationQueuedAt).toBeUndefined();
    await flushWakes();
    expect(faultWakes()).toHaveLength(1);
    await flushWakes();
    expect(faultWakes()).toHaveLength(1);
  });
});

// ---- The fence: X-6, X-11 ----

describe("fenced wakes are decided from the state file", () => {
  const otherBoot: Fence["boot"] = "00000000-0000-0000-0000-000000000000";
  const fence = (ref: Fence["ref"], owner: Partial<Fence> = {}): Fence => ({ boot: otherBoot, pid: 12345, start: "1", run: 1, ref, ...owner });
  const bedtimeId = (id: string, at: string) => `hygiene-notice-${Date.parse(at)}-${createHash("sha256").update(`bedtime/${id}`).digest("hex").slice(0, 12)}`;
  const lockId = (id: string, at: string) => `hygiene-notice-${Date.parse(at)}-${createHash("sha256").update(`settings-lock/${id}`).digest("hex").slice(0, 12)}`;
  const send = async (w: { id: string; thread: string; text: string }) => (wakes.push(w), "sent" as const);

  test("X-6 (b): a dead run's wakes whose markers reached disk are sent once, by the peer, after hours, or under a new boot", async () => {
    const when = new Date(clock - 60_000).toISOString();
    const state = disk() as GateState & Record<string, any>;
    state.bedtime = { requests: [{ id: "bed-on", reason: "r", at: when, by: "cairn", status: "pending", notificationQueuedAt: when }, { id: "bed-off", reason: "r", at: when, by: "cairn", status: "pending" }] } as never;
    state.settingsLock = { requests: [], notices: [{ id: "n-on", at: when, text: "lock on", queuedAt: when }, { id: "n-off", at: when, text: "lock off" }] } as never;
    state.suspensions = [{ item: "morning-walk", at: when, debtId: "d", fixRef: { kind: "q", id: "x" }, notificationQueuedAt: when }] as never;
    put(state);
    const dead = { pid: 2 ** 22 + 7, start: "1", boot: self.boot }; // same boot, a pid that is not running
    putStore([], [
      { id: bedtimeId("bed-on", when), thread: BUBBLE, at: when, text: "bedtime on", fence: fence({ kind: "bedtime", id: "bed-on" }) },
      { id: bedtimeId("bed-off", when), thread: BUBBLE, at: when, text: "bedtime off", fence: fence({ kind: "bedtime", id: "bed-off" }, dead) },
      { id: lockId("n-on", when), thread: BUBBLE, at: when, text: "lock on", fence: fence({ kind: "lock", id: "n-on" }, dead) },
      { id: lockId("n-off", when), thread: BUBBLE, at: when, text: "lock off", fence: fence({ kind: "lock", id: "n-off" }) },
      { id: `hygiene-unlock-${Date.parse(when)}-aaaaaaaaaaaa`, thread: GATE_OWNER, at: when, text: "fault on", fence: fence({ kind: "fault", item: "morning-walk", debtId: "d", at: when, marker: "notificationQueuedAt" }) },
      { id: `hygiene-unlock-${Date.parse(when)}-bbbbbbbbbbbb`, thread: GATE_OWNER, at: when, text: "receipt off", fence: fence({ kind: "fault", item: "morning-walk", debtId: "d", at: when, marker: "receiptNoticeQueuedAt" }) },
      { id: "ask-delivery-1", thread: BUBBLE, at: when, ask: { askId: "ask-1", generation: 1 }, fence: fence({ kind: "ask", askId: "ask-1", generation: 1 }) },
    ]);
    clock += 2 * 3_600_000;
    await flushQueue(statePath(), send, () => clock);
    expect(wakes.map((w) => w.text).sort()).toEqual(["bedtime on", "fault on", "lock on"]);
    const left = store().wakes;
    expect(left.some((w) => w.fence)).toBe(false);
    // Markers absent: deleted, never sent (the ask too: its delivery is not in the state).
    expect(left.map((w) => w.text ?? w.id).filter((t) => /off|ask/.test(t))).toEqual([]);
    await flushQueue(statePath(), send, () => clock);
    expect(wakes).toHaveLength(3);
  });

  test("X-6 (c): an ended run of this process is settled at the next flush; a live peer's entry is left alone", async () => {
    const when = new Date(clock - 60_000).toISOString();
    const state = disk() as GateState & Record<string, any>;
    state.bedtime = { requests: [{ id: "mine", reason: "r", at: when, by: "cairn", status: "pending", notificationQueuedAt: when }, { id: "peer", reason: "r", at: when, by: "cairn", status: "pending", notificationQueuedAt: when }] } as never;
    put(state);
    const peer = Bun.spawn(["sleep", "5"]);
    const peerStart = readFileSync(`/proc/${peer.pid}/stat`, "utf8").split(") ")[1].split(" ")[19];
    const endedRun = 10 ** 9;
    expect(liveRuns.has(endedRun)).toBe(false);
    putStore([], [
      { id: bedtimeId("mine", when), thread: BUBBLE, at: when, text: "mine", fence: fence({ kind: "bedtime", id: "mine" }, { ...self, run: endedRun }) },
      { id: bedtimeId("peer", when), thread: BUBBLE, at: when, text: "peer", fence: fence({ kind: "bedtime", id: "peer" }, { boot: self.boot, pid: peer.pid, start: peerStart }) },
    ]);
    await flushQueue(statePath(), send, () => clock);
    peer.kill();
    expect(wakes.map((w) => w.text)).toEqual(["mine"]);
    expect(store().wakes.find((w) => w.text === "peer")?.fence).toBeDefined();
  });

  test("X-11: a live run re-queuing a dead owner's fenced id adopts it, in either order; exactly one send", async () => {
    for (const settleFirst of [false, true]) {
      wakes = [];
      clock += 3_600_000;
      const id = `req-${settleFirst}`;
      const when = new Date(clock - 60_000).toISOString();
      const state = disk() as GateState & Record<string, any>;
      state.bedtime = { requests: [{ id, reason: "late night", at: when, by: "cairn", status: "pending" }] } as never;
      put(state);
      putStore([], [{ id: bedtimeId(id, when), thread: BUBBLE, at: when, text: "queued by a dead run", fence: fence({ kind: "bedtime", id }) }]);
      if (settleFirst) await flushQueue(statePath(), send, () => clock);
      expect(wakes).toHaveLength(0);
      // The gate's flush queues the request again (its marker is unset on disk). Appending
      // first: its run is held at the commit while a peer's flush settles; the live run owns
      // the entry by then, so the settle leaves it, and the run's own settle sends it once.
      let release: (() => void) | null = null;
      if (!settleFirst)
        setRunTestHooks({
          beforeSave: () => {
            release ??= grabLock(permitLock());
          },
        });
      const queued = flushWakes();
      if (!settleFirst) {
        await Bun.sleep(50);
        await flushQueue(statePath(), send, () => clock);
        expect(wakes).toHaveLength(0);
        release!();
        setRunTestHooks({});
      }
      await queued;
      await flushWakes();
      expect(wakes).toHaveLength(1);
      expect(disk().bedtime!.requests[0].notificationQueuedAt).toBeDefined();
    }
  });

  test("X-11 retention: a queued lock notice whose wake is fenced outlives the 30-day and 200-notice limits", async () => {
    const old = new Date(clock - 31 * 86_400_000).toISOString();
    const state = disk() as GateState & Record<string, any>;
    state.settingsLock = { requests: [], notices: [{ id: "old", at: old, text: "old notice", queuedAt: old }] } as never;
    putStore([], [{ id: lockId("old", old), thread: BUBBLE, at: old, text: "old notice", fence: fence({ kind: "lock", id: "old" }) }]);
    for (let i = 0; i < 205; i++) noteLockReport(state, { settings_lock: true }, { settings_lock: false, build: "b" }, `dev-${i}`, clock + i);
    const notices = (state.settingsLock as { notices: Array<{ id: string }> }).notices;
    expect(notices.some((n) => n.id === "old")).toBe(true);
    expect(notices.length).toBe(200);
    put(state);
    await flushQueue(statePath(), send, () => clock);
    expect(wakes.filter((w) => w.text === "old notice")).toHaveLength(1);
  });

  test("X-6 (a): a bedtime request whose run never committed leaves no wake at all, and nothing is sent", async () => {
    let release: (() => void) | null = null;
    setRunTestHooks({
      beforeSave: () => {
        release ??= grabLock(permitLock());
        setTimeout(() => release!(), 50);
      },
      commitWrite: () => {
        throw new Error("EIO: injected commit failure");
      },
    });
    // The request's own save has no local catch: its commit failure reaches the caller, as a
    // synchronous failure of that save does today.
    await expect(bedtimeAction("request", { id: "night-1", reason: "finishing a call" }, "cairn")).rejects.toThrow(/injected/);
    setRunTestHooks({});
    expect(disk().bedtime?.requests ?? []).toHaveLength(0);
    expect(store().wakes).toHaveLength(0);
    await flushWakes();
    expect(wakes).toHaveLength(0);
  });
});

// ---- Covers (X-10) ----

test("X-10: a note that committed with its covers is never repeated, though the release apply failed", async () => {
  clock = at("04:59");
  putStore([heldEntry(A, "k1", "first held in A"), heldEntry(A, "k2", "second held in A"), heldEntry(B, "k3", "held in B")]);
  // The held store's lock is busy for both of DONE's writes (settle, then apply): both throw.
  const child = Bun.spawn(["flock", "-x", `${heldPath()}.lock`, "-c", "echo locked; sleep 4.5"], { stdout: "pipe" });
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  const first = await gateRequest(turn(A, text("a new message in A")));
  expect(JSON.stringify(first)).toContain("first held in A");
  await child.exited;
  // A's next turn carries no second note; another chat's turn releases B once, with h3 only.
  const second = await gateRequest(turn(A, text("another message in A")));
  expect(JSON.stringify(second)).not.toContain("first held in A");
  await gateRequest(turn(C, text("hello from C")));
  await flushWakes();
  expect(wakesFor(A)).toHaveLength(0);
  expect(wakesFor(B)).toHaveLength(1);
  expect(wakesFor(B)[0].text).toContain("held in B");
  expect(wakesFor(B)[0].text).not.toContain("held in A");
  expect(store().held).toHaveLength(0);
}, 15_000);
