/**
 * dhg3 M2: `nextBoundary`, a closed list (design-r5 §4.2.1, F6, E-L1, T-L4).
 * - B-1 ... B-11: one row per kind, its boundary 5 s after the check (a permit is refused
 *   `boundary`), and 30 s after it (granted);
 * - B-edge: the boundary minus 1 ms is clear and the boundary arms; adjacent kinds 1 ms apart;
 * - B-source: every time comparison reachable from `armed` has a kind in SITES;
 * - B-oracle: a sampled regression check (48 h at 1 s steps); it proves nothing complete;
 * - B-unbounded: an unparsable value makes the boundary unbounded.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateGym, FRESH_READ_MS, gymOutstanding, type GymState } from "../src/gym";
import { addDays, emptyState, withZones, zonedTime, type GateState } from "../src/hygiene";
import { boundaryValues, nextBoundary, type BoundaryKind } from "../src/hygiene-boundary";
import { testOnlyRunInternals } from "../src/hygiene-gate";
import { PERMIT_MS } from "../src/hygiene-permits";
import { timeSites } from "./fixtures/time-sites";

const DAY = "2026-10-08";
const at = (time: string, day = DAY) => {
  const [h, m, s = 0] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m) + s * 1000;
};
const iso = (ms: number) => new Date(ms).toISOString();
const MORNING = `${DAY}/morning-teeth`;

// Enforced from 04:00 (not 05:00), so the start date never doubles as the morning boundary.
const base = (): GateState => emptyState(iso(at("04:00")));
/** This morning's teeth photo is in: nothing locks until tonight's midnight. */
const filled = (): GateState => ({ ...base(), filled: { [MORNING]: iso(at("05:10")) } });
const boundary = (state: GateState, now: number) => withZones(state.zones, () => nextBoundary(state, now));
const isArmed = (state: GateState, now: number) => withZones(state.zones, () => testOnlyRunInternals.armed(state, now));
/** What the permit route decides from the boundary (§4.2): refused inside G. */
const permitted = (state: GateState, now: number) => {
  const b = boundary(state, now);
  return b !== null && b >= now + PERMIT_MS;
};

/**
 * One row per kind: `make(now, b)` builds a state whose `kind` boundary is `b`. `arms`: the
 * gate is clear just before `b` and armed at `b` (the other kinds only ever unlock, or may not
 * change `armed`; they are in the list to stay conservative).
 */
type Row = { id: string; kind: BoundaryKind; now: number; make: (now: number, b: number) => GateState; arms: boolean };
const ROWS: Row[] = [
  { id: "B-1", kind: "midnight", now: at("23:30"), arms: true, make: () => filled() },
  { id: "B-2", kind: "morning", now: at("04:30"), arms: true, make: () => base() },
  { id: "B-3", kind: "start", now: at("10:00"), arms: false, make: (_, b) => ({ ...filled(), weighInStartsAt: iso(b) }) },
  { id: "B-4", kind: "delay", now: at("05:30"), arms: true, make: (_, b) => ({ ...base(), delay: { count: 1, until: iso(b), day: DAY, history: [] } }) },
  { id: "B-5", kind: "bypass", now: at("05:30"), arms: true, make: (_, b) => ({ ...base(), bypass: { count: 1, until: iso(b), history: [] } }) },
  { id: "B-6", kind: "stop", now: at("05:30"), arms: false, make: (_, b) => ({ ...base(), cancellations: { "morning-teeth": { at: iso(b), reason: "x" } } }) },
  {
    id: "B-7",
    kind: "move",
    now: at("06:00"),
    arms: true,
    make: (now, b) => ({ ...base(), moves: [{ slot: MORNING, from: iso(at("05:00")), to: iso(b), by: "bubble", at: iso(now - 60_000), deadline: iso(at("23:59")) }] }),
  },
  {
    id: "B-8",
    kind: "lapse",
    now: at("21:00"),
    arms: false,
    make: (now) => ({ ...base(), moves: [{ slot: MORNING, from: iso(at("05:00")), to: iso(at("20:00")), by: "bubble", at: iso(at("06:00")), deadline: iso(now) }] }),
  },
  {
    id: "B-9",
    kind: "gym",
    now: at("10:00"),
    arms: false,
    make: (now, b) => ({ ...filled(), gym: { plans: [{ id: `${DAY}-1`, start: iso(b), graceMin: 30, status: "planned", createdAt: iso(now - 86_400_000), log: [] }], sessions: [], checkins: [], syncedAt: iso(now) } as never }),
  },
  { id: "B-10", kind: "gym-fresh", now: at("10:00"), arms: false, make: (_, b) => ({ ...filled(), gym: { plans: [], sessions: [], checkins: [], syncedAt: iso(b - FRESH_READ_MS) } as never }) },
  { id: "B-11", kind: "zone", now: at("10:00"), arms: false, make: (_, b) => ({ ...filled(), zones: [{ zone: "America/Vancouver", from: iso(b) }] }) },
];
// B-8 sets its deadline in `make` from the row's own offset.
const lapseRow = (now: number, b: number): GateState => ({ ...base(), moves: [{ slot: MORNING, from: iso(at("05:00")), to: iso(at("20:00")), by: "bubble", at: iso(at("06:00")), deadline: iso(b) }] });
ROWS.find((r) => r.id === "B-8")!.make = lapseRow;

