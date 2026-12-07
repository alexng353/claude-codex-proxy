import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GymState } from "../src/gym";
import { setGymFetcher } from "../src/gym-sync";
import { zonedTime } from "../src/hygiene";
import { gymHost, loadState, resetGateCache, setGateDeps } from "../src/hygiene-gate";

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
