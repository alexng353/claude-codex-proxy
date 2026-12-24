/**
 * dhg3 M2: the permit authority (design-r5 §3.2 Q1-Q10, §4.2, §4.3, §4.6).
 * Rows: P-1, P-9, P-10, P-12, P-13, P-15, P-21, P-22, K-6, W2, and the member check (§4.2,
 * §16): M3's journal replaced M2's temporary rule (every member `no_row`).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime, type GateState } from "../src/hygiene";
import { loadState, permitClose, permitProbe, permitRequest, resetGateCache, setGateDeps, testOnlyRunInternals } from "../src/hygiene-gate";
import { endEpoch, ensureMarker, MARKER_CAP_MS, markerLive, PERMIT_MS, permitsPath, remainingMs, type Permit, type PermitFile } from "../src/hygiene-permits";
import { monoMs, processStart, self } from "../src/hygiene-run";
import { setRunTestHooks } from "../src/hygiene-run";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const iso = (ms: number) => new Date(ms).toISOString();
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const OTHER_BOOT = "00000000-0000-0000-0000-000000000000";

let directory = "";
let run = 0;
let clock = at("04:30");
const saved: Record<string, string | undefined> = {};

const statePath = () => process.env.HYGIENE_GATE_STATE!;
const disk = (): GateState & Record<string, any> => JSON.parse(readFileSync(statePath(), "utf8"));
const put = (state: unknown) => {
  writeFileSync(statePath(), JSON.stringify(state));
  resetGateCache();
};
const permitFile = (): PermitFile => JSON.parse(readFileSync(permitsPath(statePath()), "utf8"));
const writeFile = (file: Partial<PermitFile>) => writeFileSync(permitsPath(statePath()), JSON.stringify({ v: 2, permits: [], hold: null, copies: [], ...file }));
const baseState = () => ({
  version: 1,
  startsAt: iso(at("05:00")),
  images: [] as unknown[],
  filled: {},
  bypass: { count: 0, until: null, history: [] },
  debts: [] as unknown[],
  notes: [],
  extraGatedTriggers: [],
});
/** A marker to check commit order. Moving startsAt to midnight arms overdue photos (W1). */
const markerDebt = (id = "p") => ({ id, at: iso(clock - 60_000), skipped: [], items: [], status: "justified", ruledAt: iso(clock - 60_000) });
const release = (over: Partial<Parameters<typeof permitRequest>[0]> = {}) => permitRequest({ kind: "release", thread: "t1", members: [], shas: [], ...over });
const lookup = (shas: string[]) => permitRequest({ kind: "lookup", members: [], shas });

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "hygiene-permit-"));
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
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter", dhash: async () => null, captureTime: async () => null });
  put(baseState());
});
afterEach(() => {
  setGymFetcher();
  setGateDeps({});
  resetGateCache();
});

// ---- P-1 and the checks by kind ----