/** The kind's own boundary value for a row: the midnight and morning rows have fixed ones. */
const fixed = (row: Row): number | null => (row.kind === "midnight" ? zonedTime(addDays(DAY, 1), 0) : row.kind === "morning" ? at("05:00") : null);

describe("B-1 ... B-11: one row per kind", () => {
  for (const row of ROWS)
    test(`${row.id} (${row.kind}): 5 s ahead -> boundary; 30 s ahead -> permit`, () => {
      const near = fixed(row) ?? row.now + 5_000;
      const nearNow = fixed(row) === null ? row.now : near - 5_000;
      const s1 = row.make(nearNow, near);
      expect(boundaryValues(s1, nearNow).some((v) => v.kind === row.kind && v.at === near)).toBe(true);
      expect(boundary(s1, nearNow)).toBe(near);
      expect(permitted(s1, nearNow)).toBe(false);
      const farNow = fixed(row) === null ? row.now : near - 30_000;
      const far = fixed(row) ?? row.now + 30_000;
      const s2 = row.make(farNow, far);
      expect(boundary(s2, farNow)).toBe(far);
      expect(permitted(s2, farNow)).toBe(true);
    });
});

describe("B-edge: exact milliseconds", () => {
  for (const row of ROWS.filter((r) => r.arms))
    test(`${row.id} (${row.kind}): boundary - 1 ms is clear, the boundary arms, and the next boundary is later`, () => {
      const b = fixed(row) ?? row.now + 5_000;
      const state = row.make(b - 5_000, b);
      expect(isArmed(state, b - 1)).toBe(false);
      expect(isArmed(state, b)).toBe(true);
      expect(boundary(state, b - 1)).toBe(b);
      expect(boundary(state, b)).toBeGreaterThan(b);
    });

  test("adjacent kinds 1 ms apart: a bypass ending at b and a move to b + 1", () => {
    const b = at("06:00");
    const state: GateState = {
      ...base(),
      bypass: { count: 1, until: iso(b), history: [] },
      moves: [{ slot: MORNING, from: iso(at("05:00")), to: iso(b + 1), by: "bubble", at: iso(at("05:40")), deadline: iso(at("23:59")) }],
    };
    expect(boundary(state, b - 1)).toBe(b);
    expect(boundary(state, b)).toBe(b + 1);
    expect(isArmed(state, b)).toBe(false);
    expect(isArmed(state, b + 1)).toBe(true);
  });
});

// ---- B-source ----

