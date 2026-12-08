import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateGym, gymDueToday, gymOutstanding, type GymState } from "../src/gym";
import { setGymFetcher } from "../src/gym-sync";
import { gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

/**
 * Dec 8 13:42 (q hygiene-gym-photo-judge, BYPASS #83): a gym lock armed at 13:41 and Alex sent a
 * gym selfie to unlock it. The gate judged it against the hygiene photo kinds and refused it as
 * "no toothbrush, wet hair, bathroom scale, or creatine visible". The fixture is the live state
 * trimmed to that day (plan, check-ins, sessions, moves, skips, filled slots), with the later
 * ruling's skip removed; the photo is synthetic bytes with no EXIF, as chat photos arrive.
 */
const FIXTURE = join(import.meta.dir, "fixtures", "gym-photo-dec8-1342.json");
const LIVE_VERDICT = {
  kind: "none",
  confidence: 0.97,
  reason: "This is a gym selfie showing a person with glasses and a gym background, with no toothbrush, wet hair, bathroom scale, or creatine visible.",
} as const;
const THREAD = "01a25731-b5c9-7403-95cf-620be5cacd18";
const SENT = Date.parse("2026-12-08T20:42:30.160Z");
/** The Uplifting Start of the workout running since 12:34 (live client id). */
const RUNNING_START = "e7730bf9-2290-416f-8c0b-b136b61c72bc";

let directory = "";
let run = 0;
let clock = SENT;
let verdicts: Array<{ kind: string; confidence: number; reason: string }> = [];
let classified = 0;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "gym-photo-judge-test-"));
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
  process.env.PROXY_STATE_DIR = join(directory, `state-${run}`);
  process.env.HYGIENE_GATE_STATE = join(directory, `state-${run}`, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, `disabled-${run}`);
  await mkdir(join(directory, `state-${run}`), { recursive: true });
  resetGateCache();
  clock = SENT;
  verdicts = [];
  classified = 0;
  setGymFetcher(async () => ({ checkins: [], workouts: [] }));
  setGateDeps({
    now: () => clock,
    wake: async () => "sent",
    bypassWords: () => "maple river otter",
    classify: async () => {
      classified++;
      return (verdicts.shift() ?? LIVE_VERDICT) as never;
    },
    // Chat photos arrive without EXIF: no camera time, no location.
    captureTime: async () => null,
    gpsFix: async () => null,
    dhash: async (bytes) => (bytes.toString("utf8") === "selfie" ? "0f".repeat(32) : "f0".repeat(32)),
    stripGps: async (decoded) => decoded,
    archiveRejected: () => "/dev/null",
    archive: () => "/dev/null",
  });
});

/** The live state at `now`, read fresh from Uplifting 30 s before; `running: false` drops the 12:34 Start. */
async function load(now: number, { running = true } = {}) {
  const state = JSON.parse(await readFile(FIXTURE, "utf8"));
  if (!running) state.gym.checkins = state.gym.checkins.filter((c: { clientId: string }) => c.clientId !== RUNNING_START);
  state.gym.syncedAt = state.gym.readAt = new Date(now - 30_000).toISOString();
  await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(state));
  resetGateCache();
  clock = now;
}

const message = (content: unknown[]): ResponsesRequest =>
  ({
    model: "opus",
    prompt_cache_key: THREAD,
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) },
    input: [{ type: "message", role: "user", content } as ResponseInputItem],
  }) as ResponsesRequest;