describe("P-1: what a release permit checks", () => {
  test("clear, no member: granted, recorded with its boot, clock and owner", async () => {
    const answer = await release({ shas: [SHA_A] });
    expect(answer).toMatchObject({ ok: true, withheld: {}, gate: { armed: false, clearUntilMs: at("05:00"), authorityNowMs: clock } });
    if (!answer.ok) return;
    const [entry] = permitFile().permits;
    expect(entry).toMatchObject({ id: answer.permit, kind: "release", thread: "t1", shas: [SHA_A], members: [], boot: self.boot, by: { pid: process.pid } });
    expect(Math.abs(entry!.grantedAtMono - monoMs())).toBeLessThan(1_000);
  });

  test("armed: refused `armed`, nothing recorded", async () => {
    clock = at("05:30");
    expect(await release()).toMatchObject({ ok: false, reason: "armed", gate: { armed: true, clearUntilMs: null } });
    expect(existsSync(permitsPath(statePath())) ? permitFile().permits : []).toHaveLength(0);
  });

  describe("members (§4.2, §16): each needs a non-void `forward` journal row", () => {
    const DAY_MS = 86_400_000;
    const row = (over: Record<string, unknown> = {}) => ({ thread: "t1", dispatch: "d1", generation: 1, machine: "forge", kind: "human", action: "forward", parts: [], firstAt: iso(clock - 60_000), ...over });
    const withRows = (commands: Record<string, unknown>) => put({ ...baseState(), commands });

    test("a forward row: granted, the member recorded", async () => {
      withRows({ "t1/d1/1": row() });
      const answer = await release({ members: [{ evalId: "t1/d1/1" }] });
      expect(answer.ok).toBe(true);
      expect(permitFile().permits[0]!.members).toEqual(["t1/d1/1"]);
    });

    test("no row, a `respond` row, a `void` row, a row past 7 days: `no_row`, nothing recorded", async () => {
      withRows({
        "t1/d1/2": row({ action: "respond", answer: "held" }),
        "t1/d1/3": row({ void: true }),
        "t1/d1/4": row({ firstAt: iso(clock - 7 * DAY_MS - 1) }),
      });
      for (const evalId of ["t1/d1/1", "t1/d1/2", "t1/d1/3", "t1/d1/4"]) expect(await release({ members: [{ evalId }] })).toMatchObject({ ok: false, reason: "no_row" });
      expect(existsSync(permitsPath(statePath())) ? permitFile().permits : []).toHaveLength(0);
    });

    test("an `outageForward` member is `no_row` even with a row; one bad member refuses the whole prompt", async () => {
      withRows({ "t1/d1/1": row(), "t1/d2/1": row({ dispatch: "d2" }) });
      expect(await release({ members: [{ evalId: "t1/d1/1", outageForward: true }] })).toMatchObject({ ok: false, reason: "no_row" });
      expect(await release({ members: [{ evalId: "t1/d1/1" }, { evalId: "t1/d9/1" }] })).toMatchObject({ ok: false, reason: "no_row" });
      expect((await release({ members: [{ evalId: "t1/d1/1" }, { evalId: "t1/d2/1" }] })).ok).toBe(true);
    });

    test("the member check comes before `armed`: an armed gate with a missing row answers `no_row`", async () => {
      clock = at("05:30");
      expect(await release({ members: [{ evalId: "t1/d1/1" }] })).toMatchObject({ ok: false, reason: "no_row" });
    });
  });

  test("a boundary inside G: refused `boundary`, retry 1 s after it; G away: granted", async () => {
    clock = at("05:00") - 10_000;
    expect(await release()).toMatchObject({ ok: false, reason: "boundary", retryAtMs: at("05:00") + 1_000 });
    clock = at("05:00") - PERMIT_MS - 1;
    expect((await release()).ok).toBe(true);
  });

  test("an unparsable boundary value: refused `boundary`, retry at now + G", async () => {
    put({ ...baseState(), bypass: { count: 0, until: "not a date", history: [] } });
    expect(await release()).toMatchObject({ ok: false, reason: "boundary", retryAtMs: clock + PERMIT_MS });
  });

  test("lookup: no armed, boundary or row check; the withheld lookup is answered", async () => {
    clock = at("05:30");
    const state = baseState();
    state.images.push({ sha256: SHA_A, kind: "teeth", verdict: "credited", at: iso(clock - 60_000), slot: `${DAY}/morning-teeth` });
    put(state);
    const answer = await lookup([SHA_A, SHA_B]);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(Object.keys(answer.withheld)).toEqual([SHA_A]);
    expect(permitFile().permits[0]).toMatchObject({ kind: "lookup", shas: [SHA_A, SHA_B] });
  });

  test("commit and abort close a permit; an unknown id is not ok", async () => {
    const a = await release();
    const b = await lookup([SHA_A]);
    if (!a.ok || !b.ok) throw new Error("not granted");
    expect(await permitClose(a.permit!)).toEqual({ ok: true });
    expect(await permitClose(b.permit!)).toEqual({ ok: true });
    expect(await permitClose("nope")).toEqual({ ok: false });
    // Closed permits are pruned on that write.
    expect(permitFile().permits).toHaveLength(0);
  });

  test("probe: armed and the boundary, busy, and it records nothing", async () => {
    expect(await permitProbe()).toEqual({ busy: false, gate: { armed: false, clearUntilMs: at("05:00"), authorityNowMs: clock } });
    expect(existsSync(permitsPath(statePath()))).toBe(false);
  });
});