/** Every comparison `timeSites()` finds, and its kind. `none`: not against the clock. */
const SITES: Record<string, BoundaryKind | "none"> = {
  "armedDuringSuspension: return !!state.suspensions?.some(s => s.item === item && arm >= Date.parse(s.at) &&": "none",
  "armedDuringSuspension: (!s.resolvedAt || arm < Date.parse(s.resolvedAt)));": "none",
  "bypassActive: state.bypass.until !== null && Date.parse(state.bypass.until) > now;": "bypass",
  "cancelledLate: return !!cancel && (ms(cancel.at) >= ms(plan.start) || startedBefore(plan, ms(cancel.at)));": "none",
  "candidateSlots: return minutes >= MORNING_MINUTE && open(slot.weight(day)) && takesPhoto(state, slot.weight(day), now)": "morning",
  "candidateSlots: return minutes >= MORNING_MINUTE && open(slot.creatine(day)) && takesPhoto(state, slot.creatine(day), now)": "morning",
  "candidateSlots: return minutes >= MORNING_MINUTE && open(slot.pantoprazole(day)) && takesPhoto(state, slot.pantoprazole(day), now)": "morning",
  "candidateSlots: if (minutes < MORNING_MINUTE || !open(slot.walk(day)) || !takesPhoto(state, slot.walk(day), now)) return [];": "morning",
  "chargeBrokenMoves: if (now < end || state.filled[name]) continue;": "lapse",
  'chargeBrokenMoves: (d) => d.source !== "move" && Date.parse(d.at) >= to && Date.parse(d.at) < end && (d.items ?? []).includes(item),': "none",
  "delayActive: Date.parse(state.delay.until) > now &&": "delay",
  "enforcedBarTravel: if (armMs(slotName) < Date.parse(state.startsAt)) return false;": "start",
  "enforcedBarTravel: return !!from && armMs(slotName) >= Date.parse(from);": "start",
  "evaluateGym: const warmUp = (x: GymSession) => (ms(x.end) - ms(x.start)) / MIN < s.minMinutes || x.sets < s.minSets;": "none",
  "evaluateGym: const inWindow = (iso: string) => ms(iso) >= opens && ms(iso) <= deadline;": "none",
  "evaluateGym: (c) => c.qualifies && !used.has(c.session.id) && inWindow(c.session.start) && ms(c.session.end) >= madeAt,": "none",
  'evaluateGym: .filter((c) => c.kind === "start" && atGym(gym, c) && inWindow(c.at) && ms(c.at) <= now)': "gym",
  "evaluateGym: const open = unfinished.find((c) => now < ms(c.at) + s.maxOpenMin * MIN);": "gym",
  "evaluateGym: if (now < failedAt || !(gym.syncedAt && ms(gym.syncedAt) >= failedAt)) {": "gym",
  "evaluateGym: ? ms(failed.end) < madeAt": "none",
  "evaluateGym: ms(c.session.start) >= opens &&": "none",
  "evaluateGym: ms(c.session.end) >= madeAt &&": "none",
  "evaluateGym: ms(c.session.start) <= now,": "gym",
  // Late make-up hold (main 979ef31): a Start's open hours, its `at`, and the hold's end.
  "evaluateGym: for (const c of unfinished) if (now < ms(c.at) + s.maxOpenMin * MIN) heldStarts.add(c.clientId);": "gym",
  'evaluateGym: const starts = gym.checkins.filter((c) => c.kind === "start" && !isPhoto(c) && ms(c.at) <= now).sort((a, b) => ms(b.at) - ms(a.at));': "gym",
  "evaluateGym: const newest = starts.find((c) => ms(c.at) >= opens);": "none",
  "evaluateGym: if (!newest || heldStarts.has(newest.clientId) || !atGym(gym, newest) || !(now < holdEnds(newest))) continue;": "gym",
  "gymOutstanding: if (!gym?.syncedAt || gym.syncError || now - ms(gym.syncedAt) > FRESH_READ_MS) return [];": "gym-fresh",
  // gymOutstanding's filter moved into missLocksNow (979ef31); its 24 h is missLocks's.
  "missLocksNow: return missLocks(r, now) && !inTransit(r.deadline) && !inTransit(r.failedAt ?? r.deadline) && (!pause || ms(r.plan.start) <= ms(pause.at));": "none",
  "inTransit: return transitWindows.some(([from, to]) => from < ms && ms < to);": "zone",
  "itemStopped: return (!!cancelled && Date.parse(cancelled.at) <= now) ||": "stop",
  "itemStopped: !!state.suspensions?.some(s => s.item === item && !s.resolvedAt && Date.parse(s.at) <= now);": "stop",
  "lastMove: return state.moves?.filter((m) => m.slot === slotName && Date.parse(m.at) <= asOf).at(-1);": "move",
  "matchPhotos: if (x.manual || ms(x.end) - ms(x.start) > s.maxOpenMin * MIN) return false;": "none",
  "matchPhotos: free.find((x) => ms(x.start) <= at && at <= ms(x.end)) ??": "none",
  "matchPhotos: free.find((x) => at < ms(x.start) && ms(x.start) - at <= PHOTO_SLACK_MS);": "none",
  "missLocks: export const missLocks = (r: PlanResult, now: number) => now < (r.failedAt ?? r.deadline) + LOCK_MAX_MS;": "gym",
  "moveLapsed: return !!move && !state.filled[name] && now >= moveDeadline(move);": "lapse",
  "movedAway: return to !== null && to > now;": "move",
  "outstanding: if (minutes >= MORNING_MINUTE && !delayActive(state, now)) {": "morning",
  "pauseAt: return gym?.pauses?.find((p) => ms(p.from) <= at && at < ms(p.to));": "gym",
  'readFix: if (c.distanceM <= s.gym.radiusM && accuracy <= s.maxAccuracyM) return "at";': "none",
  "sessionsAround: .filter((x) => ms(x.start) - PHOTO_SLACK_MS <= at && at <= ms(x.end));": "none",
  'startedBefore: return at >= ms(plan.start) || plan.log.some((e) => e.action === "move" && !!e.from && ms(e.at) >= ms(e.from) && ms(e.at) <= at);': "none",
  "zoneAt: if (entry.from > ms) break;": "zone",
};

