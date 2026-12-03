import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateSlots, dueToday, emptyState, inTransit, outstanding, setZoneHistory, travelExcused, wantedKinds, type ZoneChange } from "../src/hygiene";
import { gateRequest, gateStatus, resetGateCache, setGateDeps, submitProof } from "../src/hygiene-gate";
import { handleHygieneApi, setAuthenticator } from "../src/hygiene-api";
import type { Verdict } from "../src/hygiene-proof";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

// Dec 3 2026: Alex landed in Vancouver from Hong Kong at 03:24Z (20:24 Dec 2 local). The landing is a
// travel day until 2026-12-04T03:24Z, so today's 05:00 morning slots don't lock. At 08:16 his scale
// photo was refused as "not due" (bug), so his weight never reached Cairn. These are the live zones.
const LIVE_ZONES: ZoneChange[] = [
  { zone: "America/Vancouver", from: "2026-11-03T14:47:15.067Z", seenAt: "2026-11-12T23:35:48.256Z" },
  { zone: "Asia/Tokyo", from: "2026-11-13T09:14:24.931Z", seenAt: "2026-11-14T07:21:49.868Z" },
  { zone: "Asia/Jakarta", from: "2026-11-14T19:18:01.862Z", seenAt: "2026-11-17T23:30:28.897Z" },
  { zone: "Asia/Makassar", from: "2026-11-18T04:17:51.416Z", seenAt: "2026-11-22T01:45:58.380Z" },
  { zone: "Asia/Jakarta", from: "2026-11-22T05:53:44.657Z", seenAt: "2026-12-01T15:35:13.095Z" },
  { zone: "Asia/Hong_Kong", from: "2026-12-01T23:17:40.808Z", seenAt: "2026-12-02T00:26:41.685Z" },
  { zone: "America/Vancouver", from: "2026-12-03T03:24:18.508Z", seenAt: "2026-12-03T15:11:28.555Z" },
];
const LIVE_OPT_INS = {
  startsAt: "2026-10-07T12:00:00.000Z",
  weighInStartsAt: "2026-10-14T12:00:00.000Z",
  creatineStartsAt: "2026-11-03T12:00:00.000Z",
};
const TODAY = "2026-12-03";
const NOW = Date.parse("2026-12-03T15:12:00Z"); // 08:12 local, the screenshot
const TOMORROW_0501 = Date.parse("2026-12-04T12:01:00Z"); // 05:01 local Dec 4 (BC is UTC-7 year-round)

function liveState() {
  const s = emptyState(LIVE_OPT_INS.startsAt);
  s.weighInStartsAt = LIVE_OPT_INS.weighInStartsAt;
  s.creatineStartsAt = LIVE_OPT_INS.creatineStartsAt;
  s.zones = LIVE_ZONES;
  // Live: Dec 2's shower and morning teeth were proven before the landing.
  s.filled["2026-12-02/morning-teeth"] = "2026-12-02T00:39:50.250Z";
  s.filled["2026-12-02/shower"] = "2026-12-03T03:24:18.793Z";
  return s;
}