// ---- P-10 ----

test("P-10: the kill switch grants with no entry while armed; once removed the next request is `armed`", async () => {
  clock = at("05:30");
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
  expect(await release()).toMatchObject({ ok: true, permit: null, withheld: {}, gate: { disabled: true } });
  expect(existsSync(permitsPath(statePath()))).toBe(false);
  rmSync(process.env.HYGIENE_GATE_DISABLED_FILE!);
  expect(await release()).toMatchObject({ ok: false, reason: "armed" });
});

// ---- P-12 ----

test("P-12: the route reads the state uncached: an arming rename with the cached mtime is still seen", async () => {
  // Both renames get the same whole-second mtime, as two renames within one tick would.
  const tick = Math.floor(Date.now() / 1000) - 10;
  utimesSync(statePath(), tick, tick);
  expect(loadState().debts).toHaveLength(0); // the cache now holds the clear state
  // Another copy renames an arming state; its mtime equals the one this copy cached.
  writeFileSync(statePath(), JSON.stringify({ ...baseState(), startsAt: iso(at("00:00")), debts: [markerDebt()] }));
  utimesSync(statePath(), tick, tick);
  expect(loadState().debts).toHaveLength(0); // the cached view misses it
  expect(await release()).toMatchObject({ ok: false, reason: "armed" });
});

// ---- P-9 ----

test("P-9: a slow photo check holds the state lock (a peer copy) and serialized(); a permit answers within 100 ms", async () => {
  // The state lock taken from another open file, as a peer copy's run holds it.
  const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  const fd = openSync(`${statePath()}.lock`, constants.O_RDWR | constants.O_CREAT, 0o600);
  expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
  // A decision of this copy queues behind it.
  const queued = testOnlyRunInternals.serialized(async () => {});
  try {
    await Bun.sleep(30);
    const started = performance.now();
    const answer = await Promise.race([release(), Bun.sleep(1_000).then(() => "stuck" as const)]);
    expect(answer).not.toBe("stuck");
    expect(performance.now() - started).toBeLessThan(100);
  } finally {
    closeSync(fd);
  }
  await queued;
});

// ---- P-13 and W2: the hold marker, and a boundary moved inside a window ----

describe("P-13 and W2", () => {
  test("P-13: a save waiting on P1 sets the marker; a second request is `busy`; the marker clears at queue end", async () => {
    const p1 = await release();
    if (!p1.ok) throw new Error("not granted");
    const save = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt()] } as GateState));
    await Bun.sleep(150);
    expect(disk().debts).toHaveLength(0); // staged, waiting on P1
    expect(permitFile().hold?.pid).toBe(process.pid);
    expect(await release()).toEqual({ ok: false, reason: "busy", retryAtMs: clock + 1_000 });
    expect(await lookup([SHA_A])).toEqual({ ok: false, reason: "busy", retryAtMs: clock + 1_000 });
    // Commit still works while busy, and shortens the hold.
    expect(await permitClose(p1.permit!)).toEqual({ ok: true });
    await save;
    expect(disk().debts).toHaveLength(1);
    await Bun.sleep(50);
    expect(permitFile().hold).toBeNull();
    expect(await release()).toMatchObject({ ok: false, reason: "armed" });
  });

  test("W2: a save that moves a boundary inside an open release permit's window waits for it", async () => {
    const p1 = await release();
    if (!p1.ok) throw new Error("not granted");
    const move = (toMs: number) => ({ slot: `${DAY}/morning-teeth`, from: iso(at("05:00")), to: iso(toMs), by: "bubble", at: iso(clock) });
    const save = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), moves: [move(clock + 5_000)] } as GateState));
    await Bun.sleep(150);
    expect(disk().moves).toBeUndefined(); // staged
    await permitClose(p1.permit!);
    await save;
    expect(disk().moves).toHaveLength(1);
  });

  test("W2 control: a boundary moved to well after the window does not wait", async () => {
    const p1 = await release();
    if (!p1.ok) throw new Error("not granted");
    const move = { slot: `${DAY}/morning-teeth`, from: iso(at("05:00")), to: iso(at("09:00")), by: "bubble", at: iso(clock) };
    const started = Date.now();
    await testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), moves: [move] } as GateState));
    expect(Date.now() - started).toBeLessThan(500);
    expect(disk().moves).toHaveLength(1);
  });
});