test("B-source: every time comparison reachable from armed has a kind, and the map has no stale site", () => {
  const found = timeSites().map((s) => `${s.fn}: ${s.text}`);
  expect(found.filter((site) => !(site in SITES))).toEqual([]);
  expect(Object.keys(SITES).filter((site) => !found.includes(site))).toEqual([]);
  // Each kind the map names has a value source in boundaryValues.
  const kinds = new Set(Object.values(SITES).filter((k) => k !== "none"));
  for (const row of ROWS) kinds.delete(row.kind);
  expect([...kinds]).toEqual([]);
});

// ---- B-9b: the late make-up hold (main 979ef31, hygiene-gym-photo-judge) ----

describe("B-9b: a late make-up hold's end is a gym boundary", () => {
  // Dec 8 (upstream's fixture): plan 09:00 local missed at 20:30Z; the 19:34Z Start at the gym
  // holds the lock off. A Finish check-in at 20:40Z with no workout synced holds 30 min more
  // (FINISH_SYNC_MS), so the lock comes back at 21:10Z: armed can change there.
  const fixture = (now: number): GateState => {
    const gym = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "gym-photo-dec8-1342.json"), "utf8")).gym as GymState;
    gym.syncedAt = gym.readAt = iso(now - 30_000);
    const start = gym.checkins.find((c) => c.kind === "start" && c.at.startsWith("2026-12-08"))!;
    gym.checkins.push({ ...start, kind: "finish", at: "2026-12-08T20:40:00.000Z" });
    return { ...emptyState("2026-12-08T08:00:00.000Z"), gym } as GateState;
  };
  const b = Date.parse("2026-12-08T21:10:00.000Z");
  const status = (s: GateState, now: number) => evaluateGym(s.gym, now).find((r) => r.plan.id === "2026-12-08-1")!.status;

  test("the hold ends at Finish + 30 min: making-up before, a lock at it", () => {
    expect(status(fixture(b - 1), b - 1)).toBe("making-up");
    expect(gymOutstanding(fixture(b - 1).gym, b - 1)).toEqual([]);
    expect(status(fixture(b), b)).toBe("missed");
    expect(gymOutstanding(fixture(b).gym, b).length).toBe(1);
  });

  test("5 s before it: the boundary is the hold's end, so a permit is refused", () => {
    const s = fixture(b - 5_000);
    expect(boundaryValues(s, b - 5_000).some((v) => v.kind === "gym" && v.at === b)).toBe(true);
    expect(boundary(s, b - 5_000)).toBe(b);
    expect(permitted(s, b - 5_000)).toBe(false);
  });
});

// ---- B-oracle ----

test("B-oracle (sampled, not complete): over 48 h at 1 s steps, every change of armed has a boundary in its step", () => {
  const start = at("00:00");
  const states: GateState[] = [
    {
      ...base(),
      bypass: { count: 1, until: iso(at("07:13:21")), history: [] },
      delay: { count: 1, until: iso(at("06:02:07")), day: DAY, history: [] },
      moves: [{ slot: MORNING, from: iso(at("05:00")), to: iso(at("08:30:30")), by: "bubble", at: iso(at("05:40")), deadline: iso(at("22:00")) }],
    },
    { ...base(), filled: { [MORNING]: iso(at("05:01")) }, cancellations: { "night-teeth": { at: iso(at("12:00:01")), reason: "x" } } },
  ];
  let changes = 0;
  for (const state of states) {
    let prev = isArmed(state, start);
    for (let t = start; t < start + 48 * 3_600_000; t += 1_000) {
      const next = isArmed(state, t + 1_000);
      if (next !== prev) {
        changes++;
        const b = boundary(state, t);
        if (b === null || b > t + 1_000) throw new Error(`armed changed in (${iso(t)}, +1 s] with the next boundary at ${b === null ? "unbounded" : iso(b)}`);
      }
      prev = next;
    }
  }
  // The corpus has known transitions (05:00, a move, a delay's end, midnight): the check ran.
  expect(changes).toBeGreaterThanOrEqual(4);
}, 120_000);

// ---- B-unbounded ----

describe("B-unbounded", () => {
  for (const [what, make] of [
    ["a bypass end", (s: GateState) => ({ ...s, bypass: { count: 1, until: "soon", history: [] } })],
    ["a move's to", (s: GateState) => ({ ...s, moves: [{ slot: MORNING, from: "x", to: "later", by: "bubble", at: iso(at("05:40")) }] })],
    ["a zone change", (s: GateState) => ({ ...s, zones: [{ zone: "America/Vancouver", from: "tomorrow" }] })],
  ] as const)
    test(`an unparsable ${what}: unbounded, so no permit`, () => {
      const state = make(filled()) as GateState;
      expect(boundary(state, at("10:00"))).toBeNull();
      expect(permitted(state, at("10:00"))).toBe(false);
    });

  test("control: parsable values are bounded", () => {
    expect(boundary(filled(), at("10:00"))).toBe(zonedTime(addDays(DAY, 1), 0));
  });
});
