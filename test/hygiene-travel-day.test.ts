import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateSlots,
  chargeTravelHolds,
  dueToday,
  emptyState,
  heldSlots,
  inTransit,
  movableSlots,
  outstanding,
  setZoneHistory,
  settleLateProof,
  skipItem,
  skipRuledItems,
  travelExcused,
  wantedKinds,
  type Debt,
  type ZoneChange,
} from "../src/hygiene";
import {
  noteDeviceZone,
  startWakeRetries,
  gateRequest,
  gateStatus,
  handleHygieneRoute,
  loadState,
  recordTravelActivation,
  resetGateCache,
  resolveDebt,
  setGateDeps,
  shieldBypass,
  submitProof,
} from "../src/hygiene-gate";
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
  // Activated (first loaded) before the landing's window ended, so it is chargeable.
  s.travelChargeFrom = "2026-12-03T16:00:00.000Z";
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
    expect(wantedKinds(s, NOW)).toEqual(["teeth", "shower", "weight", "creatine"]);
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
      ["2026-12-03/shower", "2026-12-03/night-teeth", "2026-12-04/morning-teeth", "2026-12-04/morning-weight", "2026-12-04/morning-creatine"],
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
    expect(due.map(r => r.slot)).toEqual([
      "2026-12-01/night-teeth", "2026-12-01/shower", "2026-12-03/shower", "2026-12-03/night-teeth",
      "2026-12-03/morning-teeth", "2026-12-03/morning-weight", "2026-12-03/morning-creatine",
    ]);
    expect(due.find(r => r.slot === `${TODAY}/morning-weight`)?.label).toBe("morning weigh-in photo (travel day: doesn't lock)");
    const s = liveState();
    s.skips = [{ day: TODAY, item: "morning-weight", at: new Date(NOW).toISOString(), by: "Bubble", reason: "test" }];
    // A skipped travel-day slot is not listed (checked first, so a skip mutant fails here, not on the walk).
    expect(dueToday(s, NOW).map((r) => r.slot)).not.toContain(`${TODAY}/morning-weight`);
    // Walk isn't opted in.
    expect(due.map((r) => r.slot)).not.toContain(`${TODAY}/morning-walk`);
    // A filled one drops off as usual.
    s.filled[`${TODAY}/morning-teeth`] = new Date(NOW).toISOString();
    expect(dueToday(s, NOW).map((r) => r.slot)).not.toContain(`${TODAY}/morning-teeth`);
  });

  test("tomorrow before 05:00 the morning photos read as normal again", () => {
    const due = dueToday(liveState(), Date.parse("2026-12-04T11:30:00Z")); // 04:30 Dec 4
    expect(due.map(r => r.slot)).toEqual([
      "2026-12-04/shower", "2026-12-04/night-teeth", "2026-12-04/morning-teeth", "2026-12-04/morning-weight", "2026-12-04/morning-creatine",
    ]);
    expect(due.find(r => r.slot === "2026-12-04/morning-weight")?.label).toBe("morning weigh-in photo (from 05:00)");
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
      [SHOWER, NIGHT, "2026-12-02/morning-weight", "2026-12-02/morning-creatine", "penance/2026-11-30-1"],
    );
  });

  test("while travelling they don't lock, still show as owed, and still take their photo", () => {
    expect(inTransit(FLYING)).toBe(true);
    const s = owing();
    expect(outstanding(s, FLYING)).toEqual([]);
    expect(dueToday(s, FLYING)).toEqual([
      { slot: NIGHT, kind: "teeth", label: "night teeth photo (overdue from Dec 1, travel day: doesn't lock)" },
      { slot: SHOWER, kind: "shower", label: "shower photo (overdue from Dec 1, travel day: doesn't lock)" },
    ]);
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

  // Round 2 (Bubble's ruling (a), Dec 3 08:50): a held overdue photo never locks again; if still
  // owed when the travel day ends it is charged once as a debt (source "travel").
  const MIDNIGHT = Date.parse("2026-12-02T16:30:00Z"); // 00:30 HKT Dec 3, inside the window
  const LANDED = Date.parse("2026-12-03T15:00:00Z"); // 08:00 Dec 3 Vancouver, inside the window

  test("across local midnight in the window the held photos stay listed and payable", () => {
    const s = owing();
    for (const at of [MIDNIGHT, LANDED]) {
      expect(inTransit(at)).toBe(true);
      expect(outstanding(s, at).map((r) => r.slot)).not.toContain(NIGHT);
      expect(dueToday(s, at).map(r => r.slot)).toEqual([
        NIGHT, SHOWER, "2026-12-03/shower", "2026-12-03/night-teeth",
        "2026-12-03/morning-teeth", "2026-12-03/morning-weight", "2026-12-03/morning-creatine",
      ]);
      expect(candidateSlots(s, "teeth", at)).toContain(NIGHT);
      expect(candidateSlots(s, "shower", at)).toContain(SHOWER);
      expect(chargeTravelHolds(s, at)).toEqual([]);
    }
  });

  test("when the window ends the still-owed held photos are charged exactly once, and never lock", () => {
    const s = owing();
    const debts = chargeTravelHolds(s, AFTER);
    expect(debts.map((d) => d.travelSlot).sort()).toEqual([NIGHT, SHOWER]);
    expect(debts.map(d => [d.source, d.status, d.at])).toEqual([["travel", "open", "2026-12-04T03:24:18.508Z"], ["travel", "open", "2026-12-04T03:24:18.508Z"]]);
    expect(debts.map((d) => d.id).sort()).toEqual(["2026-12-03-travel-1", "2026-12-03-travel-2"]);
    expect(chargeTravelHolds(s, AFTER)).toEqual([]);
    // A restart reloads the state: still once.
    expect(chargeTravelHolds(JSON.parse(JSON.stringify(s)), AFTER + 3_600_000)).toEqual([]);
    expect(outstanding(s, AFTER).map((r) => r.slot)).not.toContain(NIGHT);
    expect(outstanding(s, AFTER).map((r) => r.slot)).not.toContain(SHOWER);
    expect(candidateSlots(s, "teeth", AFTER)).not.toContain(NIGHT);
    expect(candidateSlots(s, "shower", AFTER)).not.toContain(SHOWER);
  });

  test("a paid or skipped twin is not charged", () => {
    const s = owing();
    s.filled[SHOWER] = new Date(FLYING).toISOString();
    expect(skipItem(s, NIGHT, { by: "Bubble", reason: "test" }, FLYING).ok).toBe(true);
    expect(chargeTravelHolds(s, AFTER)).toEqual([]);
  });

  test("a photo already covered by a BYPASS or Emergency debt is not charged again", () => {
    const s = owing();
    s.debts.push({ id: "2026-12-02-shield-9", at: new Date(FLYING).toISOString(), skipped: ["x"], items: ["shower"], slots: [SHOWER], itemsComplete: false, status: "open" } as Debt);
    expect(chargeTravelHolds(s, AFTER).map((d) => d.travelSlot)).toEqual([NIGHT]);
  });

  test("a ruling on a shield debt can name a held slot to skip, and a skipped one isn't charged (L2)", () => {
    const s = owing();
    const debt = { id: "2026-12-02-shield-9", at: new Date(FLYING).toISOString(), skipped: ["x"], items: ["shower"], itemsComplete: false, status: "open" } as Debt;
    const r = skipRuledItems(s, debt, ["shower"], "Bubble", "test", FLYING);
    expect(r.notSkippedWhy.shower?.skipTarget).toBe(SHOWER);
    expect(skipItem(s, r.notSkippedWhy.shower!.skipTarget!, { by: "Bubble", reason: "test" }, FLYING).ok).toBe(true);
    expect(chargeTravelHolds(s, AFTER).map((d) => d.travelSlot)).toEqual([NIGHT]);
  });

  // A manual zone flip while photos lock: Vancouver -> Tokyo at 08:00 PST Dec 14, Dec 13's night unpaid.
  const FLIP_ZONES: ZoneChange[] = [
    { zone: "America/Vancouver", from: "2026-11-03T14:47:15.067Z", seenAt: "2026-12-14T15:30:00Z" },
    { zone: "Asia/Tokyo", from: "2026-12-14T16:00:00Z", seenAt: "2026-12-14T16:00:00Z" },
  ];
  const flipState = () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.filled["2026-12-14/morning-teeth"] = "2026-12-14T14:00:00.000Z";
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    return s;
  };
  const PAIR13 = ["2026-12-13/night-teeth", "2026-12-13/shower"];
  const travelSlots = (debts: Debt[]) => debts.map((d) => d.travelSlot).sort();

  test("a manual zone flip while photos lock turns them into a debt, not a clean slate", () => {
    setZoneHistory(FLIP_ZONES.slice(0, 1));
    expect(outstanding(flipState(), Date.parse("2026-12-14T15:45:00Z")).map((r) => r.slot)).toEqual(
      ["2026-12-13/shower", "2026-12-13/night-teeth"],
    );
    setZoneHistory(FLIP_ZONES);
    const s = flipState();
    expect(outstanding(s, Date.parse("2026-12-14T16:05:00Z"))).toEqual([]);
    expect(chargeTravelHolds(s, Date.parse("2026-12-15T15:59:00Z"))).toEqual([]);
    // Exactly the pair overdue on the departure clock (Vancouver 07:30 Dec 14): not Dec 14's, which
    // was still morning there (review H1, Helmholtz).
    expect(travelSlots(chargeTravelHolds(s, Date.parse("2026-12-15T16:01:00Z")))).toEqual(PAIR13);
    // A restart, and a flip back home before reading again, change nothing.
    const again = JSON.parse(JSON.stringify(s));
    setZoneHistory([...FLIP_ZONES, { zone: "America/Vancouver", from: "2026-12-15T20:00:00Z", seenAt: "2026-12-15T20:00:00Z" }]);
    expect(chargeTravelHolds(again, Date.parse("2026-12-15T21:00:00Z"))).toEqual([]);
    expect(travelSlots(again.debts)).toEqual(PAIR13);
  });

  test("a flip back home inside the window doesn't change which photos are held", () => {
    setZoneHistory([...FLIP_ZONES, { zone: "America/Vancouver", from: "2026-12-15T02:00:00Z", seenAt: "2026-12-15T02:00:00Z" }]);
    const s = flipState();
    expect(heldSlots(s, Date.parse("2026-12-15T03:00:00Z")).sort()).toEqual(PAIR13);
    expect(travelSlots(chargeTravelHolds(s, Date.parse("2026-12-15T16:01:00Z")))).toEqual(PAIR13);
  });

  test("a held photo can't be moved: a move would promise a lock that never comes and then charge it (L1)", () => {
    // Vancouver (UTC-7) -> Halifax (UTC-4) at 03:45 AST Dec 14: Dec 13's pair is held, last night's, before 04:00.
    setZoneHistory([
      { zone: "America/Vancouver", from: "2026-11-03T14:47:15.067Z", seenAt: "2026-12-14T07:30:00Z" },
      { zone: "America/Halifax", from: "2026-12-14T07:45:00Z", seenAt: "2026-12-14T07:45:00Z" },
    ]);
    const ny = Date.parse("2026-12-14T07:50:00Z"); // 03:50 AST Dec 14
    expect(inTransit(ny)).toBe(true);
    expect(heldSlots(flipState(), ny).sort()).toEqual(PAIR13);
    expect(movableSlots(flipState(), ny)).not.toContain("2026-12-13/shower");
    expect(movableSlots(flipState(), ny)).not.toContain("2026-12-13/night-teeth");
    // Nor one overdue only on the new clock (Tokyo 01:05 Dec 15): it doesn't lock while travelling.
    setZoneHistory(FLIP_ZONES);
    const movable = movableSlots(flipState(), Date.parse("2026-12-14T16:05:00Z"));
    expect(outstanding(flipState(), Date.parse("2026-12-14T16:05:00Z"))).toEqual([]);
    expect(movable).not.toContain("2026-12-14/shower");
    expect(movable).not.toContain("2026-12-14/night-teeth");
  });

  test("travel days that ended before this gate first ran with the rule are never charged", () => {
    setZoneHistory([
      { zone: "America/Vancouver", from: "2026-10-01T00:00:00Z", seenAt: "2026-11-05T05:00:00Z" },
      { zone: "Asia/Jakarta", from: "2026-11-05T06:00:00Z", seenAt: "2026-11-05T06:00:00Z" },
    ]);
    const old = emptyState("2026-10-01T00:00:00Z");
    old.travelChargeFrom = "2026-12-03T16:00:00.000Z";
    expect(chargeTravelHolds(old, Date.parse("2026-11-07T00:00:00Z"))).toEqual([]);
    // Review (Helmholtz M, Anscombe L2): the cutoff is when the gate first ran the rule, not a fixed
    // date. The live window ends 2026-12-04T03:24Z, after the old constant (Dec 3 16:00Z); activated
    // later (a slipped deploy) it is never charged.
    setZoneHistory(LIVE_ZONES);
    const late = owing();
    late.travelChargeFrom = "2026-12-04T05:00:00.000Z";
    expect(chargeTravelHolds(late, Date.parse("2026-12-04T06:00:00Z"))).toEqual([]);
    // Never activated: nothing is charged.
    const never = owing();
    delete never.travelChargeFrom;
    expect(chargeTravelHolds(never, AFTER)).toEqual([]);
  });

  // Review H2 (Helmholtz): what is owed is decided as of the window's end and settled once.
  test("a suspension at the window's end keeps the photo exempt after the repair, a restart and a re-read", () => {
    const s = owing();
    s.suspensions = [{ item: "shower", at: new Date(FLYING).toISOString(), debtId: "2026-12-02-9", fixRef: { kind: "q", id: "x" } } as any];
    expect(travelSlots(chargeTravelHolds(s, AFTER))).toEqual([NIGHT]);
    s.suspensions![0].resolvedAt = new Date(AFTER + 3_600_000).toISOString();
    const later = JSON.parse(JSON.stringify(s));
    expect(chargeTravelHolds(later, AFTER + 86_400_000)).toEqual([]);
    expect(travelSlots(later.debts.filter((d: Debt) => d.source === "travel"))).toEqual([NIGHT]);
  });

  test("the settlement is stored and final: an exempt photo stays exempt when what excused it is gone", () => {
    const s = owing();
    s.suspensions = [{ item: "shower", at: new Date(FLYING).toISOString(), debtId: "2026-12-02-9", fixRef: { kind: "q", id: "x" } } as any];
    expect(travelSlots(chargeTravelHolds(s, AFTER))).toEqual([NIGHT]);
    const windowEnd = "2026-12-04T03:24:18.508Z";
    expect(s.travelSettled!.map(({ slot, windowEnd: w, outcome, why }) => ({ slot, w, outcome, why })).sort((a, b) => a.slot.localeCompare(b.slot))).toEqual([
      { slot: NIGHT, w: windowEnd, outcome: "charged", why: undefined },
      { slot: SHOWER, w: windowEnd, outcome: "exempt", why: "suspended" },
    ]);
    // A hand edit (or a cleanup) drops the suspension record; a restart and a read don't revisit it.
    const later = JSON.parse(JSON.stringify(s));
    later.suspensions = [];
    expect(chargeTravelHolds(later, AFTER + 86_400_000)).toEqual([]);
  });

  test("a suspension resolved before the window ended, after the photo armed, doesn't exempt it; one it armed inside does", () => {
    const s = owing();
    // Suspended mid-flight and repaired before the end: the shower would have locked again (slotOpen).
    s.suspensions = [
      { item: "shower", at: new Date(FLYING).toISOString(), resolvedAt: new Date(FLYING + 3_600_000).toISOString(), debtId: "d", fixRef: { kind: "q", id: "x" } } as any,
      // Night teeth suspended before Dec 1's night armed (00:00 HKT Dec 2, the departure clock) and
      // resolved inside the window: it armed while suspended, so it was never owed.
      { item: "night-teeth", at: "2026-12-01T10:00:00.000Z", resolvedAt: new Date(FLYING).toISOString(), debtId: "e", fixRef: { kind: "q", id: "y" } } as any,
    ];
    expect(travelSlots(chargeTravelHolds(s, AFTER))).toEqual([SHOWER]);
  });

  test("a cancellation made after the window ended doesn't exempt a photo owed at its end", () => {
    const s = owing();
    s.cancellations = { shower: { at: new Date(AFTER + 60_000).toISOString(), reason: "test" } };
    expect(travelSlots(chargeTravelHolds(s, AFTER + 120_000))).toEqual([NIGHT, SHOWER].sort());
  });

  // Review M (Helmholtz) / L1 (Anscombe): a held slot older than yesterday can be skipped.
  test("after local midnight a held photo can still be skipped, by hand or from a shield ruling", () => {
    expect(inTransit(MIDNIGHT)).toBe(true);
    const s = owing();
    const debt = { id: "2026-12-02-shield-9", at: new Date(FLYING).toISOString(), skipped: ["x"], items: ["shower"], itemsComplete: false, status: "open" } as Debt;
    const why = skipRuledItems(s, debt, ["shower"], "Bubble", "test", MIDNIGHT).notSkippedWhy.shower;
    expect(why?.skipTarget).toBe(SHOWER);
    expect(skipItem(s, SHOWER, { by: "Bubble", reason: "test" }, MIDNIGHT).ok).toBe(true);
    // Only a held one: an older slot that isn't held is still refused.
    expect(skipItem(s, "2026-11-29/shower", { by: "Bubble", reason: "test" }, MIDNIGHT).ok).toBe(false);
    expect(travelSlots(chargeTravelHolds(s, AFTER))).toEqual([NIGHT]);
  });

  test("a justified ruling on a travel debt can skip its slot after the window", () => {
    const s = owing();
    const [d] = chargeTravelHolds(s, AFTER).filter((x) => x.travelSlot === SHOWER);
    expect(skipItem(s, SHOWER, { by: "Bubble", reason: "justified", debtId: d.id }, AFTER + 3_600_000).ok).toBe(true);
  });

  // Review r3 (Descartes L1): a retried skip of an older held slot is the same skip, not "past".
  test("retrying a skip of an older held slot answers 'already skipped'", () => {
    const s = owing();
    expect(skipItem(s, SHOWER, { by: "Bubble", reason: "test" }, MIDNIGHT).ok).toBe(true);
    const again = skipItem(s, SHOWER, { by: "Bubble", reason: "test" }, MIDNIGHT);
    expect(again).toMatchObject({ ok: true, target: SHOWER });
  });

  // Review M2 (Anscombe): westward after the zonedTime seed. Tokyo -> Vancouver at 09:30 JST Dec 14.
  // At the window's end it is 17:00 PST Dec 14, so the held Dec 13 pair is "yesterday" again.
  test("westward: a held photo still last night's after the window neither locks again nor takes a late photo", () => {
    setZoneHistory([
      { zone: "Asia/Tokyo", from: "2026-12-05T00:00:00Z", seenAt: "2026-12-14T00:00:00Z" },
      { zone: "America/Vancouver", from: "2026-12-14T00:30:00Z", seenAt: "2026-12-14T00:30:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    const during = Date.parse("2026-12-14T23:00:00Z");
    expect(outstanding(s, during).map((r) => r.slot)).not.toContain("2026-12-13/shower");
    expect(candidateSlots(s, "shower", during)).toContain("2026-12-13/shower");
    expect(chargeTravelHolds(s, during)).toEqual([]);
    const after = Date.parse("2026-12-15T01:00:00Z");
    expect(inTransit(after)).toBe(false);
    expect(outstanding(s, after).map((r) => r.slot)).not.toContain("2026-12-13/shower");
    expect(outstanding(s, after).map((r) => r.slot)).not.toContain("2026-12-13/night-teeth");
    expect(candidateSlots(s, "shower", after)).not.toContain("2026-12-13/shower");
    expect(candidateSlots(s, "teeth", after)).not.toContain("2026-12-13/night-teeth");
    expect(travelSlots(chargeTravelHolds(s, after))).toEqual([...PAIR13, "2026-12-14/morning-teeth"]);
    expect(chargeTravelHolds(s, after + 60_000)).toEqual([]);
  });

  // Review H3 (Helmholtz): London -> Honolulu. During the window the held Dec 13 night is "today" in
  // Honolulu before 17:00, and after it ends it is "yesterday" again.
  test("London -> Honolulu: the held night is payable before 17:00 local, then charged, never relocked", () => {
    setZoneHistory([
      { zone: "Europe/London", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-14T00:05:00Z" },
      { zone: "Pacific/Honolulu", from: "2026-12-14T00:10:00Z", seenAt: "2026-12-14T00:10:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    const afternoon = Date.parse("2026-12-14T01:00:00Z"); // 15:00 HST Dec 13
    expect(candidateSlots(s, "teeth", afternoon)[0]).toBe("2026-12-13/night-teeth");
    const ended = Date.parse("2026-12-15T00:30:00Z"); // 14:30 HST Dec 14
    expect(outstanding(s, ended).map((r) => r.slot)).not.toContain("2026-12-13/night-teeth");
    expect(candidateSlots(s, "teeth", ended)).not.toContain("2026-12-13/night-teeth");
    expect(travelSlots(chargeTravelHolds(s, ended))).toEqual(PAIR13);
  });

  test("London -> Honolulu: a held night that is also today's is listed once", () => {
    setZoneHistory([
      { zone: "Europe/London", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-14T00:05:00Z" },
      { zone: "Pacific/Honolulu", from: "2026-12-14T00:10:00Z", seenAt: "2026-12-14T00:10:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    const evening = Date.parse("2026-12-14T04:00:00Z"); // 18:00 HST Dec 13: tonight's night teeth are due
    expect(heldSlots(s, evening)).toContain("2026-12-13/night-teeth");
    expect(dueToday(s, evening).filter((r) => r.slot === "2026-12-13/night-teeth").length).toBe(1);
  });

  // The widest westward jump (UTC+14 -> UTC-12): the travel day ends while the held day is still
  // today where Alex is. Its photos were settled at the end; tonight's slot of that date can't take one.
  test("Kiritimati -> UTC-12: after the window the held day is today again, and takes no photo", () => {
    setZoneHistory([
      { zone: "Pacific/Kiritimati", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-13T10:05:00Z" }, // 00:05 Dec 14 local
      { zone: "Etc/GMT+12", from: "2026-12-13T10:10:00Z", seenAt: "2026-12-13T10:10:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    const late = Date.parse("2026-12-14T10:30:00Z"); // 22:30 Dec 13 at UTC-12, after the window
    expect(inTransit(late)).toBe(false);
    expect(travelSlots(chargeTravelHolds(s, late))).toEqual(PAIR13);
    expect(candidateSlots(s, "shower", late)).not.toContain("2026-12-13/shower");
    expect(candidateSlots(s, "teeth", late)).not.toContain("2026-12-13/night-teeth");
  });

  // Review r3 (Descartes M): status must not advertise the settled photos that proof refuses.
  test("Kiritimati -> UTC-12: after the window status doesn't list the settled held photos as due", () => {
    setZoneHistory([
      { zone: "Pacific/Kiritimati", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-13T10:05:00Z" },
      { zone: "Etc/GMT+12", from: "2026-12-13T10:10:00Z", seenAt: "2026-12-13T10:10:00Z" },
    ]);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-10T00:00:00.000Z";
    const late = Date.parse("2026-12-14T10:30:00Z"); // 22:30 Dec 13 at UTC-12
    expect(travelSlots(chargeTravelHolds(s, late))).toEqual(PAIR13);
    expect(dueToday(s, late).map(r => r.slot)).toEqual([]);
    expect(outstanding(s, late).map(r => r.slot)).toEqual([]);
    expect(candidateSlots(s, "shower", late)).toEqual([]);
    expect(candidateSlots(s, "teeth", late)).toEqual([]);
  });

  // Review r3 (Descartes M, Erdos L4): pruning the zone history to a year can rebuild an old
  // window that was never granted (or one with another start). Nothing that old is settled.
  test("pruned zone history plus a restart doesn't charge a year-old travel day", () => {
    const zones: ZoneChange[] = [
      { zone: "America/Vancouver", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-09T20:00:00Z" },
      { zone: "Asia/Tokyo", from: "2026-12-10T00:00:00Z", seenAt: "2026-12-12T00:00:00Z" },
      { zone: "Europe/London", from: "2026-12-12T12:00:00Z", seenAt: "2028-01-20T00:00:00Z" },
    ];
    setZoneHistory(zones);
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-05T00:00:00.000Z";
    // The Tokyo trip ends and is settled (its held pair charged) by the first read after it.
    const first = chargeTravelHolds(s, Date.parse("2026-12-11T01:00:00Z"));
    expect(first.map(d => d.travelSlot).sort()).toEqual(["2026-12-08/night-teeth", "2026-12-08/shower", "2026-12-09/morning-teeth"]);
    // A year on, noteDeviceZone keeps only London; the history now reads as one Vancouver -> London
    // shift with no earlier grant. A restart rebuilds the windows from that.
    const later = JSON.parse(JSON.stringify(s));
    later.zones = [zones[2]];
    setZoneHistory(later.zones);
    expect(chargeTravelHolds(later, Date.parse("2028-01-20T00:00:00Z"))).toEqual([]);
    expect(later.debts).toEqual(first);
  });

  test("a photo sent before the window ended still pays a held slot when it is checked after (L3)", () => {
    const s = owing();
    const sent = Date.parse("2026-12-04T03:20:00Z");
    const checked = Date.parse("2026-12-04T03:30:00Z");
    expect(candidateSlots(s, "shower", checked, sent)[0]).toBe(SHOWER);
    expect(candidateSlots(s, "shower", checked)).not.toContain(SHOWER);
  });

  test("a late proof closes a charged travel debt only when it was sent before the end", () => {
    const s = owing();
    chargeTravelHolds(s, AFTER);
    const end = Date.parse("2026-12-04T03:24:18.508Z");
    expect(settleLateProof(s, SHOWER, end, AFTER)).toBeUndefined(); // sent at the end: too late
    expect(s.debts.filter((d) => d.source === "travel" && d.status === "open").length).toBe(2);
    expect(settleLateProof(s, SHOWER, end - 1, AFTER)?.status).toBe("justified");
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
        ["2026-12-01/night-teeth", "2026-12-01/shower", `${TODAY}/shower`, `${TODAY}/night-teeth`, `${TODAY}/morning-teeth`, `${TODAY}/morning-weight`, `${TODAY}/morning-creatine`],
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
      ["2026-12-03/shower", "2026-12-03/night-teeth", "2026-12-04/morning-teeth", "2026-12-04/morning-weight", "2026-12-04/morning-creatine"],
    );
  });

  const v1 = async (zone?: string) => {
    const headers: Record<string, string> = { authorization: "Bearer phone" };
    if (zone) headers["x-device-time-zone"] = zone;
    const request = new Request("http://localhost/hygiene/api/v1/status", { headers });
    return (await (await handleHygieneApi(request, new URL(request.url)))!.json()) as any;
  };
  const withPhone = async (fn: () => Promise<void>) => {
    setAuthenticator(async (token) => (token === "phone" ? { id: "phone-1", name: "iphone", role: "phone" } : null));
    try {
      await fn();
    } finally {
      setAuthenticator();
    }
  };

  // Live, Dec 1's shower and night teeth were ruled skipped; liveState() leaves them owed to show the charge.
  test("a status read after the travel day charges the held Dec 1 photos once, and it survives a restart", async () => {
    await withPhone(async () => {
      clock = Date.parse("2026-12-03T15:16:00Z");
      expect((await v1()).open_debts).toEqual([]);
      clock = Date.parse("2026-12-04T04:00:00Z");
      const after = await v1();
      const travel = after.open_debts.filter((d: { source: string }) => d.source === "travel");
      expect(travel.map((d: { id: string }) => d.id).sort()).toEqual(["2026-12-03-travel-1", "2026-12-03-travel-2"]);
      resetGateCache();
      clock += 3_600_000;
      await v1();
      const s = await stored();
      expect(s.debts.filter((d: { source?: string }) => d.source === "travel").map((d: { travelSlot: string }) => d.travelSlot).sort()).toEqual([
        "2026-12-01/night-teeth",
        "2026-12-01/shower",
      ]);
      expect(after.outstanding.map((r: { slot: string }) => r.slot)).not.toContain("2026-12-01/shower");
    });
  });

  test("end to end: the phone flips its zone while last night's photos lock; they become a debt at the end", async () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.filled["2026-12-14/morning-teeth"] = "2026-12-14T14:00:00.000Z";
    s.zones = [{ zone: "America/Vancouver", from: "2026-11-03T14:47:15.067Z", seenAt: "2026-12-14T15:00:00.000Z" }];
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    clock = Date.parse("2026-12-14T15:00:00Z");
    await recordTravelActivation(); // the gate's startup, before the flip
    await withPhone(async () => {
      clock = Date.parse("2026-12-14T15:45:00Z"); // 07:45 PST: Dec 13's photos lock
      const locked = await v1("America/Vancouver");
      expect(locked.state).toBe("armed");
      expect(locked.outstanding.map((r: { slot: string }) => r.slot)).toEqual(
        ["2026-12-13/shower", "2026-12-13/night-teeth"],
      );
      clock = Date.parse("2026-12-14T16:00:00Z");
      const flipped = await v1("Asia/Tokyo");
      expect(flipped.state).toBe("clear");
      expect(flipped.travel_day_until).toBe("2026-12-15T16:00:00.000Z");
      clock = Date.parse("2026-12-15T16:01:00Z");
      const ended = await v1("Asia/Tokyo");
      const slots = (await stored()).debts.filter((d: { source?: string }) => d.source === "travel").map((d: { travelSlot: string }) => d.travelSlot);
      // Exactly Dec 13's pair: Dec 14's was still morning on the departure clock.
      expect(slots.sort()).toEqual(["2026-12-13/night-teeth", "2026-12-13/shower"]);
      expect(ended.open_debts.length).toBe(slots.length);
    });
  });

  // Review M1 (Anscombe) / H3 (Helmholtz): a long eastward trip. London, last report 00:30Z Dec 10;
  // Tokyo reported 48 h later. Dec 9's night is held to 00:30Z Dec 13 = 09:30 JST Dec 13, well past
  // the three days the old list looked back from Tokyo's date.
  test("long eastward trip: a shower in the window's last hours pays the held one, not tonight's", async () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.zones = [
      { zone: "Europe/London", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-10T00:30:00Z" },
      { zone: "Asia/Tokyo", from: "2026-12-12T00:30:00Z", seenAt: "2026-12-12T00:30:00Z" },
    ];
    s.travelChargeFrom = "2026-12-01T00:00:00.000Z";
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    clock = Date.parse("2026-12-12T23:30:00Z"); // 08:30 JST Dec 13, inside the window
    expect(gateStatus().dueToday.map((r) => r.slot)).toContain("2026-12-09/shower");
    verdicts.push({ kind: "shower", confidence: 0.95, reason: "wet hair, running shower" } as Verdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("late-shower") }, { kind: "shower", slot: () => true });
    expect(r.slot).toBe("2026-12-09/shower");
    clock = Date.parse("2026-12-13T01:00:00Z");
    await withPhone(async () => void (await v1()));
    const charged = (await stored()).debts.filter((d: { source?: string }) => d.source === "travel").map((d: { travelSlot: string }) => d.travelSlot);
    expect(charged.sort()).toEqual([
      "2026-12-09/night-teeth", "2026-12-10/morning-teeth", "2026-12-10/night-teeth", "2026-12-10/shower",
      "2026-12-11/morning-teeth", "2026-12-11/night-teeth", "2026-12-11/shower",
    ]); // The approved backdated-arm rule holds the silent interval's new obligations too.
  });

  // Review M (Helmholtz): the local status (and the status MCP tool, which reads it) settles first.
  test("the local GET /hygiene/status, as the first and only reader after the window, shows the travel debts", async () => {
    clock = Date.parse("2026-12-04T04:00:00Z");
    resetGateCache();
    const reply = await handleHygieneRoute(new Request("http://127.0.0.1:3456/hygiene/status"), new URL("http://127.0.0.1:3456/hygiene/status"));
    const body = (await reply!.json()) as { openDebts: Array<{ source: string }> };
    expect(body.openDebts.filter((d) => d.source === "travel").length).toBe(2);
  });

  test("a read after the window writes the settlement even when nothing is charged", async () => {
    const s = liveState();
    // Live: Dec 1's shower and night teeth were excused during the flight. Here one is paid, one skipped.
    s.filled["2026-12-01/shower"] = "2026-12-02T06:00:00.000Z";
    s.skips = [{ day: "2026-12-01", item: "night-teeth", at: "2026-12-02T06:00:00.000Z", by: "Bubble", reason: "travel" }];
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    clock = Date.parse("2026-12-04T04:00:00Z");
    await handleHygieneRoute(new Request("http://127.0.0.1:3456/hygiene/status"), new URL("http://127.0.0.1:3456/hygiene/status"));
    const settled = (await stored()).travelSettled as Array<{ slot: string; outcome: string; why: string }>;
    expect(settled.map(({ slot, outcome, why }) => ({ slot, outcome, why })).sort((a, b) => a.slot.localeCompare(b.slot))).toEqual([
      { slot: "2026-12-01/night-teeth", outcome: "exempt", why: "skipped" },
      { slot: "2026-12-01/shower", outcome: "exempt", why: "sent" },
    ]);
    expect((await stored()).debts.filter((d: Debt) => d.source === "travel")).toEqual([]);
  });

  // Review M (Helmholtz) / L5 (Anscombe): an Emergency tap at 23:55 reported at 00:05 covers the
  // shower that turned overdue at midnight; a travel day that then holds it must not bill it again.
  test("a shield debt's dated slots cover a held photo even across the midnight between tap and report", async () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-01T00:00:00.000Z";
    s.zones = [{ zone: "America/Vancouver", from: "2026-11-03T14:47:15.067Z", seenAt: "2026-12-21T06:00:00.000Z" }];
    Object.assign(s.filled, {
      "2026-12-19/shower": "2026-12-20T03:00:00.000Z",
      "2026-12-19/night-teeth": "2026-12-20T05:00:00.000Z",
      "2026-12-20/morning-teeth": "2026-12-20T14:00:00.000Z",
    });
    s.debts = [
      { id: "2026-12-18-1", at: "2026-12-18T20:00:00.000Z", skipped: ["x"], status: "penance", penance: { description: "ten push-ups", setAt: "2026-12-18T21:00:00.000Z" } } as Debt,
    ];
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    // BC keeps UTC-7 all year.
    clock = Date.parse("2026-12-21T07:05:00Z"); // 00:05 Dec 21
    const r = await shieldBypass({ minutes: 15, source: "cairn-shield", at: "2026-12-21T06:55:00.000Z" }); // 23:55 Dec 20
    expect(r.ok && r.debt_id).toBeTruthy();
    const after = await stored();
    const shield = after.debts.find((d: Debt) => d.id === (r.ok ? r.debt_id : ""));
    expect(shield.slots).toEqual(["penance/2026-12-18-1", "2026-12-20/shower", "2026-12-20/night-teeth"]);
    expect(shield.slotCoverage).toEqual([
      { slot: "penance/2026-12-18-1", at: "2026-12-21T06:55:00.000Z", source: "tap" },
      { slot: "2026-12-20/shower", at: "2026-12-21T07:05:00.000Z", source: "report" },
      { slot: "2026-12-20/night-teeth", at: "2026-12-21T07:05:00.000Z", source: "report" },
      { slot: "penance/2026-12-18-1", at: "2026-12-21T07:05:00.000Z", source: "report" },
    ]);
    // Then a flip to Tokyo, reported from 00:30, holds Dec 20's pair.
    clock = Date.parse("2026-12-21T07:10:00Z");
    await noteDeviceZone("America/Vancouver");
    clock = Date.parse("2026-12-21T07:30:00Z");
    await noteDeviceZone("Asia/Tokyo");
    Object.assign(after, await stored());
    expect(heldSlots(after, Date.parse("2026-12-21T08:00:00Z")).sort()).toEqual(["2026-12-20/night-teeth", "2026-12-20/shower"]);
    // After the travel day (ends 07:30Z Dec 22): covered by the tap, not charged again. The item keys
    // alone, read at the tap's 23:55, would name Dec 19's pair instead.
    const end = Date.parse("2026-12-22T07:31:00Z");
    expect(inTransit(end)).toBe(false);
    expect(chargeTravelHolds(after, end)).toEqual([]);
    expect(after.travelSettled.map((x: { why: string }) => x.why)).toEqual([`covered by debt ${shield.id}`, `covered by debt ${shield.id}`]);
  });

  // ---- Round 4 (review r3: Erdos, Descartes) ----

  const statusGet = async () => {
    const url = new URL("http://127.0.0.1:3456/hygiene/status");
    return (await (await handleHygieneRoute(new Request(url), url))!.json()) as any;
  };
  const post = async (path: string, body: unknown) => {
    const url = new URL(`http://127.0.0.1:3456${path}`);
    const request = new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return (await handleHygieneRoute(request, url))!;
  };
  const travelDebts = async () => ((await stored()).debts as Debt[]).filter((d) => d.source === "travel");
  const showerVerdict = { kind: "shower", confidence: 0.95, reason: "wet hair, running shower" } as Verdict;
  // Live window: ends 2026-12-04T03:24:18.508Z. Alex sends at 03:20Z; the phone queues it.
  const END = Date.parse("2026-12-04T03:24:18.508Z");
  const SENT = Date.parse("2026-12-04T03:20:00Z");

  // Fix 1 (Erdos M1 = Descartes H1): a photo sent before the end but delivered after the first
  // settling read closes the travel debt it pays, in the same write. Both orders end the same.
  for (const order of ["settled first", "proof first"] as const)
    test(`a held shower sent before the end and delivered after: credited, no open debt (${order})`, async () => {
      if (order === "settled first") {
        clock = END + 60_000;
        expect((await statusGet()).openDebts.filter((d: Debt) => d.source === "travel").length).toBe(2);
      }
      clock = END + 6 * 60_000;
      verdicts.push(showerVerdict);
      const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from(`late-${order}`) }, { kind: "shower", slot: () => true }, SENT);
      expect(r.slot).toBe("2026-12-01/shower");
      resetGateCache(); // a restart
      clock = END + 3_600_000;
      const status = await statusGet();
      const s = await stored();
      expect(s.filled["2026-12-01/shower"]).toBeTruthy();
      const shower = (await travelDebts()).filter((d) => d.travelSlot === "2026-12-01/shower");
      expect(shower.map(d => d.status)).toEqual(["justified"]);
      const open = (await travelDebts()).filter((d) => d.status === "open" || d.status === "penance");
      expect(open.map((d) => d.travelSlot)).toEqual(["2026-12-01/night-teeth"]);
      expect(status.openDebts.map((d: Debt) => d.id)).toEqual(open.map((d) => d.id));
      const settled = (s.travelSettled as Array<{ slot: string; outcome: string }>).filter((x) => x.slot === "2026-12-01/shower");
      expect(settled.map((x) => x.outcome)).toEqual(["charged"]);
      expect((settled[0] as any).resolution.kind).toBe("paid-late");
    });

  test("a late-delivered proof also retires a penance already ruled on its travel debt", async () => {
    clock = END + 60_000;
    await statusGet();
    const debt = (await travelDebts()).find((d) => d.travelSlot === "2026-12-01/shower")!;
    clock = END + 2 * 60_000;
    expect((await resolveDebt(debt.id, { verdict: "unjustified", reason: "test", penance: "ten push-ups" })).status).toBe(200);
    clock = END + 6 * 60_000;
    setGateDeps({ now: () => clock, wake: async () => "sent", classify: async () => showerVerdict, dhash: async () => null, stripGps: async image => image, captureTime: async () => SENT - 60_000 });
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("late-ruled") }, { kind: "shower", slot: () => true }, SENT);
    expect(r.slot).toBe("2026-12-01/shower");
    resetGateCache();
    const after = (await travelDebts()).find((d) => d.id === debt.id)!;
    expect(((await stored()).travelSettled as any[]).find(r => r.debtId === debt.id).outcome).toBe("charged");
    expect(after.status).toBe("justified");
    expect(after.penance).toBeUndefined();
    expect((await statusGet()).openDebts.map((d: Debt) => d.id)).not.toContain(debt.id);
  });

  test("a proof sent after the end still pays nothing late, and the debt stays", async () => {
    clock = END + 60_000;
    await statusGet();
    clock = END + 6 * 60_000;
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("after-end") }, { kind: "shower", slot: () => true }, END + 2 * 60_000);
    expect(r.slot).not.toBe("2026-12-01/shower");
    expect((await travelDebts()).filter((d) => d.status === "open").length).toBe(2);
  });

  // Fix 2 (Descartes H2 = Erdos L3): one arm for a held slot. Tokyo -> Vancouver, last Tokyo report
  // Dec 13 23:00Z, flip 23:30Z: Dec 13's pair is held, armed at midnight Tokyo (Dec 13 15:00Z). A
  // shower suspension Dec 14 06:55-07:05Z (repaired) came after it armed: it stays payable.
  test("a held shower repaired after a short suspension can be paid in the window, and then owes nothing", async () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-01T00:00:00.000Z";
    s.zones = [
      { zone: "Asia/Tokyo", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-13T23:00:00Z" },
      { zone: "America/Vancouver", from: "2026-12-13T23:30:00Z", seenAt: "2026-12-13T23:30:00Z" },
    ];
    s.suspensions = [
      { item: "shower", at: "2026-12-14T06:55:00.000Z", resolvedAt: "2026-12-14T07:05:00.000Z", debtId: "x", fixRef: { kind: "q", id: "x" } } as any,
    ];
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    clock = Date.parse("2026-12-14T10:00:00Z"); // 03:00 Dec 14 Vancouver, inside the window
    expect(gateStatus().dueToday.map((r) => r.slot)).toContain("2026-12-13/shower");
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("repaired") }, { kind: "shower", slot: () => true });
    expect(r.slot).toBe("2026-12-13/shower");
    clock = Date.parse("2026-12-15T00:00:00Z"); // after the window (ends 23:30Z Dec 14)
    await statusGet();
    expect((await travelDebts()).map((d) => d.travelSlot)).toEqual(["2026-12-13/night-teeth", "2026-12-14/morning-teeth"]);
  });

  // Fix 3 (Descartes M): an unskip after expiry can't turn a skipped-at-expiry photo into a debt.
  for (const order of ["unskip first", "status first"] as const)
    test(`a held photo skipped in the window and unskipped after it settles exempt (${order})`, async () => {
      expect((await post("/hygiene/skip", { target: "2026-12-01/shower", by: "Bubble", reason: "travel" })).status).toBe(200);
      clock = Date.parse("2026-12-04T04:00:00Z");
      if (order === "status first") await statusGet();
      expect((await post("/hygiene/unskip", { target: "2026-12-01/shower", by: "Bubble" })).status).toBe(200);
      resetGateCache();
      clock += 60_000;
      await statusGet();
      expect((await travelDebts()).map((d) => d.travelSlot)).toEqual(["2026-12-01/night-teeth"]);
      const settled = ((await stored()).travelSettled as Array<{ slot: string; outcome: string; why?: string }>).find((x) => x.slot === "2026-12-01/shower");
      expect(settled).toMatchObject({ outcome: "exempt", why: "skipped" });
    });

  for (const order of ["unskip first", "proof first"] as const)
    test(`settled skipped shower cannot consume tonight's queued proof (${order})`, async () => {
      expect((await post("/hygiene/skip", { target: "2026-12-01/shower", by: "Bubble", reason: "travel" })).status).toBe(200);
      clock = END + 6 * 60_000;
      if (order === "unskip first")
        expect((await post("/hygiene/unskip", { target: "2026-12-01/shower", by: "Bubble" })).status).toBe(200);
      verdicts.push(showerVerdict);
      const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from(`skip-queued-${order}`) }, { kind: "shower", slot: () => true }, SENT);
      expect(r.slot).toBe("2026-12-03/shower");
      if (order === "proof first")
        expect((await post("/hygiene/unskip", { target: "2026-12-01/shower", by: "Bubble" })).status).toBe(200);
      resetGateCache();
      const saved = await stored();
      expect(saved.filled["2026-12-01/shower"]).toBeUndefined();
      expect(saved.travelSettled.filter((x: any) => x.slot === "2026-12-01/shower").map((x: any) => [x.outcome, x.why])).toEqual([["exempt", "skipped"]]);
      clock = TOMORROW_0501;
      expect((await statusGet()).outstanding.map((r: any) => r.slot).sort()).toEqual([
        "2026-12-03/night-teeth", "2026-12-04/morning-creatine", "2026-12-04/morning-teeth", "2026-12-04/morning-weight",
      ]);
    });

  test("an exemption at expiry excludes even a photo sent before the skip began", async () => {
    clock = END - 60_000;
    expect((await post("/hygiene/skip", { target: "2026-12-01/shower", by: "Bubble", reason: "travel" })).status).toBe(200);
    clock = END + 60_000;
    expect((await post("/hygiene/unskip", { target: "2026-12-01/shower", by: "Bubble" })).status).toBe(200);
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("pre-skip-photo") }, { kind: "shower", slot: () => true }, SENT);
    expect(r.slot).toBe("2026-12-03/shower");
  });

  test("skip intervals select tonight when an in-window unskip precedes queued delivery", async () => {
    expect((await post("/hygiene/skip", { target: "2026-12-01/shower", by: "Bubble", reason: "travel" })).status).toBe(200);
    clock = END - 120_000;
    expect((await post("/hygiene/unskip", { target: "2026-12-01/shower", by: "Bubble" })).status).toBe(200);
    clock = END - 60_000;
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("in-window-unskip") }, { kind: "shower", slot: () => true }, SENT);
    expect(r.slot).toBe("2026-12-03/shower");
  });

  for (const provided of [true, false])
    test(`proof receipt precedes a blocked writer crossing ${provided ? "three-hour" : "expiry"} bound`, async () => {
      let entered!: () => void;
      let unblock!: () => void;
      const started = new Promise<void>(r => { entered = r; });
      const blocked = new Promise<void>(r => { unblock = r; });
      let calls = 0;
      setGateDeps({ now: () => clock, wake: async () => "sent", dhash: async () => null, captureTime: async () => null, stripGps: async image => image, classify: async () => {
        if (++calls === 1) { entered(); await blocked; return { kind: "none", confidence: 0.9, reason: "not proof" }; }
        return showerVerdict;
      } });
      clock = provided ? SENT + 3 * 3_600_000 - 2000 : END - 500;
      const first = submitProof({ mediaType: "image/jpeg", bytes: Buffer.from(`blocking-${provided}`) }, { kind: "shower", slot: () => true });
      await started;
      const pending = submitProof({ mediaType: "image/jpeg", bytes: Buffer.from(`queued-${provided}`) }, { kind: "shower", slot: () => true }, provided ? SENT : undefined);
      clock += 5000;
      unblock();
      await first;
      expect((await pending).slot).toBe("2026-12-01/shower");
    });

  test("ordinary yesterday alias respects the held shower skip at send", async () => {
    const s = emptyState("2026-10-01T00:00:00Z");
    s.travelChargeFrom = "2026-12-01T00:00:00Z";
    s.zones = [
      { zone: "America/Vancouver", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-03T16:00:00Z" },
      { zone: "America/Halifax", from: "2026-12-03T16:15:00Z", seenAt: "2026-12-03T16:15:00Z" },
    ];
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s)); resetGateCache();
    clock = Date.parse("2026-12-03T16:16:00Z");
    expect((await post("/hygiene/skip", { target: "2026-12-02/shower", by: "Bubble", reason: "travel" })).status).toBe(200);
    expect((await stored()).travelWindows).toHaveLength(1);
    const sent = Date.parse("2026-12-03T20:00:00Z");
    clock = sent + 60_000;
    expect((await post("/hygiene/unskip", { target: "2026-12-02/shower", by: "Bubble" })).status).toBe(200);
    clock += 60_000; verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("same-day-alias") }, { kind: "shower", slot: () => true }, sent);
    expect(r.slot).toBe("2026-12-03/shower");
    expect((await stored()).filled["2026-12-02/shower"]).toBeUndefined();
  });

  test("chat receipt survives waiting for the authority lock across expiry", async () => {
    clock = END - 500;
    const holder = Bun.spawn(["nice", "python3", "-c", "import fcntl,sys; f=open(sys.argv[1],'a'); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.read(1)", `${process.env.HYGIENE_GATE_STATE}.lock`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    await holder.stdout.getReader().read();
    verdicts.push(showerVerdict);
    const pending = gateRequest(request([user("chat-across-expiry")]));
    await Bun.sleep(50);
    clock = END + 500;
    holder.stdin.write("x"); holder.stdin.end(); await holder.exited;
    await pending;
    const image = (await stored()).images.find((r: any) => r.source.thread === THREAD);
    expect(image.slot).toBe("2026-12-01/shower");
  });

  for (const boundary of ["expiry", "three hours"]) test(`follower proof uses first authority ingress across ${boundary}`, async () => {
    const oldRemote = process.env.HYGIENE_GATE_REMOTE;
    setAuthenticator(async () => ({ id: "phone-1", name: "iphone", role: "phone" }));
    clock = boundary === "expiry" ? END - 500 : SENT + 3 * 3600_000 - 500;
    const authority = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async req => {
      // Transport/buffering consumed time before reaching the authority. A client cannot
      // extend the allowance with an untrusted receipt header.
      delete process.env.HYGIENE_GATE_REMOTE; clock += 1000;
      return (await handleHygieneApi(req, new URL(req.url)))!;
    } });
    process.env.HYGIENE_GATE_REMOTE = String(authority.url);
    verdicts.push(showerVerdict);
    try {
      const req = new Request("http://localhost/hygiene/api/v1/proofs", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer phone", "x-proof-received-at": new Date(END - 1000).toISOString() }, body: JSON.stringify({ kind: "shower", image: photo(`follower-${boundary}`), ...(boundary === "three hours" ? { sent_at: new Date(SENT).toISOString() } : {}) }) });
      const response = (await handleHygieneApi(req, new URL(req.url)))!;
      expect(response.status).toBe(200);
      expect(((await response.json()) as any).slot).toBe("2026-12-03/shower");
      expect((await stored()).filled["2026-12-01/shower"]).toBeUndefined();
    } finally {
      authority.stop(true); setAuthenticator();
      if (oldRemote === undefined) delete process.env.HYGIENE_GATE_REMOTE; else process.env.HYGIENE_GATE_REMOTE = oldRemote;
    }
  });

  test("capture after claimed send cannot retire a travel penance", async () => {
    clock = END + 60_000;
    await statusGet();
    const debt = (await travelDebts()).find(d => d.travelSlot === "2026-12-01/shower")!;
    await resolveDebt(debt.id, { verdict: "unjustified", reason: "test", penance: "ten push-ups" });
    clock = Date.parse("2026-12-04T04:00:00Z");
    setGateDeps({ now: () => clock, wake: async () => "sent", classify: async () => showerVerdict, dhash: async () => null, stripGps: async image => image, captureTime: async () => Date.parse("2026-12-04T03:50:00Z") });
    verdicts.push(showerVerdict);
    const r = await submitProof({ mediaType: "image/jpeg", bytes: Buffer.from("contradictory-capture") }, { kind: "shower", slot: () => true }, SENT);
    expect(r.slot).not.toBe("2026-12-01/shower");
    expect((await travelDebts()).find(d => d.id === debt.id)!.status).toBe("penance");
  });

  // Fix 4 (Descartes M): activation is written to disk by the authority's startup, and set in memory
  // only then. A read-only load (plate-activity's loadState) sets nothing, so a restart can't move it.
  test("activation written at startup before the end, then a restart: the travel day is still governed", async () => {
    const s = liveState();
    delete s.travelChargeFrom;
    await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
    resetGateCache();
    clock = Date.parse("2026-12-03T15:16:00Z");
    // A read-only load writes nothing and sets nothing in memory.
    expect(loadState().travelChargeFrom).toBeUndefined();
    expect((await stored()).travelChargeFrom).toBeUndefined();
    await startWakeRetries(60_000)(); // actual startup hook, drained before checking disk
    expect((await stored()).travelChargeFrom).toBe("2026-12-03T15:16:00.000Z");
    expect(loadState().travelChargeFrom).toBe("2026-12-03T15:16:00.000Z");
    resetGateCache(); // a restart before any status read or chat turn
    clock = Date.parse("2026-12-04T04:00:00Z");
    await recordTravelActivation(); // the restart's own startup keeps the first instant
    await statusGet();
    expect((await stored()).travelChargeFrom).toBe("2026-12-03T15:16:00.000Z");
    expect((await travelDebts()).map((d) => d.travelSlot).sort()).toEqual(["2026-12-01/night-teeth", "2026-12-01/shower"]);
  });

  // Copernicus M (review, Dec 3): a landing report backdates its travel day over the flight. An
  // Emergency tap made before that report, while a penance locked, must keep its charge.
  describe("Emergency taps around a landing report", () => {
    const TAP = "2026-12-03T03:20:00.000Z"; // before the 03:24:18Z landing report, inside the backdated window
    const tapState = (zones: ZoneChange[]) => {
      const s = liveState();
      s.zones = zones;
      const at = "2026-12-02T00:41:16.773Z";
      s.skips = [
        { day: "2026-12-01", item: "shower", at, by: "Bubble", reason: "travel" },
        { day: "2026-12-01", item: "night-teeth", at, by: "Bubble", reason: "travel" },
        { day: "2026-12-02", item: "morning-weight", at, by: "Bubble", reason: "travel" },
        { day: "2026-12-02", item: "morning-creatine", at, by: "Bubble", reason: "travel" },
        { day: "2026-12-03", item: "morning-weight", at, by: "Bubble", reason: "travel" },
        { day: "2026-12-03", item: "morning-creatine", at, by: "Bubble", reason: "travel" },
      ];
      s.filled["2026-12-02/night-teeth"] = "2026-12-02T15:00:00.000Z";
      s.filled["2026-12-03/morning-teeth"] = "2026-12-02T22:00:00.000Z";
      s.debts = [
        {
          id: "2026-12-01-1",
          at: "2026-12-01T10:00:00.000Z",
          skipped: ["shower"],
          status: "penance",
          penance: { description: "ten push-ups", setAt: "2026-12-01T11:00:00.000Z" },
        } as Debt,
      ];
      return s;
    };
    const BEFORE_LANDING = LIVE_ZONES.slice(0, -1);
    const tap = async (at: string) => shieldBypass({ minutes: 15, source: "cairn-shield", at });

    test("reported before the landing report: charged", async () => {
      await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(tapState(BEFORE_LANDING)));
      resetGateCache();
      clock = Date.parse("2026-12-03T03:22:00Z");
      const r = await tap(TAP);
      expect(r.ok && r.debt_id).toBeTruthy();
    });

    test("reported after the landing report backdated the travel day over it: still charged", async () => {
      await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(tapState(LIVE_ZONES)));
      resetGateCache();
      clock = Date.parse("2026-12-03T03:30:00Z");
      expect(gateStatus().state).toBe("clear");
      const r = await tap(TAP);
      expect(r.ok && r.debt_id).toBeTruthy();
    });

    test("a tap really made after the landing report, while nothing locks: free", async () => {
      await writeFile(process.env.HYGIENE_GATE_STATE!, JSON.stringify(tapState(LIVE_ZONES)));
      resetGateCache();
      clock = Date.parse("2026-12-03T03:30:00Z");
      const r = await tap("2026-12-03T03:28:00.000Z");
      expect(r.ok).toBe(true);
      expect(r.ok && r.debt_id).toBeNull();
    });
  });
});