// ---- P-15, P-21, P-22: dead and earlier-boot entries ----

async function deadProcess(): Promise<{ pid: number; start: string }> {
  const child = Bun.spawn(["sleep", "60"]);
  const start = processStart(child.pid)!;
  child.kill("SIGKILL");
  await child.exited;
  return { pid: child.pid, start };
}
const marker = (id: { boot: string; pid: number; start: string }) => ({ ...id, id: "m", sinceMono: monoMs(), heartbeatMono: monoMs(), phase: "holding" as const, holderIdle: false });

describe("P-15, P-21, P-22", () => {
  test("P-15: a SIGKILLed holder's marker (fresh heartbeat) is removed at the next request, which is granted", async () => {
    writeFile({ hold: marker({ boot: self.boot, ...(await deadProcess()) }) });
    expect((await release()).ok).toBe(true);
    expect(permitFile().hold).toBeNull();
  });

  test("P-15: a live pid with another start time is not the holder: removed", async () => {
    const live = Bun.spawn(["sleep", "60"]);
    try {
      writeFile({ hold: marker({ boot: self.boot, pid: live.pid, start: "1" }) });
      expect((await release()).ok).toBe(true);
      expect(permitFile().hold).toBeNull();
    } finally {
      live.kill("SIGKILL");
    }
  });

  test("P-15 control: a live holder's marker stays, and the request is `busy`", async () => {
    writeFile({ hold: marker(self) });
    expect(await release()).toMatchObject({ ok: false, reason: "busy" });
    expect(permitFile().hold?.pid).toBe(process.pid);
  });

  test("P-21: an earlier boot's permit whose stored grant reads as just now never holds a save once uptime is past G, and is pruned", async () => {
    // Granted at the same uptime as now, in an earlier boot: on this boot's clock it would read open for G.
    const old: Permit = { id: "old", kind: "release", shas: [], boot: OTHER_BOOT, grantedAtMono: monoMs(), grantedAtWall: 0, by: { boot: OTHER_BOOT, pid: 1, start: "1" } };
    writeFile({ permits: [old] });
    expect(monoMs()).toBeGreaterThan(PERMIT_MS);
    const started = Date.now();
    const save = testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt()] } as GateState));
    expect(await Promise.race([save.then(() => "saved"), Bun.sleep(2_000).then(() => "held")])).toBe("saved");
    expect(Date.now() - started).toBeLessThan(500);
    expect(disk().debts).toHaveLength(1);
    await release(); // any permit-file write prunes
    expect(permitFile().permits.some((p) => p.id === "old")).toBe(false);
  });

  test("P-21 control: an earlier-boot permit read at uptime 5 s is open until uptime G", () => {
    const old: Permit = { id: "old", kind: "release", shas: [], boot: OTHER_BOOT, grantedAtMono: 10 * 86_400_000, grantedAtWall: 0, by: { boot: OTHER_BOOT, pid: 1, start: "1" } };
    expect(remainingMs(old, 5_000)).toBe(PERMIT_MS - 5_000);
    expect(remainingMs(old, PERMIT_MS)).toBe(0);
  });

  test("P-22: an earlier boot's marker and copy whose pid and start match a live process now are dead: removed, granted", async () => {
    writeFile({ hold: marker({ ...self, boot: OTHER_BOOT }), copies: [{ ...self, boot: OTHER_BOOT, sinceMono: monoMs(), heartbeatMono: monoMs() }] });
    expect((await release()).ok).toBe(true);
    expect(permitFile().hold).toBeNull();
    expect(permitFile().copies).toHaveLength(0);
  });
});