const photo = (name: string) => message([{ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`, detail: "auto" }]);
const say = async (request: ResponsesRequest) => {
  const d = await gateRequest(request);
  return d.action === "respond" ? d.text : "forwarded";
};
const state = async () => JSON.parse(await readFile(process.env.HYGIENE_GATE_STATE!, "utf8"));
/** Every "rejected" entry queued for Bubble's photo notice. */
const rejectedNotices = async (): Promise<string[]> => {
  try {
    const store = JSON.parse(await readFile(join(dirname(process.env.HYGIENE_GATE_STATE!), "hygiene-held.json"), "utf8"));
    return store.wakes.flatMap((w: { notice?: { rejected: string[] } }) => w.notice?.rejected ?? []);
  } catch {
    return [];
  }
};

const GYM_UNLOCK =
  "Finish a workout at the gym in Uplifting (tagged Gold's Gym West Broadway, at least 45 min and 6 sets; it counts once Uplifting syncs, and a workout started there holds the lock off for up to 4 h) to unlock, or reply BYPASS maple river otter.";

describe("a photo under a gym lock (Dec 8 13:42, BYPASS #83)", () => {
  test("T1: the Dec 8 gym selfie under the gym-only lock is judged as gym evidence, not refused as hygiene", async () => {
    await load(SENT, { running: false });
    const text = await say(photo("selfie"));
    expect(text).toContain("💪 gate armed: gym session planned Tue, Dec 8 09:00");
    // The hygiene verdict is not the answer to a gym lock.
    expect(text).not.toContain("photo not accepted");
    expect(text).not.toContain("toothbrush");
    // The gym judgment, with its reason and what unlocks.
    expect(text).toContain("💪 not counted for the gym: this photo has no camera time or location (photos sent in a chat lose them).");
    expect(text).toContain(GYM_UNLOCK);
    // A real hygiene photo could still have counted: the classifier ran once.
    expect(classified).toBe(1);
    // Bubble hears no "rejected"; the record stays for audit.
    expect(await rejectedNotices()).toEqual([]);
    const last = (await state()).images.at(-1);
    expect(last).toMatchObject({ verdict: "rejected", kind: "none", locked: true, reason: LIVE_VERDICT.reason });
  });

  test("T2: with photo requirements outstanding too, the refusal stays and the gym line is added", async () => {
    // 14:05: the weigh-in and creatine moved to 14:00 are due as well.
    await load(Date.parse("2026-12-08T22:05:00Z"), { running: false });
    const text = await say(photo("selfie"));
    expect(text).toContain("gate armed: morning weigh-in photo");
    expect(text).toContain(`❌ photo not accepted: ${LIVE_VERDICT.reason}`);
    expect(text).toContain("💪 not counted for the gym: this photo has no camera time or location");
    expect(text).toContain("Send a fresh photo and finish a workout at the gym in Uplifting");
    expect(await rejectedNotices()).toEqual([`photo (${LIVE_VERDICT.reason.slice(0, 100)})`]);
  });

  test("T3: the gym lock text promises only what can unlock it", async () => {
    await load(SENT, { running: false });
    const text = await say(message([{ type: "input_text", text: "hi" }]));
    expect(text).toBe(
      "💪 gate armed: gym session planned Tue, Dec 8 09:00 (no workout tagged at the gym starting by 09:30)\n" + GYM_UNLOCK,
    );
    expect(text).not.toContain("photo taken at the gym");
  });

  test("T4: a real shower photo under the gym-only lock still credits the shower", async () => {
    await load(SENT, { running: false });
    verdicts.push({ kind: "shower", confidence: 0.95, reason: "wet hair in a bathroom" });
    const text = await say(photo("shower"));
    expect(text).toContain("✅");
    expect(text).toContain("gate armed: gym session");
    expect((await state()).filled["2026-12-08/shower"]).toBe(new Date(SENT).toISOString());
  });

  test("T5: with no gym lock, a chat photo gets no gym line even while a plan could use one", async () => {
    // 08:30, the morning of the plan: a gym photo is wanted (the window opened at 06:00), nothing locks.
    await load(Date.parse("2026-12-08T16:30:00Z"), { running: false });
    verdicts.push({ kind: "none", confidence: 0.9, reason: "a screenshot" });
    const text = await say(photo("screenshot"));
    expect(text).not.toContain("💪");
  });
});

/**
 * Late make-up hold (part 2, approved by the build lane 13:52 Dec 8): a missed plan whose lock is
 * live doesn't lock while an Uplifting Start at the gym, at or after the plan opened, has no
 * Finish and is under 4 h old. Times are UTC; Alex's clock was UTC-7 (plan 09:00 = 16:00Z,
 * opens 06:00 = 13:00Z, workout-tag miss at 13:30 = 20:30Z, the running Start 12:34 = 19:34Z).
 */
describe("late make-up hold", () => {
  const PLAN = "2026-12-08-1";
  const iso = (ms: number) => new Date(ms).toISOString();
  const t = (s: string) => Date.parse(`2026-12-08T${s}Z`);
  const gymAt = async (now: number, edit: (gym: GymState) => void = () => {}): Promise<GymState> => {
    const gym = JSON.parse(await readFile(FIXTURE, "utf8")).gym as GymState;
    gym.syncedAt = gym.readAt = iso(now - 30_000);
    edit(gym);
    return gym;
  };
  const status = (gym: GymState, now: number, id = PLAN) => evaluateGym(gym, now).find((r) => r.plan.id === id)!.status;
  const locks = (gym: GymState, now: number, id = PLAN) => gymOutstanding(gym, now).some((r) => r.slot === `gym/${id}`);
  const running = (gym: GymState) => gym.checkins.find((c) => c.clientId === RUNNING_START)!;
  const addPlan = (gym: GymState, id: string, start: string) =>
    gym.plans.push({ ...structuredClone(gym.plans[0]), id, start: `2026-12-08T${start}Z`, log: [{ at: gym.plans[0].createdAt, action: "add", to: `2026-12-08T${start}Z` }] } as never);

  test("P1: Dec 8 13:41, the 12:34 Start at the gym holds off the lock that armed then", async () => {
    await load(t("20:41:52"));
    expect(await say(message([{ type: "input_text", text: "hi" }]))).toBe("forwarded");
    const gym = (await state()).gym as GymState;
    const now = t("20:41:52");
    expect(evaluateGym(gym, now).find((r) => r.plan.id === PLAN)).toMatchObject({ status: "making-up", holdStart: RUNNING_START, failedAt: t("20:30:00") });
    expect(gymOutstanding(gym, now)).toEqual([]);
    expect(gymDueToday(gym, now).map((r) => r.label)).toEqual(["gym make-up in progress for Tue, Dec 8 09:00 (tap Finish in Uplifting; it must count, or the lock comes back)"]);
    // A hold spends no BYPASS and refunds none.
    expect((await state()).bypass.count).toBe(82);
  });

  test("P2: 4 h without a Finish, the lock comes back", async () => {
    expect(status(await gymAt(t("23:33:00")), t("23:33:00"))).toBe("making-up");
    const later = t("23:35:00");
    const gym = await gymAt(later);
    expect(status(gym, later)).toBe("missed");
    expect(locks(gym, later)).toBe(true);
  });

  test("P3: a Finish that doesn't qualify brings the lock back; one that does makes the plan up", async () => {
    const session = (end: string, sets: number) => (gym: GymState) => {
      gym.checkins.push({ ...running(gym), kind: "finish", at: `2026-12-08T${end}Z` });
      gym.sessions.push({ id: "w-dec8", clientId: RUNNING_START, start: running(gym).at, end: `2026-12-08T${end}Z`, sets, seenAt: `2026-12-08T${end}Z`, gymTag: "Gold’s Gym West Broadway" });
    };
    const now = t("20:45:00");
    // 20 minutes: too short.
    const short = await gymAt(now, session("19:54:00", 10));
    expect(status(short, now)).toBe("missed");
    expect(locks(short, now)).toBe(true);
    // A Finish check-in whose workout hasn't synced yet doesn't hold either.
    const finishOnly = await gymAt(now, (gym) => gym.checkins.push({ ...running(gym), kind: "finish", at: "2026-12-08T20:40:00Z" }));
    expect(status(finishOnly, now)).toBe("missed");
    // 70 minutes and 16 sets: the existing make-up rule clears it.
    const real = await gymAt(now, session("20:44:00", 16));
    expect(evaluateGym(real, now).find((r) => r.plan.id === PLAN)).toMatchObject({ status: "made-up", sessionId: "w-dec8" });
    expect(locks(real, now)).toBe(false);
  });

  test("P4: a Start before the plan opened doesn't hold", async () => {
    // Check-ins mode, so the miss locks at the deadline (16:30Z) and a 4 h Start can still be open.
    const now = t("16:45:00");
    const startAt = (at: string) => (gym: GymState) => {
      gym.plans[0].proof = "checkins";
      running(gym).at = `2026-12-08T${at}Z`;
    };
    const early = await gymAt(now, startAt("12:55:00"));
    expect(status(early, now)).toBe("missed");
    expect(locks(early, now)).toBe(true);
    expect(status(await gymAt(now, startAt("16:35:00")), now)).toBe("making-up");
  });

  test("P5: a gym photo's check-in doesn't hold", async () => {
    const now = t("20:41:52");
    const gym = await gymAt(now, (g) => {
      running(g).clientId = "photo:0123456789abcdef";
    });
    expect(status(gym, now)).toBe("missed");
    expect(locks(gym, now)).toBe(true);
  });

  test("P6: one Start holds one plan, and never one an in-progress plan already has", async () => {
    // Two misses that both lock (10:00 local fails at 14:30 = 21:30Z): the Start holds the newest only.
    const now = t("21:45:00");
    const two = await gymAt(now, (gym) => addPlan(gym, "2026-12-08-2", "17:00:00"));
    expect([status(two, now), status(two, now, "2026-12-08-2")]).toEqual(["missed", "making-up"]);
    expect(locks(two, now)).toBe(true);
    // A 12:30 plan the 12:34 Start is keeping (in progress): the 09:00 miss still locks.
    const at = t("20:41:52");
    const keeping = await gymAt(at, (gym) => addPlan(gym, "2026-12-08-3", "19:30:00"));
    expect([status(keeping, at), status(keeping, at, "2026-12-08-3")]).toEqual(["missed", "in-progress"]);
    expect(locks(keeping, at)).toBe(true);
  });

  test("P7: a Start away from the gym doesn't hold", async () => {
    const now = t("20:41:52");
    const gym = await gymAt(now, (g) => {
      running(g).distanceM = 2_000;
    });
    expect(status(gym, now)).toBe("missed");
  });

  test("P8: the hold never outlasts the lock's 24 h from the original miss", async () => {
    // A Start just before the lock ends, read just after it: nothing locks, nothing is held.
    const now = t("20:30:00") + 24 * 3_600_000 + 60_000;
    const gym = await gymAt(now, (g) => {
      running(g).at = iso(now - 30 * 60_000);
    });
    expect(status(gym, now)).toBe("missed");
    expect(locks(gym, now)).toBe(false);
  });
});
