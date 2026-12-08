/**
 * dhg3 M1 review round 1 (m1-r1-lane-confirmations.md), each written red first:
 * - C-H1: a note covers only the held entries it listed, never a later hold of the same key;
 * - O-H1: settle decides fenced wakes from state read under the store lock (two processes);
 * - O-H2: a failed pid write never leaks the permit lock's flock;
 * - O-M1: a failed draining-marker write after the rename is not a failed commit;
 * - O-M2: two-process crash fixtures (a peer's adoption and death; a note committed by a
 *   copy that died before DONE).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zonedTime, type GateState } from "../src/hygiene";
import { setPidWriteFault } from "../src/filelock";
import { flushWakes, gateRequest, handleHygieneRoute, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { acquirePermitLock, PERMIT_MS, permitsPath, readPermits, type Permit } from "../src/hygiene-permits";
import { monoMs, processStart, self, setRunTestHooks } from "../src/hygiene-run";
import { flushWakes as flushQueue, holdMessage, type Fence } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const B = "01a15cc2-0000-7000-8000-000000000001";
const C = "01a15cc2-0000-7000-8000-00000000000c";
const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
const PEER = join(import.meta.dir, "fixtures", "hygiene-peer.ts");

let directory = "";
let run = 0;
let clock = at("05:30");
let wakes: Array<{ id: string; thread: string; text: string }> = [];
let verdict = { kind: "none", confidence: 0.9, reason: "no person" };
const saved: Record<string, string | undefined> = {};

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const stateDir = () => dirname(statePath());
const heldPath = () => join(stateDir(), "hygiene-held.json");
const disk = (): GateState & Record<string, any> => JSON.parse(readFileSync(statePath(), "utf8"));
const store = (): { held: Array<{ thread: string; key: string; text: string }>; wakes: Array<Record<string, any>> } => JSON.parse(readFileSync(heldPath(), "utf8"));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = () => ({
  version: 1,
  startsAt: new Date(at("05:00")).toISOString(),
  images: [],
  filled: {},
  bypass: { count: 0, until: null, history: [] },
  debts: [],
  notes: [],
  extraGatedTriggers: [],
});
const heldEntry = (thread: string, key: string, text: string, when = at("04:30")) => ({ thread, key, at: new Date(when).toISOString(), text, attachments: 0 });
const putStore = (held: unknown[], wakeList: unknown[] = []) => writeFileSync(heldPath(), JSON.stringify({ held, wakes: wakeList }));
const wakesFor = (thread: string) => wakes.filter((w) => w.thread === thread);
const send = async (w: { id: string; thread: string; text: string }) => (wakes.push(w), "sent" as const);

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-run-r2-"));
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
  setRunTestHooks({});
  setPidWriteFault(null);
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: send,
    classify: async () => verdict as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
  });
  put(baseState());
});
afterEach(async () => {
  setRunTestHooks({});
  setPidWriteFault(null);
  await flushWakes();
  setGateDeps({});
  resetGateCache();
});

const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const text = (t: string) => ({ type: "input_text", text: t });
const photo = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`, detail: "auto" });
const user = (...content: unknown[]): ResponseInputItem => ({ type: "message", role: "user", content }) as ResponseInputItem;
const assistant = (t: string): ResponseInputItem => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: t }] }) as ResponseInputItem;
const env = user(text("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"));
const request = (thread: string, ...input: ResponseInputItem[]): ResponsesRequest =>
  ({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, ...input] }) as ResponsesRequest;
const sha = (name: string) => createHash("sha256").update(Buffer.from(name)).digest("hex");
const route = async (path: string, body: unknown) => {
  const url = new URL(`http://localhost/hygiene/${path}`);
  return (await handleHygieneRoute(new Request(url, { method: "POST", body: JSON.stringify(body) }), url)) ?? new Response(null, { status: 404 });
};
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
const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
/** Whether another open file can take `path` right now (as a peer copy would). */
function takeable(path: string): boolean {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    return libc.symbols.flock(fd, 2 | 4) === 0;
  } finally {
    closeSync(fd);
  }
}
const permitLock = () => join(stateDir(), "hygiene-permits.lock");

// ---- A peer proxy copy (test/fixtures/hygiene-peer.ts) ----