// ---- K-6 ----

// ---- r3 Dirac L2 and L8: no spurious epoch; the cap cannot reset ----

describe("r3 Dirac L2, L8", () => {
  test("L2: a save staged only because the permit lock was busy commits with no marker (no epoch)", async () => {
    const libc = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    let fd = -1;
    setRunTestHooks({
      beforeSave: () => {
        if (fd >= 0) return;
        fd = openSync(join(process.env.PROXY_STATE_DIR!, "hygiene-permits.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
        expect(libc.symbols.flock(fd, 2 | 4)).toBe(0);
        setTimeout(() => closeSync(fd), 50);
      },
    });
    try {
      await testOnlyRunInternals.serialized(async () => testOnlyRunInternals.saveState({ ...(loadState() as GateState), startsAt: iso(at("00:00")), debts: [markerDebt()] } as GateState));
    } finally {
      setRunTestHooks({});
    }
    expect(fd).toBeGreaterThanOrEqual(0); // it did stage
    expect(disk().debts).toHaveLength(1);
    expect(existsSync(permitsPath(statePath())) ? permitFile().hold : null).toBeNull();
  });

  test("L8: a marker set again after the route removed it keeps its epoch's start, so the 600 s cap still ends it", () => {
    endEpoch();
    const file: PermitFile = { v: 2, permits: [], hold: null, copies: [] };
    const start = monoMs();
    ensureMarker(file, start);
    expect(file.hold!.sinceMono).toBe(start);
    // Ten minutes on, the route found it past the cap and removed it; the waiting commit sets it again.
    const later = start + MARKER_CAP_MS + 1_000;
    file.hold = null;
    ensureMarker(file, later);
    expect(file.hold!.sinceMono).toBe(start);
    expect(markerLive(file.hold, later)).toBe(false);
    // A new epoch (the holder's queue emptied) starts its own cap.
    endEpoch();
    file.hold = null;
    ensureMarker(file, later);
    expect(file.hold!.sinceMono).toBe(later);
    endEpoch();
  });
});

describe("K-6: a due gym read at a release permit", () => {
  const gym = (start: number, syncedAt: number) => ({
    plans: [{ id: `${DAY}-1`, start: iso(start), graceMin: 30, status: "planned", createdAt: iso(start - 86_400_000), log: [] }],
    sessions: [],
    checkins: [],
    syncedAt: iso(syncedAt),
  });

  test("answers `refresh` at once and starts the read in the background, never awaiting it", async () => {
    let reads = 0;
    setGymFetcher(() => {
      reads++;
      return new Promise(() => {}); // a read that never ends
    });
    put({ ...baseState(), gym: gym(at("03:00"), at("02:00")) });
    const started = performance.now();
    expect(await release()).toMatchObject({ ok: false, reason: "refresh", retryAtMs: clock + 5_000 });
    expect(performance.now() - started).toBeLessThan(200);
    expect(reads).toBe(1);
    // While it runs: `refresh` until 5 s after it started; no second read.
    clock += 2_000;
    expect(await release()).toMatchObject({ ok: false, reason: "refresh", retryAtMs: clock - 2_000 + 5_000 });
    expect(reads).toBe(1);
    // Past 5 s the permit decides on what the gate has (the L5 bound).
    clock += 4_000;
    const after = await release();
    expect(after.ok ? "granted" : after.reason).not.toBe("refresh");
  });

  test("control: no read due (the plan is later today): granted at once, no read", async () => {
    let reads = 0;
    setGymFetcher(async () => (reads++, { checkins: [], workouts: [] }));
    put({ ...baseState(), gym: gym(at("12:00"), at("02:00")) });
    expect((await release()).ok).toBe(true);
    expect(reads).toBe(0);
  });

  test("a lookup permit never waits on a gym read", async () => {
    put({ ...baseState(), gym: gym(at("03:00"), at("02:00")) });
    expect((await lookup([SHA_A])).ok).toBe(true);
  });
});
