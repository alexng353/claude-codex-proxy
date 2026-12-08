import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  "Finish a workout at the gym in Uplifting (tagged Gold's Gym West Broadway, at least 45 min and 6 sets; it counts once Uplifting syncs) to unlock, or reply BYPASS maple river otter.";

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