async function waitFor(path: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`peer never reached ${path}`);
    await Bun.sleep(10);
  }
}
function peer(mode: string, extra: Record<string, string> = {}) {
  const tag = `${mode}-${Math.random().toString(16).slice(2)}`;
  const ready = join(stateDir(), `${tag}.ready`);
  const resume = join(stateDir(), `${tag}.resume`);
  const child = Bun.spawn([process.execPath, PEER, mode], {
    env: { ...process.env, PEER_CLOCK_MS: String(clock), PEER_READY: ready, PEER_RESUME: resume, ...extra },
    stdout: "inherit",
    stderr: "inherit",
  });
  return { child, ready: () => waitFor(ready), resume: () => writeFileSync(resume, "") };
}

// ---- C-H1 ----

test("C-H1: a note's covers never swallow a later hold of the same message key", async () => {
  // Day 1: "go" is held, then A's photo opens the gate and A gets the note covering it.
  expect((await gateRequest(request(A, user(text("go"))))).action).toBe("respond");
  clock = at("05:40");
  verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
  const opened = await gateRequest(request(A, user(text("go")), assistant("locked"), user(photo("teeth-1"))));
  expect(JSON.stringify(opened)).toContain("hygiene-gate-note");
  expect(disk().notes.some((n: { covers?: string[] }) => n.covers?.length)).toBe(true);
  // Day 2, armed again: a fresh history (compaction) sends "go" again, with the same key.
  clock = at("05:30", "2026-10-09");
  verdict = { kind: "none", confidence: 0.9, reason: "no person" };
  expect((await gateRequest(request(A, user(text("go"))))).action).toBe("respond");
  expect(store().held.map((h) => h.text)).toEqual(["go"]);
  // A flush must keep it, and the next release must wake A for it.
  await flushWakes();
  expect(store().held.map((h) => h.text)).toEqual(["go"]);
  expect((await gateRequest(request(C, user(text("BYPASS maple river otter")))) ).action).toBe("respond");
  await flushWakes();
  expect(wakesFor(A)).toHaveLength(1);
  expect(wakesFor(A)[0].text).toContain("go");
});

// ---- O-H1 and O-M2: two copies ----

describe("two proxy copies", () => {
  const bedtimeId = (id: string, when: string) => `hygiene-notice-${Date.parse(when)}-${createHash("sha256").update(`bedtime/${id}`).digest("hex").slice(0, 12)}`;
  const deadFence = (ref: Fence["ref"]): Fence => ({ boot: "00000000-0000-0000-0000-000000000000", pid: 12345, start: "1", run: 1, ref });

  test("O-H1: A observes a dead owner's wake, B adopts it, commits its marker and dies, A resumes: sent once", async () => {
    const when = new Date(clock - 60_000).toISOString();
    const state = disk();
    state.bedtime = { requests: [{ id: "r1", reason: "finishing a call", at: when, by: "cairn", status: "pending" }] };
    put(state);
    putStore([], [{ id: bedtimeId("r1", when), thread: BUBBLE, at: when, text: "bedtime r1", fence: deadFence({ kind: "bedtime", id: "r1" }) }]);
    // A: settles, paused after its unlocked reads (the marker is absent then).
    const a = peer("settle");
    await a.ready();
    // B: re-queues the request (adopting the wake), renames the marker, dies before DONE.
    const b = peer("flush");
    await b.ready();
    expect(disk().bedtime?.requests[0]?.notificationQueuedAt).toBeDefined();
    expect(store().wakes[0].fence.pid).toBe(b.child.pid);
    b.child.kill("SIGKILL");
    await b.child.exited;
    a.resume();
    expect(await a.child.exited).toBe(0);
    // The marker is on disk, so the wake must still exist; any later flush sends it once.
    await flushQueue(statePath(), send, () => clock);
    await flushQueue(statePath(), send, () => clock);
    expect(wakes.filter((w) => w.text === "bedtime r1")).toHaveLength(1);
  }, 30_000);

  test("O-M2 covers retry: a copy commits the note and dies before DONE; the peer never notes or wakes those messages again", async () => {
    clock = at("04:59");
    putStore([heldEntry(A, "k1", "first held in A"), heldEntry(A, "k2", "second held in A"), heldEntry(B, "k3", "held in B")]);
    const a = peer("turn", { PEER_THREAD: A, PEER_TEXT: "a new message in A" });
    await a.ready();
    // The note names its two holds (id-less here, so `@at` only) and its version mark.
    expect(disk().notes.some((n: { covers?: string[] }) => n.covers?.length === 3 && n.covers.includes("#v2"))).toBe(true);
    expect(store().held).toHaveLength(3);
    a.child.kill("SIGKILL");
    await a.child.exited;
    // This copy: a flush drops what the committed note covers; the next release wakes B once.
    await flushWakes();
    expect(store().held.map((h) => h.text)).toEqual(["held in B"]);
    expect(JSON.stringify(await gateRequest(request(A, user(text("another message in A")))))).not.toContain("first held in A");
    await gateRequest(request(C, user(text("hello from C"))));
    await flushWakes();
    expect(wakesFor(A)).toHaveLength(0);
    expect(wakesFor(B)).toHaveLength(1);
    expect(wakesFor(B)[0].text).not.toContain("held in A");
  }, 30_000);
});

