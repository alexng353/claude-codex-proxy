import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gymOutstanding, type GymState, type UpliftingFeed } from "../src/gym";
import { setGymFetcher, syncGym } from "../src/gym-sync";
import { zonedTime } from "../src/hygiene";
import { gateRequest, gateStatus, gymHost, loadState, resetGateCache, setGateDeps, startGymPolling } from "../src/hygiene-gate";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

// Forge stall #4 (Dec 7): hygiene-gate.json (~1 MB) was rewritten whole for saves that
// changed nothing on disk. These tests pin which saves reach the disk.

const at = (day: string, time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m);
};
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = "2026-11-05";

let directory = "";
let run = 0;
let clock = at(DAY, "12:00");
const saved: Record<string, string | undefined> = {};
const file = () => process.env.HYGIENE_GATE_STATE!;
const identity = () => {
  const s = statSync(file());
  return `${s.ino}:${s.mtimeMs}:${s.size}`;
};
const disk = () => JSON.parse(readFileSync(file(), "utf8"));
/** Claims a change without making one: the save that follows has nothing new to write. */
const noOpSave = () => gymHost.apply(() => true);
/** A message Alex typed in a chat (a human turn the gate decides on). */
const humanTurn = (text: string, thread = "01a10494-b499-7af3-986b-3c30d8c94b91"): ResponsesRequest =>
  ({
    model: "opus",
    prompt_cache_key: thread,
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) },
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] } as ResponseInputItem],
  }) as ResponsesRequest;
const heldMessages = (): unknown[] => {
  const path = join(dirname(file()), "hygiene-held.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).held ?? [] : [];
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "gate-small-writes-"));
  for (const key of ["PROXY_STATE_DIR", "HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE"]) saved[key] = process.env[key];
  delete process.env.HYGIENE_GATE_REMOTE;
});

afterAll(async () => {
  setGateDeps({});
  setGymFetcher();
  resetGateCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  run++;
  const dir = join(directory, `state-${run}`);
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, `disabled-${run}`);
  resetGateCache();
  clock = at(DAY, "12:00");
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter" });
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  await mkdir(dir, { recursive: true });
  await writeFile(
    file(),
    JSON.stringify({
      version: 1,
      startsAt: iso(at("2027-01-01", "05:00")),
      images: [],
      filled: {},
      bypass: { count: 0, until: null, history: [] },
      debts: [],
      notes: [],
      extraGatedTriggers: [],
    }),
  );
});

