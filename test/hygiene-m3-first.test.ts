/**
 * dhg3 M3's first commits (Bubble ruling T2004 (a)): M2 round 2's open Highs, each red first.
 * - Hegel H1: an idle marker stays while its owner is registered and waiting (it has queued work);
 * - Hegel H2: a slow permit-file read never lets a permit outlive the window its check proved;
 * - Hegel H3: a historical unmarked (pre-M2) cover never swallows a new hold of the same name;
 * - Mencius L1: an epoch ends only once the queue is still empty under the permit lock.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { flushWakes, gateRequest, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { ensureMarker, openPermits, permitsPath, testOnlyPermitReadHook, type PermitFile } from "../src/hygiene-permits";
import { monoMs, processStart, self, testOnlyShiftMono } from "../src/hygiene-run";
import { holdMessage } from "../src/hygiene-wake";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const iso = (ms: number) => new Date(ms).toISOString();
const A = "01a10494-b499-7af3-986b-3c30d8c94b91";
const C = "01a15cc2-0000-7000-8000-00000000000c";
const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });

let directory = "";
let run = 0;
let clock = at("04:30");
let wakes: Array<{ id: string; thread: string; text: string }> = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];
const fds: number[] = [];
const saved: Record<string, string | undefined> = {};

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const stateDir = () => dirname(statePath());
const heldPath = () => join(stateDir(), "hygiene-held.json");
const store = (): { held: Array<Record<string, any>>; wakes: Array<Record<string, any>> } => JSON.parse(readFileSync(heldPath(), "utf8"));
/** The permit file as written; empty while no copy has written it yet. */
const permitFile = (): PermitFile => {
  try {
    return JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { v: 2, permits: [], hold: null, copies: [] };
    throw error;
  }
};
const writePermitFile = (file: Partial<PermitFile>) => writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [], hold: null, copies: [], ...file }));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const baseState = () => ({ version: 1, startsAt: iso(at("05:00")), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [] as unknown[], notes: [] as unknown[], extraGatedTriggers: [] });
const release = () => permitRequest({ kind: "release", thread: "t1", members: [], shas: [] });
const lookup = () => permitRequest({ kind: "lookup", members: [], shas: [] });
const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const text = (t: string) => ({ type: "input_text", text: t });
const user = (...content: unknown[]): ResponseInputItem => ({ type: "message", role: "user", content }) as ResponseInputItem;
const env = user(text("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>"));
const request = (thread: string, ...input: ResponseInputItem[]) => ({ model: "opus", prompt_cache_key: thread, client_metadata: meta, input: [env, ...input] }) as ResponsesRequest;
const emptyFile = (): PermitFile => ({ v: 2, permits: [], hold: null, copies: [] });

async function until(what: () => boolean, ms = 10_000, label = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}
/** A lock file taken from another open file, as a peer copy holds it. */
function holdLock(path: string): number {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
  fds.push(fd);
  return fd;
}
const holdPermitLock = () => holdLock(join(stateDir(), "hygiene-permits.lock"));
const holdStateLock = () => holdLock(`${statePath()}.lock`);
function free(fd: number): void {
  const i = fds.indexOf(fd);
  if (i >= 0) {
    fds.splice(i, 1);
    closeSync(fd);
  }
}
/** A live process (sleep) and its identity, for a copy another process owns. */
function liveOther() {
  const child = Bun.spawn(["sleep", "60"]);
  children.push(child);
  return { child, id: { boot: self.boot, pid: child.pid, start: processStart(child.pid)! } };
}
const ownIdleMarker = (mono: number) => ({ ...self, id: "m", sinceMono: mono, heartbeatMono: mono, phase: "draining" as const, holderIdle: true });
const isSelf = (c: { pid: number; boot: string }) => c.pid === self.pid && c.boot === self.boot;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-m3-first-"));
  for (const key of ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "HYGIENE_GATE_REMOTE"]) saved[key] = process.env[key];
  delete process.env.HYGIENE_GATE_REMOTE;
});
afterAll(() => {
  setGateDeps({});
  setGymFetcher();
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
  clock = at("04:30");
  wakes = [];
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({
    now: () => clock,
    baseUrl: "http://127.0.0.1:3456",
    bypassWords: () => "maple river otter",
    wake: async (w) => (wakes.push(w), "sent"),
    classify: async () => ({ kind: "none", confidence: 0.9, reason: "no person" }) as never,
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
  });
  put(baseState());
});
afterEach(async () => {
  testOnlyPermitReadHook(null);
  testOnlyShiftMono(null);
  for (const fd of fds.splice(0)) closeSync(fd);
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await testOnlyRunInternals.serialized(async () => {});
  await Bun.sleep(50);
  await flushWakes();
  setGateDeps({});
  resetGateCache();
});

// ---- Hegel H1 ----

describe("Hegel H1: an idle marker stays while its owner is registered (it has queued work)", () => {
  test("the file Hegel's step 4 reaches: own idle marker, only this copy registered -> busy", async () => {
    const mono = monoMs();
    writePermitFile({ hold: ownIdleMarker(mono), copies: [{ ...self, sinceMono: mono, heartbeatMono: mono }] });
    expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
    expect(permitFile().hold).not.toBeNull();
  });

  test("A idle for B; A queues again and registers (busy again); B dies; requests are busy until A's queue empties", async () => {
    const b = liveOther();
    const mono = monoMs();
    writePermitFile({ hold: ownIdleMarker(mono), copies: [{ ...b.id, sinceMono: mono, heartbeatMono: mono }] });
    // B holds the state lock (it took it when A went idle); A's new run waits and registers.
    const stateLock = holdStateLock();
    const work = testOnlyRunInternals.serialized(async () => {});
    await until(() => permitFile().copies.some(isSelf), 5_000, "A registered");
    // The registration is A's queued work: the marker is busy again in that same write.
    expect(permitFile().hold).toMatchObject({ pid: self.pid, holderIdle: false });
    // B ends without unregistering (killed): A's own registration keeps the marker.
    b.child.kill("SIGKILL");
    await b.child.exited;
    expect(await lookup()).toMatchObject({ ok: false, reason: "busy" });
    free(stateLock);
    await work;
    await until(() => permitFile().hold === null, 5_000, "A's marker cleared at its queue end");
    expect((await lookup()).ok).toBe(true);
  }, 20_000);
});