// ---- O-H2 ----

for (const step of ["truncate", "write"] as const)
  test(`O-H2: a failed pid ${step} on the permit lock leaks no flock; the next save completes`, async () => {
    const state = disk();
    state.debts = ["a", "b"].map((id) => ({ id, at: new Date(at("04:00")).toISOString(), skipped: [], items: [], status: "open" }));
    put(state);
    setPidWriteFault((path, which) => {
      if (path === permitLock() && which === step) throw new Error(`ENOSPC: injected ${which}`);
    });
    const failed = await route("debt/a/resolve", { verdict: "justified", reason: "was ill" }).catch((error: Error) => error);
    setPidWriteFault(null);
    expect(failed instanceof Response ? failed.status : 500).toBeGreaterThanOrEqual(500);
    expect(takeable(permitLock())).toBe(true);
    const next = await Promise.race([route("debt/b/resolve", { verdict: "justified", reason: "was ill" }), Bun.sleep(3_000).then(() => "stuck" as const)]);
    expect(next).not.toBe("stuck");
    expect((next as Response).status).toBe(200);
    expect(disk().debts.find((d) => d.id === "b")!.status).toBe("justified");
  }, 10_000);

// ---- O-M1 ----

// ---- r1 L3 (Darwin): the permit lock's other failure modes ----

test("L3: a permit file of another version is read as no permits, and a save completes", async () => {
  const state = disk();
  state.debts = [{ id: "a", at: new Date(at("04:00")).toISOString(), skipped: [], items: [], status: "open" }];
  put(state);
  writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 3, permits: [{ id: "x" }] }));
  expect(readPermits(statePath()).permits).toHaveLength(0);
  const next = await route("debt/a/resolve", { verdict: "justified", reason: "was ill" });
  expect(next.status).toBe(200);
  expect(disk().debts.find((d) => d.id === "a")!.status).toBe("justified");
  writeFileSync(permitsPath(statePath()), "{not json");
  expect(() => readPermits(statePath())).toThrow();
  rmSync(permitsPath(statePath()), { force: true });
});

test("L3: acquiring a permit lock another process holds gives up after its bound", async () => {
  mkdirSync(stateDir(), { recursive: true });
  const fd = openSync(permitLock(), constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
    const started = Date.now();
    const error = await acquirePermitLock(statePath(), 100).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(2_000);
  } finally {
    closeSync(fd);
  }
  expect(takeable(permitLock())).toBe(true);
});

test("O-M1: a failed draining-marker write after the rename keeps DONE: the forward, its release and the photo notice", async () => {
  putStore([heldEntry(B, "k3", "held in B")]);
  openPermit(permit(600, { kind: "lookup", shas: [sha("teeth-1")] }));
  verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
  setRunTestHooks({
    markerWrite: () => {
      throw new Error("ENOSPC: injected marker write");
    },
  });
  const decision = await gateRequest(request(A, user(text("here"), photo("teeth-1"))));
  setRunTestHooks({});
  expect(decision.action).toBe("forward");
  if (decision.action !== "forward") return;
  expect(decision.gateUnavailable).toBeUndefined();
  // The photo is credited on disk and its Bubble notice is queued.
  expect(disk().images).toHaveLength(1);
  expect(store().wakes.some((w) => w.notice)).toBe(true);
  await flushWakes();
  expect(wakesFor(B)).toHaveLength(1);
});

// ---- M1 round 2 findings, fixed as M2's first commits (Bubble's ruling, T1994) ----