describe("travel day: the morning slots it excuses still take their photos (pure rules)", () => {
  beforeEach(() => setZoneHistory(LIVE_ZONES));
  afterAll(() => setZoneHistory(undefined));

  test("the landing granted a travel day covering this morning's 05:00", () => {
    expect(inTransit(Date.parse("2026-12-03T13:00:00Z"))).toBe(true);
    expect(inTransit(TOMORROW_0501)).toBe(false);
  });

  test("at 08:12 a weigh-in, creatine or teeth photo has a slot to fill", () => {
    const s = liveState();
    expect(candidateSlots(s, "weight", NOW)).toEqual([`${TODAY}/morning-weight`]);
    expect(candidateSlots(s, "creatine", NOW)).toEqual([`${TODAY}/morning-creatine`]);
    expect(candidateSlots(s, "teeth", NOW)).toContain(`${TODAY}/morning-teeth`);
    expect(wantedKinds(s, NOW)).toEqual(expect.arrayContaining(["teeth", "weight", "creatine"]));
  });

  test("but nothing locks: outstanding stays empty", () => {
    expect(outstanding(liveState(), NOW)).toEqual([]);
  });

  test("an opt-in that isn't on (walk) still takes no photo on a travel day", () => {
    expect(candidateSlots(liveState(), "walk", NOW)).toEqual([]);
  });

  test("a skipped slot inside the travel day stays skipped and takes no photo", () => {
    const s = liveState();
    const at = new Date(NOW - 60_000).toISOString();
    s.skips = [
      { day: TODAY, item: "morning-weight", at, by: "Bubble", reason: "test" },
      { day: TODAY, item: "morning-creatine", at, by: "Bubble", reason: "test" },
    ];
    expect(candidateSlots(s, "weight", NOW)).toEqual([]);
    expect(candidateSlots(s, "creatine", NOW)).toEqual([]);
  });

  // Skips are refused twice (slotOpen and enforcedBarTravel); each check here goes red if one guard alone goes.
  test("each skip guard holds on its own", () => {
    const s = liveState();
    const at = new Date(NOW - 60_000).toISOString();
    s.skips = [
      { day: TODAY, item: "morning-weight", at, by: "Bubble", reason: "test" },
      { day: TODAY, item: "morning-teeth", at, by: "Bubble", reason: "test" },
    ];
    // enforcedBarTravel's guard: a skipped slot is not travel-excused.
    expect(travelExcused(s, `${TODAY}/morning-weight`, NOW)).toBe(false);
    // slotOpen's guard: morning teeth's candidate check reads only slotOpen.
    expect(candidateSlots(s, "teeth", NOW)).not.toContain(`${TODAY}/morning-teeth`);
  });

  test("the window ends with the local day: tomorrow's 05:00 slots are normal and lock", () => {
    const s = liveState();
    expect(candidateSlots(s, "weight", TOMORROW_0501)).toEqual(["2026-12-04/morning-weight"]);
    expect(outstanding(s, TOMORROW_0501).map((r) => r.slot)).toEqual(
      expect.arrayContaining(["2026-12-04/morning-teeth", "2026-12-04/morning-weight", "2026-12-04/morning-creatine"]),
    );
  });

  test("a Jakarta-style travel day still never locks", () => {
    setZoneHistory([
      { zone: "America/Vancouver", from: "2026-10-01T00:00:00Z", seenAt: "2026-10-01T00:00:00Z" },
      { zone: "Asia/Jakarta", from: "2026-11-05T06:00:00Z", seenAt: "2026-11-05T06:00:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.weighInStartsAt = "2026-10-01T00:00:00Z";
    s.creatineStartsAt = "2026-10-01T00:00:00Z";
    const night = Date.parse("2026-11-05T17:30:00Z"); // 00:30 WIB Nov 6: Nov 5's night photos would be overdue
    const morning = Date.parse("2026-11-05T23:30:00Z"); // 06:30 WIB Nov 6, inside the travel day
    expect(outstanding(s, night)).toEqual([]);
    expect(outstanding(s, morning)).toEqual([]);
    expect(candidateSlots(s, "weight", morning)).toEqual(["2026-11-06/morning-weight"]);
  });

  test("at 08:12 dueToday lists the morning photos as travel-day items that don't lock", () => {
    const due = dueToday(liveState(), NOW);
    expect(due).toEqual(
      expect.arrayContaining([
        { slot: `${TODAY}/morning-teeth`, kind: "teeth", label: "morning teeth photo (travel day: doesn't lock)" },
        { slot: `${TODAY}/morning-weight`, kind: "weight", label: "morning weigh-in photo (travel day: doesn't lock)" },
        { slot: `${TODAY}/morning-creatine`, kind: "creatine", label: "morning creatine photo (travel day: doesn't lock)" },
      ]),
    );
    // Walk isn't opted in; a skipped travel-day slot is not listed.
    expect(due.map((r) => r.slot)).not.toContain(`${TODAY}/morning-walk`);
    const s = liveState();
    s.skips = [{ day: TODAY, item: "morning-weight", at: new Date(NOW).toISOString(), by: "Bubble", reason: "test" }];
    expect(dueToday(s, NOW).map((r) => r.slot)).not.toContain(`${TODAY}/morning-weight`);
    // A filled one drops off as usual.
    s.filled[`${TODAY}/morning-teeth`] = new Date(NOW).toISOString();
    expect(dueToday(s, NOW).map((r) => r.slot)).not.toContain(`${TODAY}/morning-teeth`);
  });

  test("tomorrow before 05:00 the morning photos read as normal again", () => {
    const due = dueToday(liveState(), Date.parse("2026-12-04T11:30:00Z")); // 04:30 Dec 4
    expect(due).toEqual(
      expect.arrayContaining([{ slot: "2026-12-04/morning-weight", kind: "weight", label: "morning weigh-in photo (from 05:00)" }]),
    );
    expect(due.some((r) => r.label.includes("travel day"))).toBe(false);
  });
});

// Alex, 08:24 Dec 3 ("Yes" to "Overdue photos while flying: should they stop locking while you're
// travelling?"): while a travel day covers now, last night's overdue photos and penances stay owed
// and payable but don't lock. Live zones: Jakarta to Hong Kong is a 1 h shift (no travel day), so the
// one window is the landing's, from Hong Kong's last report 2026-12-02T00:26:41Z (08:26 HKT Dec 2) to
// 2026-12-04T03:24:18Z.
describe("travel day: overdue photos and penances are owed but don't lock while travelling", () => {
  beforeEach(() => setZoneHistory(LIVE_ZONES));
  afterAll(() => setZoneHistory(undefined));

  const BEFORE = Date.parse("2026-12-02T00:00:00Z"); // 08:00 HKT Dec 2, before the window
  const FLYING = Date.parse("2026-12-02T06:00:00Z"); // 14:00 HKT Dec 2, inside the window
  const AFTER = Date.parse("2026-12-04T04:00:00Z"); // 21:00 Dec 3 Vancouver, after the window
  const NIGHT = "2026-12-01/night-teeth";
  const SHOWER = "2026-12-01/shower";

  function owing() {
    const s = liveState();
    // Dec 1's night teeth and shower missed (armed 00:00 WIB Dec 2, before the window): overdue all Dec 2.
    // Live, they were skipped (travel ruling); here they are not, to show what the rule does. Dec 2's
    // weigh-in and creatine were skipped live too, so only overdue photos and the penance are left.
    const at = "2026-12-02T00:41:16.773Z";
    s.skips = [
      { day: "2026-12-02", item: "morning-weight", at, by: "Bubble", reason: "travel" },
      { day: "2026-12-02", item: "morning-creatine", at, by: "Bubble", reason: "travel" },
    ];
    s.debts = [
      {
        id: "2026-11-30-1",
        at: "2026-11-30T10:00:00.000Z",
        skipped: ["shower"],
        status: "penance",
        penance: { description: "ten push-ups", setAt: "2026-11-30T11:00:00.000Z" },
      } as any,
    ];
    return s;
  }

  test("on a normal day (before the window) the overdue photos and the penance lock", () => {
    expect(inTransit(BEFORE)).toBe(false);
    expect(outstanding(owing(), BEFORE).map((r) => r.slot)).toEqual(
      expect.arrayContaining([NIGHT, SHOWER, "penance/2026-11-30-1"]),
    );
  });

  test("while travelling they don't lock, still show as owed, and still take their photo", () => {
    expect(inTransit(FLYING)).toBe(true);
    const s = owing();
    expect(outstanding(s, FLYING)).toEqual([]);
    expect(dueToday(s, FLYING)).toEqual(
      expect.arrayContaining([
        { slot: SHOWER, kind: "shower", label: "shower photo (overdue from Dec 1, travel day: doesn't lock)" },
        { slot: NIGHT, kind: "teeth", label: "night teeth photo (overdue from Dec 1, travel day: doesn't lock)" },
      ]),
    );
    expect(candidateSlots(s, "teeth", FLYING)).toContain(NIGHT);
    expect(candidateSlots(s, "shower", FLYING)).toContain(SHOWER);
    expect(candidateSlots(s, "penance", FLYING)).toEqual(["penance/2026-11-30-1"]);
  });

  test("a skipped overdue slot stays skipped while travelling", () => {
    const s = owing();
    s.skips!.push({ day: "2026-12-01", item: "shower", at: new Date(BEFORE).toISOString(), by: "Bubble", reason: "test" });
    expect(dueToday(s, FLYING).map((r) => r.slot)).not.toContain(SHOWER);
    expect(candidateSlots(s, "shower", FLYING)).not.toContain(SHOWER);
  });

  test("a penance from before the travel day is still owed after it and locks again", () => {
    expect(inTransit(AFTER)).toBe(false);
    expect(outstanding(owing(), AFTER).map((r) => r.slot)).toContain("penance/2026-11-30-1");
  });
});

describe("travel day through the gate (fake classifier)", () => {
  const THREAD = "01a10494-b499-7af3-986b-3c30d8c94b91";
  let directory = "";
  let run = 0;
  let clock = NOW;
  let verdicts: Verdict[] = [];
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["PROXY_STATE_DIR", "HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "HYGIENE_PHOTO_DIR", "PLATE_ACTIVITY_CONFIG"];

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "hygiene-travel-day-test-"));
    for (const key of KEYS) saved[key] = process.env[key];
    delete process.env.HYGIENE_GATE_REMOTE;
    process.env.PLATE_ACTIVITY_CONFIG = join(directory, "no-plate.json");
  });

  afterAll(async () => {
    setGateDeps({});
    resetGateCache();
    setZoneHistory(undefined);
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
    process.env.HYGIENE_PHOTO_DIR = join(directory, `photos-${run}`);
    clock = Date.parse("2026-12-03T15:16:00Z"); // 08:16, when the scale photo was refused
    verdicts = [];
    setGateDeps({
      now: () => clock,
      wake: async () => "sent",
      bypassWords: () => "maple river otter",
      classify: async () => verdicts.shift() ?? { kind: "none", confidence: 0.9, reason: "no person" },
      dhash: async () => null,
      captureTime: async () => null,
      stripGps: async (image) => image,
    });
    await mkdir(join(directory, `state-${run}`), { recursive: true });
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(liveState()));
    resetGateCache();
  });

  const stored = async () => JSON.parse(await readFile(process.env.HYGIENE_GATE_STATE!, "utf8"));
  const scale = { kind: "weight", confidence: 0.92, reason: "scale readout", reading: "172.4 lb" } as Verdict;
  const creatine = { kind: "creatine", confidence: 0.95, reason: "scoop over a glass" } as Verdict;

  test("a Cairn weigh-in proof is accepted, fills the slot and queues the weight for Cairn; no lock, no debt", async () => {
    expect(gateStatus().state).toBe("clear");
    verdicts.push(scale);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("scale") }, { kind: "weight", slot: (x) => x.endsWith("/morning-weight") });
    expect(r.result).toBe("pass");
    expect(r.slot).toBe(`${TODAY}/morning-weight`);
    expect(r.weight_lb).toBe(172.4);
    const s = await stored();
    expect(s.filled[`${TODAY}/morning-weight`]).toBeTruthy();
    expect(s.images.at(-1).cairnWeightPending).toBe(true);
    const status = gateStatus();
    expect(status.state).toBe("clear");
    expect(status.outstanding).toEqual([]);
    expect(status.openDebts).toEqual([]);
    expect(s.debts).toEqual([]);
  });

  test("/hygiene/status says a travel day covers now, and stops saying it once it ends", async () => {
    const status = gateStatus() as ReturnType<typeof gateStatus> & { travelDayUntil?: string };
    expect(status.travelDayUntil).toBe("2026-12-04T03:24:18.508Z");
    expect(status.dueToday.find((r) => r.slot === `${TODAY}/morning-weight`)?.label).toBe("morning weigh-in photo (travel day: doesn't lock)");
    clock = Date.parse("2026-12-04T03:30:00Z"); // 20:30 Dec 3, after the window
    resetGateCache();
    expect("travelDayUntil" in gateStatus()).toBe(false);
  });

  test("Cairn's v1 status carries travel_day_until and the labelled morning photos (additive)", async () => {
    setAuthenticator(async (token) => (token === "phone" ? { id: "phone-1", name: "iphone", role: "phone" } : null));
    try {
      const get = async () => {
        const request = new Request("http://localhost/hygiene/api/v1/status", { headers: { authorization: "Bearer phone" } });
        return (await (await handleHygieneApi(request, new URL(request.url)))!.json()) as any;
      };
      const body = await get();
      expect(body.travel_day_until).toBe("2026-12-04T03:24:18.508Z");
      expect(body.state).toBe("clear");
      expect(body.outstanding).toEqual([]);
      expect(body.due_today.map((r: { slot: string }) => r.slot)).toEqual(
        expect.arrayContaining([`${TODAY}/morning-teeth`, `${TODAY}/morning-weight`, `${TODAY}/morning-creatine`]),
      );
      clock = TOMORROW_0501;
      resetGateCache();
      expect("travel_day_until" in (await get())).toBe(false);
    } finally {
      setAuthenticator();
    }
  });

  test("a Cairn creatine proof is accepted", async () => {
    verdicts.push(creatine);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("scoop") }, { kind: "creatine", slot: (x) => x.endsWith("/morning-creatine") });
    expect(r.result).toBe("pass");
    expect(r.slot).toBe(`${TODAY}/morning-creatine`);
  });

  const photo = (name: string) => `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}`;
  const user = (name: string): ResponseInputItem =>
    ({ type: "message", role: "user", content: [{ type: "input_image", image_url: photo(name), detail: "auto" }] }) as ResponseInputItem;
  const env = { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>" }] } as ResponseInputItem;
  const request = (items: ResponseInputItem[]) =>
    ({
      model: "opus",
      prompt_cache_key: THREAD,
      client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) },
      input: [env, ...items],
    }) as unknown as ResponsesRequest;

  test("the 08:16 case: a scale and a creatine photo sent in a chat count too", async () => {
    verdicts.push(scale);
    await gateRequest(request([user("chat-scale")]));
    verdicts.push(creatine);
    await gateRequest(request([user("chat-scale"), user("chat-scoop")]));
    const s = await stored();
    expect(s.filled[`${TODAY}/morning-weight`]).toBeTruthy();
    expect(s.filled[`${TODAY}/morning-creatine`]).toBeTruthy();
    expect(s.debts).toEqual([]);
    expect(gateStatus().state).toBe("clear");
  });

  // Review M1 (Zeno, Dec 3): the gate is clear all travel day, so an outdoor photo in a chat must not
  // start (or finish) a walk; only Cairn's flow, a lock, DELAY or a MOVE make it meant.
  test("with the walk opted in, a chat outdoor photo on a travel day does not start the walk", async () => {
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify({ ...liveState(), walkStartsAt: "2026-11-01T12:00:00.000Z" }));
    resetGateCache();
    expect(gateStatus().state).toBe("clear");
    verdicts.push({ kind: "walk", confidence: 0.95, reason: "street outdoors" } as Verdict);
    await gateRequest(request([user("airport-street")]));
    const s = await stored();
    expect(s.filled[`${TODAY}/morning-walk-start`]).toBeUndefined();
    expect(s.filled[`${TODAY}/morning-walk`]).toBeUndefined();
    // Through Cairn it is meant, so the walk starts.
    verdicts.push({ kind: "walk", confidence: 0.95, reason: "street outdoors" } as Verdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("cairn-street") }, { kind: "walk", slot: (x) => x.includes("/morning-walk") });
    expect(r.slot).toBe(`${TODAY}/morning-walk-start`);
  });

  test("tomorrow at 05:01 the gate arms for the morning photos as usual", async () => {
    clock = TOMORROW_0501;
    resetGateCache();
    const status = gateStatus();
    expect(status.state).toBe("armed");
    expect(status.outstanding.map((r) => r.slot)).toEqual(
      expect.arrayContaining(["2026-12-04/morning-teeth", "2026-12-04/morning-weight", "2026-12-04/morning-creatine"]),
    );
  });
});