// ---- Hegel H2 ----

describe("Hegel H2: a slow permit-file read never stretches a permit past the window its check proved", () => {
  /** The read the permit route makes after taking the lock takes `ms`: both clocks move. */
  const slowRead = (ms: number) => {
    let once = true;
    testOnlyPermitReadHook(() => {
      if (!once) return;
      once = false;
      clock += ms;
      testOnlyShiftMono(ms);
    });
  };

  test("a 3 s read from 04:59:39: whatever the answer, no permit is open at 05:00", async () => {
    clock = at("04:59:39");
    slowRead(3_000);
    const answer = await release();
    testOnlyPermitReadHook(null);
    // Move both clocks to 05:00, when the gate arms.
    testOnlyShiftMono(at("05:00") - clock);
    clock = at("05:00");
    if (answer.ok) expect(openPermits(permitFile(), monoMs())).toEqual([]);
    else expect(answer.reason).toBe("boundary");
  });

  test("a read as long as a permit: the decision is stale, so nothing is granted", async () => {
    clock = at("04:00");
    slowRead(20_000);
    const answer = await lookup();
    expect(answer.ok).toBe(false);
    expect(permitFile().permits).toEqual([]);
  });

  test("control: no delay at 04:59:39 (21 s before 05:00): granted", async () => {
    clock = at("04:59:39");
    expect((await release()).ok).toBe(true);
  });
});

// ---- Hegel H3 ----

describe("Hegel H3: a historical unmarked cover never swallows a new hold of the same thread, key and time", () => {
  test("an M1 note covered k1@T and its hold is gone; a new k1 held at T is woken, not dropped", async () => {
    const when = iso(at("04:20"));
    put({ ...baseState(), notes: [{ thread: A, key: "k9", debtId: `held:${at("04:21")}`, text: "held note", covers: [`${A}/k1@${when}`] }] });
    writeFileSync(heldPath(), JSON.stringify({ held: [], wakes: [] }));
    // The repeated wall time and the rebuilt history of r2 B-H2: same thread, key and `at`.
    holdMessage(statePath(), { thread: A, key: "k1", at: when, text: "go again", attachments: 0 });
    await flushWakes();
    expect(store().held.map((h) => h.text)).toEqual(["go again"]);
    await gateRequest(request(C, user(text("hello from C"))));
    await flushWakes();
    expect(wakes.filter((w) => w.thread === A)).toHaveLength(1);
  });

  test("a hold made while the state file can't be read is never matched by an unmarked cover (a repeat, not a loss)", async () => {
    const when = iso(at("04:20"));
    writeFileSync(statePath(), "{ not json");
    writeFileSync(heldPath(), JSON.stringify({ held: [], wakes: [] }));
    holdMessage(statePath(), { thread: A, key: "k1", at: when, text: "go", attachments: 0 });
    put({ ...baseState(), notes: [{ thread: A, key: "k9", debtId: `held:${at("04:21")}`, text: "held note", covers: [`${A}/k1@${when}`] }] });
    await flushWakes();
    expect(store().held.map((h) => h.text)).toEqual(["go"]);
  });

  test("control: a fresh state (no file yet) does not mark a hold; an M1 cover written later still drops it", async () => {
    const when = iso(at("04:20"));
    rmSync(statePath());
    writeFileSync(heldPath(), JSON.stringify({ held: [], wakes: [] }));
    holdMessage(statePath(), { thread: A, key: "k1", at: when, text: "go", attachments: 0 });
    put({ ...baseState(), notes: [{ thread: A, key: "k9", debtId: `held:${at("04:21")}`, text: "held note", covers: [`${A}/k1@${when}`] }] });
    await flushWakes();
    expect(store().held).toHaveLength(0);
  });
});

// ---- Mencius L1 ----

test("Mencius L1: a run queued before the emptied queue takes the permit lock keeps this epoch's start", async () => {
  // A run waits for the state lock and registers, so this copy's heartbeat is running.
  const stateLock = holdStateLock();
  const first = testOnlyRunInternals.serialized(async () => {});
  await until(() => permitFile().copies.some(isSelf), 5_000, "registered");
  // This epoch began 100 s ago.
  const seed = emptyFile();
  ensureMarker(seed, monoMs() - 100_000);
  const since = seed.hold!.sinceMono;
  // The queue empties while another copy holds the permit lock: queueEmptied waits for it.
  const permitLock = holdPermitLock();
  free(stateLock);
  await first;
  await Bun.sleep(50);
  // A new run is queued (it waits on the state lock) before queueEmptied gets the permit lock.
  const again = holdStateLock();
  const second = testOnlyRunInternals.serialized(async () => {});
  await Bun.sleep(50);
  free(permitLock);
  await Bun.sleep(200);
  // Still the same busy epoch: a marker set now keeps its start, so the 600 s cap is not reset.
  const probe = emptyFile();
  ensureMarker(probe, monoMs());
  expect(probe.hold!.sinceMono).toBe(since);
  free(again);
  await second;
}, 20_000);