describe("M1 r2 carried into M2", () => {
  const bedtimeId = (id: string, when: string) => `hygiene-notice-${Date.parse(when)}-${createHash("sha256").update(`bedtime/${id}`).digest("hex").slice(0, 12)}`;
  const deadFence = (ref: Fence["ref"]): Fence => ({ boot: "00000000-0000-0000-0000-000000000000", pid: 12345, start: "1", run: 1, ref });

  test("B-H1: an owner that commits and dies after settle read the state is left for the next pass, then sent once", async () => {
    const when = new Date(clock - 60_000).toISOString();
    const state = disk();
    state.bedtime = {
      requests: [
        { id: "r0", reason: "an older one", at: when, by: "cairn", status: "pending" },
        { id: "r2", reason: "finishing a call", at: when, by: "cairn", status: "pending" },
      ],
    };
    put(state);
    // B: a live peer that appended its wake and has not saved its marker yet.
    const b = Bun.spawn(["sleep", "60"]);
    const bFence: Fence = { boot: self.boot, pid: b.pid, start: processStart(b.pid)!, run: 1, ref: { kind: "bedtime", id: "r2" } };
    putStore([], [
      // An older dead owner's wake, so settle has something to decide and reads the state.
      { id: bedtimeId("r0", when), thread: BUBBLE, at: when, text: "bedtime r0", fence: deadFence({ kind: "bedtime", id: "r0" }) },
      { id: bedtimeId("r2", when), thread: BUBBLE, at: when, text: "bedtime r2", fence: bFence },
    ]);
    // A: settles, paused under the store lock right after it read the state (no r2 marker in it).
    const a = peer("settle", { PEER_PAUSE: "read" });
    await a.ready();
    // B saves its marker (that save takes no store lock) and dies before its DONE settle.
    const now = disk();
    now.bedtime!.requests[1]!.notificationQueuedAt = new Date(clock).toISOString();
    put(now);
    b.kill("SIGKILL");
    await b.exited;
    a.resume();
    expect(await a.child.exited).toBe(0);
    // B's marker is on disk: its wake must survive A's pass, and the next flush sends it once.
    expect(store().wakes.some((w) => w.text === "bedtime r2")).toBe(true);
    await flushQueue(statePath(), send, () => clock);
    await flushQueue(statePath(), send, () => clock);
    expect(wakes.filter((w) => w.text === "bedtime r2")).toHaveLength(1);
    expect(wakes.filter((w) => w.text === "bedtime r0")).toHaveLength(0);
  }, 30_000);

  test("B-H2: a note's cover never swallows a later hold of the same key held at the exact same time", async () => {
    // "go" is held at T, then A's photo opens the gate and A's note covers that hold.
    expect((await gateRequest(request(A, user(text("go"))))).action).toBe("respond");
    const first = store().held[0] as unknown as { key: string; at: string };
    clock = at("05:40");
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    expect(JSON.stringify(await gateRequest(request(A, user(text("go")), assistant("locked"), user(photo("teeth-1")))))).toContain("hygiene-gate-note");
    expect(store().held).toHaveLength(0);
    // The wall clock repeats T, and a rebuilt history holds "go" again with the same key.
    holdMessage(statePath(), { thread: A, key: first.key, at: first.at, text: "go again", attachments: 0 });
    expect(store().held.map((h) => h.text)).toEqual(["go again"]);
    // A flush keeps it, and the next release wakes A for it.
    await flushWakes();
    expect(store().held.map((h) => h.text)).toEqual(["go again"]);
    clock = at("05:41");
    verdict = { kind: "none", confidence: 0.9, reason: "no person" };
    await gateRequest(request(C, user(text("hello from C"))));
    await flushWakes();
    expect(wakesFor(A)).toHaveLength(1);
    expect(wakesFor(A)[0]!.text).toContain("go again");
  });

  test("B-M1: a throw after the state rename keeps DONE: the forward, its release and the photo notice", async () => {
    putStore([heldEntry(B, "k3", "held in B")]);
    openPermit(permit(600, { kind: "lookup", shas: [sha("teeth-1")] }));
    verdict = { kind: "teeth", confidence: 0.95, reason: "brushing" };
    let thrown = false;
    setRunTestHooks({
      afterRename: () => {
        if (thrown) return;
        thrown = true;
        throw new Error("EIO: injected stat after the rename");
      },
    });
    const decision = await gateRequest(request(A, user(text("here"), photo("teeth-1"))));
    setRunTestHooks({});
    expect(thrown).toBe(true);
    expect(decision.action).toBe("forward");
    if (decision.action !== "forward") return;
    expect(decision.gateUnavailable).toBeUndefined();
    expect(disk().images).toHaveLength(1);
    expect(store().wakes.some((w) => w.notice)).toBe(true);
    await flushWakes();
    expect(wakesFor(B)).toHaveLength(1);
  });
});