describe("saveState writes only what changed", () => {
  test("a save with nothing new leaves the file alone; a real change still writes", async () => {
    await noOpSave(); // the first save normalises the hand-written fixture
    const first = identity();
    await Bun.sleep(5);
    await noOpSave();
    await noOpSave();
    expect(identity()).toBe(first);

    await gymHost.apply((gym) => {
      gym.settings = { earlyMin: 7 };
      return true;
    });
    expect(identity()).not.toBe(first);
    expect(disk().gym.settings.earlyMin).toBe(7);
  });

  test("a file deleted behind the cache is written again", async () => {
    await noOpSave();
    unlinkSync(file());
    await noOpSave();
    expect(disk().version).toBe(1);
  });

  test("another writer replacing the file with the same bytes forces the next write", async () => {
    await noOpSave();
    const bytes = readFileSync(file());
    // A handoff peer's temp+rename: same text, new inode.
    writeFileSync(`${file()}.peer`, bytes);
    renameSync(`${file()}.peer`, file());
    const peer = identity();
    await noOpSave();
    expect(identity()).not.toBe(peer);
  });

  test("another writer changing the file is never overwritten with a stale skip", async () => {
    await noOpSave();
    const changed = { ...disk(), extraGatedTriggers: ["peer"] };
    await Bun.sleep(5);
    writeFileSync(file(), JSON.stringify(changed));
    await noOpSave();
    expect(disk().extraGatedTriggers).toEqual(["peer"]);
  });

  test("a failed write is retried in full, not skipped as already saved", async () => {
    await noOpSave();
    const dir = process.env.PROXY_STATE_DIR!;
    const edit = (gym: GymState) => {
      gym.settings = { earlyMin: 9 };
      return true;
    };
    chmodSync(dir, 0o500);
    try {
      await expect(gymHost.apply(edit)).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(disk().gym?.settings?.earlyMin).not.toBe(9);
    await gymHost.apply(edit);
    expect(disk().gym.settings.earlyMin).toBe(9);
    expect(loadState().gym?.settings?.earlyMin).toBe(9);
  });
});

describe("gym reads that only move their timestamps", () => {
  const MIN = 60_000;
  let feed: UpliftingFeed | Error;
  const t0 = at(DAY, "12:00");
  const poll = async (minutes: number) => {
    clock = t0 + minutes * MIN;
    await syncGym(gymHost);
  };
  const missedPlan = { id: `${DAY}-1`, start: iso(at(DAY, "10:00")), graceMin: 30, status: "planned", createdAt: iso(at(DAY, "08:00")), log: [] };
  // Tomorrow's plan: nothing past its deadline, so the gym is quiet and reads may be held.
  const quietPlan = { ...missedPlan, id: "2026-11-06-1", start: iso(at("2026-11-06", "18:00")) };

  beforeEach(async () => {
    feed = { checkins: [], workouts: [] };
    setGymFetcher(async () => {
      if (feed instanceof Error) throw feed;
      return feed;
    });
    await writeFile(file(), JSON.stringify({ ...disk(), gym: { plans: [quietPlan], sessions: [], checkins: [] } }));
    resetGateCache();
    await poll(0); // the first read is written: there was no syncedAt
  });

  test("a read that changes only readAt/syncedAt is held in memory for up to 5 min, then written", async () => {
    expect(disk().gym.syncedAt).toBe(iso(t0));
    const written = identity();
    await poll(2);
    await poll(4.9);
    expect(identity()).toBe(written);
    expect(disk().gym.syncedAt).toBe(iso(t0));
    // This process decides on the newest read.
    expect(loadState().gym!.syncedAt).toBe(iso(t0 + 4.9 * MIN));
    expect(loadState().gym!.readAt).toBe(iso(t0 + 4.9 * MIN));
    await poll(6);
    expect(disk().gym.syncedAt).toBe(iso(t0 + 6 * MIN));
    expect(disk().gym.readAt).toBe(iso(t0 + 6 * MIN));
  });

  test("a read error, its clearing and a new check-in are written at once", async () => {
    feed = new Error("Uplifting is down");
    await poll(1);
    expect(disk().gym.syncError).toBe("Uplifting is down");
    expect(disk().gym.readAt).toBe(iso(t0 + MIN));
    feed = { checkins: [], workouts: [] };
    await poll(2);
    expect(disk().gym.syncError).toBeUndefined();
    expect(disk().gym.syncedAt).toBe(iso(t0 + 2 * MIN));
    feed = {
      checkins: [{ client_workout_id: "w1", kind: "start", at: iso(t0 + 2.5 * MIN) }],
      workouts: [],
    } as unknown as UpliftingFeed;
    await poll(3);
    expect(disk().gym.checkins.map((c: { clientId: string }) => c.clientId)).toEqual(["w1"]);
    expect(disk().gym.syncedAt).toBe(iso(t0 + 3 * MIN));
  });

  test("a read that is the evidence of a miss (syncedAt passes the deadline) is written at once", async () => {
    // Deadline 12:02 (start 11:32 + 30 min grace); the file's last read is 12:00.
    const late = { ...missedPlan, id: `${DAY}-2`, start: iso(at(DAY, "11:32")) };
    await writeFile(file(), JSON.stringify({ ...disk(), gym: { ...disk().gym, plans: [late] } }));
    resetGateCache();
    expect(gymOutstanding(loadState().gym!, t0 + 2.5 * MIN).length).toBe(0); // upcoming: no read after the deadline yet
    await poll(2.5);
    expect(disk().gym.syncedAt).toBe(iso(t0 + 2.5 * MIN));
    resetGateCache(); // what a peer or a restart sees
    expect(gymOutstanding(loadState().gym!, t0 + 2.5 * MIN).length).toBe(1);
  });

  test("reads are written while a plan is past its deadline, even before it locks", async () => {
    // Deadline 12:00 (11:30 + 30 min); a Start at the gym at 11:40 keeps it in progress, not locking.
    const open = { ...missedPlan, id: `${DAY}-3`, start: iso(at(DAY, "11:30")) };
    await writeFile(file(), JSON.stringify({ ...disk(), gym: { plans: [open], sessions: [], checkins: [] } }));
    resetGateCache();
    feed = {
      checkins: [{ client_workout_id: "s1", kind: "start", at: iso(at(DAY, "11:40")), latitude: 49.26346, longitude: -123.12054, accuracy_m: 10 }],
      workouts: [],
    } as unknown as UpliftingFeed;
    await poll(0.5);
    expect(gymOutstanding(loadState().gym!, clock).length).toBe(0);
    await poll(2);
    expect(disk().gym.syncedAt).toBe(iso(t0 + 2 * MIN));
  });

  test("reads during a gym lock are never held: after a crash the file still locks (review r1 H1)", async () => {
    // 12:00: the 10:00 plan (deadline 10:30) is missed and this read locks the gate.
    await writeFile(file(), JSON.stringify({ ...disk(), gym: { plans: [missedPlan], sessions: [], checkins: [] } }));
    resetGateCache();
    await poll(0);
    expect(gateStatus().state).toBe("armed");
    await poll(2);
    await poll(4);
    // Crash: memory is gone. The restarted proxy has only the file, and its first read hangs.
    resetGateCache();
    setGymFetcher(() => new Promise(() => {}));
    setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter", gymRefreshMs: 200 });
    clock = t0 + 10.5 * MIN;
    expect(gateStatus().state).toBe("armed");
    expect((await gateRequest(humanTurn("hi"))).action).toBe("respond");
    expect(disk().gym.syncedAt).toBe(iso(t0 + 4 * MIN));
  });

  test("stopping the poller (graceful shutdown) writes the timestamps held in memory", async () => {
    clock = t0 + 2 * MIN;
    const stop = startGymPolling(3_600_000); // polls once now
    await syncGym(gymHost); // the poll already in flight
    expect(disk().gym.syncedAt).toBe(iso(t0));
    await stop();
    expect(disk().gym.syncedAt).toBe(iso(t0 + 2 * MIN));
    expect(disk().gym.readAt).toBe(iso(t0 + 2 * MIN));
  });
});

describe("a held gym read still releases what the clock opened (review r1 M1)", () => {
  test("a chat held behind an overdue photo is released by an unchanged gym read after midnight", async () => {
    const [d1, d2, d3] = ["2026-11-04", "2026-11-05", "2026-11-06"];
    let wakes = 0;
    setGateDeps({
      now: () => clock,
      wake: async () => {
        wakes++;
        return "sent";
      },
      bypassWords: () => "maple river otter",
    });
    // Photo checks from Nov 4. Everything is in except Nov 4's night teeth, overdue through Nov 5.
    const filled = Object.fromEntries([`${d1}/shower`, `${d2}/morning-teeth`, `${d2}/night-teeth`, `${d2}/shower`].map((s) => [s, iso(at(d1, "20:00"))]));
    await writeFile(file(), JSON.stringify({ ...disk(), startsAt: iso(at(d1, "00:00")), filled }));
    resetGateCache();
    clock = at(d2, "23:50");
    expect(gateStatus().state).toBe("armed");
    expect((await gateRequest(humanTurn("hello"))).action).toBe("respond");
    expect(heldMessages().length).toBe(1);
    clock = at(d2, "23:58");
    await syncGym(gymHost); // the first read is written

    // 00:00:30: Nov 4's overdue night teeth is no longer due; nothing else is until 05:00.
    clock = at(d3, "00:00") + 30_000;
    expect(gateStatus().state).not.toBe("armed");
    const written = identity();
    await syncGym(gymHost); // only the read stamps move: held, not written
    expect(identity()).toBe(written);
    expect(heldMessages().length).toBe(0);
    for (let i = 0; i < 50 && !wakes; i++) await Bun.sleep(10);
    expect(wakes).toBe(1);
  });
});
