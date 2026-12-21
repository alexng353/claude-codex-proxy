import { describe, expect, test } from "bun:test";
import { describeReport } from "../src/gym-client";
import {
  DEFAULT_GYM_SETTINGS,
  addPause,
  checkSession,
  editPlan,
  emptyGym,
  endPause,
  evaluateGym,
  gymDueToday,
  gymOutstanding,
  gymPhotoWanted,
  mergeFeed,
  recordGymPhoto,
  pruneGym,
  type GymState,
  type UpliftingFeed,
} from "../src/gym";
import { emptyState, lockedText, outstanding, setZoneHistory, zonedTime } from "../src/hygiene";

const at = (day: string, time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m);
};
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = "2026-11-05";
const GOLDS = { lat: DEFAULT_GYM_SETTINGS.gym.lat, lon: DEFAULT_GYM_SETTINGS.gym.lon };
// About 500 m north of the gym, across Broadway and beyond.
const AWAY = { lat: GOLDS.lat + 0.0045, lon: GOLDS.lon };

/** A gym with one plan at 18:00 on DAY, added the day before. */
function planned(grace = 30, settings?: GymState["settings"]): { gym: GymState; id: string } {
  const gym = emptyGym();
  if (settings) gym.settings = settings;
  const r = editPlan(gym, { action: "add", start: iso(at(DAY, "18:00")), graceMin: grace, by: "test" }, at("2026-11-04", "12:00"));
  if (!r.ok) throw new Error(r.error);
  return { gym, id: r.plan.id };
}

function checkin(client: string, kind: "start" | "finish", time: number, where = GOLDS): UpliftingFeed["checkins"][number] {
  return { client_workout_id: client, kind, at: iso(time), latitude: where.lat, longitude: where.lon, accuracy_m: 20 };
}
function workout(id: string, client: string, start: number, end: number, sets = 12): UpliftingFeed["workouts"][number] {
  return { id, client_id: client, start_time: iso(start), end_time: iso(end), kind: "workout", set_count: sets };
}
function feed(gym: GymState, now: number, f: Partial<UpliftingFeed>) {
  mergeFeed(gym, { checkins: f.checkins ?? [], workouts: f.workouts ?? [] }, now);
  gym.syncedAt = iso(now);
}
const statusAt = (gym: GymState, now: number) => evaluateGym(gym, now).map((r) => r.status);
const checkSessionReason = (gym: GymState, id: string) => checkSession(gym, gym.sessions.find((s) => s.id === id)!).reason ?? "";

describe("plans and the deadline", () => {
  test("no Start at the gym by start + 30 min locks, but only once Uplifting was read after the deadline", () => {
    const { gym } = planned();
    expect(statusAt(gym, at(DAY, "18:29"))).toEqual(["upcoming"]);
    // Past the deadline with no read since: wait, never lock on missing evidence.
    gym.syncedAt = iso(at(DAY, "18:25"));
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["upcoming"]);
    expect(gymOutstanding(gym, at(DAY, "18:31"))).toEqual([]);
    feed(gym, at(DAY, "18:31"), {});
    const due = gymOutstanding(gym, at(DAY, "18:31"));
    expect(due).toHaveLength(1);
    expect(due[0].label).toBe("gym session planned Thu, Nov 5 18:00 (no Start at the gym by 18:30)");
  });

  test("a Start at the gym in time holds the plan open; a qualifying Finish keeps it", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:20"), { checkins: [checkin("c1", "start", at(DAY, "18:15"))] });
    feed(gym, at(DAY, "18:40"), {});
    expect(statusAt(gym, at(DAY, "18:40"))).toEqual(["in-progress"]);
    expect(gymDueToday(gym, at(DAY, "18:40"))[0].label).toBe("gym session in progress (tap Finish in Uplifting)");
    feed(gym, at(DAY, "19:30"), {
      checkins: [checkin("c1", "finish", at(DAY, "19:20"))],
      workouts: [workout("w1", "c1", at(DAY, "18:15"), at(DAY, "19:20"))],
    });
    expect(evaluateGym(gym, at(DAY, "19:30"))[0]).toMatchObject({ status: "kept", sessionId: "w1" });
  });

  test("a session that doesn't qualify is a miss, with the reason", () => {
    for (const [w, checkins, reason] of [
      [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "18:30")), ["start", "finish"], "30 min, under 45"],
      [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"), 5), ["start", "finish"], "5 sets, under 6"],
      [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00")), ["start"], "no location at finish"],
    ] as const) {
      const { gym } = planned();
      feed(gym, at(DAY, "19:05"), {
        checkins: checkins.map((k) => checkin("c1", k, k === "start" ? at(DAY, "18:00") : at(DAY, "19:00"))),
        workouts: [w],
      });
      expect(evaluateGym(gym, at(DAY, "19:05"))[0]).toMatchObject({ status: "missed", reason: `session didn't count: ${reason}` });
    }
  });

  test("a Start away from the gym does not hold the plan", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), { checkins: [checkin("c1", "start", at(DAY, "18:10"), AWAY)] });
    expect(gym.checkins[0].distanceM).toBeGreaterThan(400);
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["missed"]);
  });

  test("a Start with no Finish for 4 hours is a miss", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:10"), { checkins: [checkin("c1", "start", at(DAY, "18:05"))] });
    feed(gym, at(DAY, "22:04"), {});
    expect(statusAt(gym, at(DAY, "22:04"))).toEqual(["in-progress"]);
    // Past the 4 hours, but the last read is from before then: no evidence yet.
    expect(statusAt(gym, at(DAY, "22:06"))).toEqual(["upcoming"]);
    feed(gym, at(DAY, "22:06"), {});
    expect(evaluateGym(gym, at(DAY, "22:06"))[0]).toMatchObject({ status: "missed", reason: "started, never finished" });
  });

  test("a new plan can't take the session that made up an older miss", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), {});
    const later = at("2026-11-06", "19:05");
    feed(gym, later, {
      checkins: [checkin("c2", "start", at("2026-11-06", "18:00")), checkin("c2", "finish", at("2026-11-06", "19:00"))],
      workouts: [workout("w2", "c2", at("2026-11-06", "18:00"), at("2026-11-06", "19:00"))],
    });
    expect(statusAt(gym, later)).toEqual(["made-up"]);
    // Planned at 19:05 for 20:05: the 18:00 session is in its early window but predates it.
    editPlan(gym, { action: "add", start: iso(at("2026-11-06", "20:05")) }, later);
    expect(statusAt(gym, later)).toEqual(["made-up", "upcoming"]);
    // Nor can that finished session clear the new plan once its deadline passes.
    feed(gym, at("2026-11-06", "20:36"), {});
    expect(statusAt(gym, at("2026-11-06", "20:36"))).toEqual(["made-up", "missed"]);
  });

  test("a plan added or moved mid-workout is held by the Start already tapped", () => {
    for (const how of ["add", "move"] as const) {
      const gym = emptyGym();
      const id =
        how === "add"
          ? null
          : (editPlan(gym, { action: "add", start: iso(at(DAY, "21:00")) }, at("2026-11-04", "12:00")) as { plan: { id: string } }).plan.id;
      // At the gym from 17:00; the plan for 18:00 is made (or moved there) at 17:30.
      feed(gym, at(DAY, "17:20"), { checkins: [checkin("c1", "start", at(DAY, "17:00"))] });
      if (id) editPlan(gym, { action: "move", id, start: iso(at(DAY, "18:00")) }, at(DAY, "17:30"));
      else editPlan(gym, { action: "add", start: iso(at(DAY, "18:00")) }, at(DAY, "17:30"));
      feed(gym, at(DAY, "18:31"), {});
      expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["in-progress"]);
      feed(gym, at(DAY, "19:10"), {
        checkins: [checkin("c1", "finish", at(DAY, "19:00"))],
        workouts: [workout("w1", "c1", at(DAY, "17:00"), at(DAY, "19:00"))],
      });
      expect(statusAt(gym, at(DAY, "19:10"))).toEqual(["kept"]);
    }
  });

  test("a session that ended before the plan was made can't make it up, and the lock says why", () => {
    const gym = emptyGym();
    feed(gym, at(DAY, "19:02"), {
      checkins: [checkin("c1", "start", at(DAY, "18:00")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    editPlan(gym, { action: "add", start: iso(at(DAY, "20:05")) }, at(DAY, "19:05"));
    feed(gym, at(DAY, "20:36"), {});
    expect(evaluateGym(gym, at(DAY, "20:36"))[0]).toMatchObject({
      status: "missed",
      reason: "session ended 19:00, before this plan was made",
    });
  });

  test("a plan made mid-workout keeps that session; an older miss waits for the next", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), {});
    feed(gym, at("2026-11-06", "17:20"), { checkins: [checkin("c2", "start", at("2026-11-06", "17:00"))] });
    editPlan(gym, { action: "add", start: iso(at("2026-11-06", "18:00")) }, at("2026-11-06", "17:30"));
    feed(gym, at("2026-11-06", "19:10"), {
      checkins: [checkin("c2", "finish", at("2026-11-06", "19:00"))],
      workouts: [workout("w2", "c2", at("2026-11-06", "17:00"), at("2026-11-06", "19:00"))],
    });
    expect(statusAt(gym, at("2026-11-06", "19:10"))).toEqual(["missed", "kept"]);
  });

  test("a stale or failed read never locks, though the plan shows as missed", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), {});
    expect(gymOutstanding(gym, at(DAY, "18:31"))).toHaveLength(1);
    expect(gymOutstanding(gym, at(DAY, "18:42"))).toEqual([]);
    gym.syncError = "Uplifting timed out";
    expect(gymOutstanding(gym, at(DAY, "18:32"))).toEqual([]);
    expect(statusAt(gym, at(DAY, "18:32"))).toEqual(["missed"]);
  });

  test("a failed read drops only the gym lock; photo checks still lock", () => {
    // Photos enforced from Nov 4, and nothing filled: Nov 5 morning teeth is due at 18:32.
    const state = emptyState(iso(at("2026-11-04", "05:00")));
    state.filled["2026-11-04/shower"] = "x";
    state.filled["2026-11-04/night-teeth"] = "x";
    state.gym = planned().gym;
    feed(state.gym, at(DAY, "18:31"), {});
    expect(outstanding(state, at(DAY, "18:32")).map((r) => r.kind).sort()).toEqual(["gym", "teeth"]);
    state.gym.syncError = "Uplifting answered 502";
    expect(outstanding(state, at(DAY, "18:32")).map((r) => r.kind)).toEqual(["teeth"]);
  });

  test("a qualifying session later makes up a miss; one session never counts twice", () => {
    const { gym } = planned();
    editPlan(gym, { action: "add", start: iso(at("2026-11-07", "10:00")) }, at("2026-11-04", "12:00"));
    feed(gym, at(DAY, "18:31"), {});
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["missed", "upcoming"]);
    // Nov 6: an unplanned session makes up Nov 5.
    feed(gym, at("2026-11-06", "20:00"), {
      checkins: [checkin("c2", "start", at("2026-11-06", "19:00")), checkin("c2", "finish", at("2026-11-06", "19:50"))],
      workouts: [workout("w2", "c2", at("2026-11-06", "19:00"), at("2026-11-06", "19:50"))],
    });
    expect(evaluateGym(gym, at("2026-11-06", "20:00"))[0]).toMatchObject({ status: "made-up", sessionId: "w2" });
    // Nov 7 10:00 needs its own session: w2 is spent.
    feed(gym, at("2026-11-07", "10:31"), {});
    expect(statusAt(gym, at("2026-11-07", "10:31"))).toEqual(["made-up", "missed"]);
  });

  test("a session before the plan's window can't make it up", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), {
      checkins: [checkin("c0", "start", at(DAY, "08:00")), checkin("c0", "finish", at(DAY, "09:00"))],
      workouts: [workout("w0", "c0", at(DAY, "08:00"), at(DAY, "09:00"))],
    });
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["missed"]);
  });

  test("a session up to 3 hours early keeps the plan", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "16:30"), {
      checkins: [checkin("c0", "start", at(DAY, "15:15")), checkin("c0", "finish", at(DAY, "16:15"))],
      workouts: [workout("w0", "c0", at(DAY, "15:15"), at(DAY, "16:15"))],
    });
    expect(statusAt(gym, at(DAY, "16:30"))).toEqual(["kept"]);
  });
});

describe("edits", () => {
  test("cancel before the start removes the plan; after the start it still counts", () => {
    const early = planned();
    expect(editPlan(early.gym, { action: "cancel", id: early.id }, at(DAY, "17:00"))).toMatchObject({ ok: true });
    feed(early.gym, at(DAY, "18:31"), {});
    expect(statusAt(early.gym, at(DAY, "18:31"))).toEqual(["cancelled"]);

    const late = planned();
    const r = editPlan(late.gym, { action: "cancel", id: late.id }, at(DAY, "18:05"));
    expect(r).toMatchObject({ ok: true, message: "cancelled after its start: it still counts as a miss unless a session is logged" });
    feed(late.gym, at(DAY, "18:31"), {});
    expect(statusAt(late.gym, at(DAY, "18:31"))).toEqual(["missed"]);
  });

  test("move before the start shifts the deadline; after the start it is bounded to the same day and the start-by time", () => {
    const { gym, id } = planned();
    expect(editPlan(gym, { action: "move", id, start: iso(at(DAY, "20:00")) }, at(DAY, "17:00"))).toMatchObject({
      ok: true,
      message: "moved to Thu, Nov 5 20:00, start by 20:30",
    });
    feed(gym, at(DAY, "18:31"), {});
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["upcoming"]);
    // Started (20:00) but inside its start-by time (20:30): the bounded move takes it.
    expect(editPlan(gym, { action: "move", id, start: iso(at(DAY, "22:00")) }, at(DAY, "20:01"))).toMatchObject({ ok: true });
    // Past 22:30 it is a miss (or one waiting for the read): never moved.
    expect(editPlan(gym, { action: "move", id, start: iso(at(DAY, "23:30")) }, at(DAY, "22:31"))).toMatchObject({ ok: false });
    expect(gym.plans[0].log.map((e) => e.action)).toEqual(["add", "move", "move"]);
  });

  test("plans must start in the future, with a sane grace", () => {
    const gym = emptyGym();
    expect(editPlan(gym, { action: "add", start: iso(at(DAY, "10:00")) }, at(DAY, "11:00"))).toMatchObject({ ok: false });
    expect(editPlan(gym, { action: "add", start: "tomorrow" }, at(DAY, "11:00"))).toMatchObject({ ok: false });
    expect(editPlan(gym, { action: "add", start: iso(at(DAY, "18:00")), graceMin: 999 }, at(DAY, "11:00"))).toMatchObject({ ok: false });
    const r = editPlan(gym, { action: "add", start: iso(at(DAY, "18:00")), graceMin: 60 }, at(DAY, "11:00"));
    expect(r).toMatchObject({ ok: true, message: "planned Thu, Nov 5 18:00, start by 19:00" });
    expect(editPlan(gym, { action: "add", start: iso(at(DAY, "19:00")) }, at(DAY, "11:00"))).toMatchObject({ ok: true, plan: { id: `${DAY}-2` } });
  });
});

describe("Uplifting feed", () => {
  test("an approximate fix is 'no location', not 'away'; a gym photo then stands in", () => {
    const blurred = { lat: GOLDS.lat + 0.0225, lon: GOLDS.lon }; // about 2.5 km off
    const approx = (kind: "start" | "finish", t: number) => ({ ...checkin("c1", kind, t, blurred), accuracy_m: 3000 });
    const run = (photo: boolean) => {
      const { gym } = planned();
      if (photo) recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:05") });
      feed(gym, at(DAY, "19:10"), {
        checkins: [approx("start", at(DAY, "18:00")), approx("finish", at(DAY, "19:00"))],
        workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
      });
      return evaluateGym(gym, at(DAY, "19:10"))[0];
    };
    const without = run(false);
    expect(without.status).toBe("missed");
    expect(without.reason).toContain("location too approximate at start");
    expect(without.reason).toContain("Precise Location");
    expect(run(true)).toMatchObject({ status: "kept", sessionId: "w1" });
  });

  test("a precise far fix is away; a precise near fix counts", () => {
    const far = { lat: GOLDS.lat + 0.0054, lon: GOLDS.lon }; // about 600 m
    const { gym } = planned();
    feed(gym, at(DAY, "19:10"), {
      checkins: [{ ...checkin("c1", "start", at(DAY, "18:00"), far), accuracy_m: 30 }, checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    expect(evaluateGym(gym, at(DAY, "19:10"))[0].reason).toContain("m from the gym at start");
    const { gym: near } = planned();
    feed(near, at(DAY, "19:10"), {
      checkins: [{ ...checkin("c1", "start", at(DAY, "18:00")), accuracy_m: 10 }, checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    expect(statusAt(near, at(DAY, "19:10"))).toEqual(["kept"]);
  });

  describe("workout-tag mode (old Uplifting build, no check-ins)", () => {
    const tagged = (tag: string | null, start = at(DAY, "18:05"), end = at(DAY, "19:00"), sets = 12) => ({
      ...workout("w1", "x", start, end, sets),
      client_id: null,
      gym_location: tag,
    });
    const tagMode = () => planned(30, { proof: "workout-tag" }).gym;

    test("Anytime Fitness Fraser keeps a plan with no check-ins", () => {
      const gym = tagMode();
      feed(gym, at(DAY, "19:10"), { workouts: [tagged("Anytime Fitness Fraser")] });
      expect(evaluateGym(gym, at(DAY, "19:10"))[0]).toMatchObject({ status: "kept", sessionId: "w1" });
    });

    test("a saved gold stamp accepts Anytime even after the default changes", () => {
      const gym = tagMode();
      gym.plans[0].tagPattern = "gold";
      gym.settings = { ...gym.settings, tagPattern: "home" };
      feed(gym, at(DAY, "19:10"), { workouts: [tagged("Fraser ANYTIME Fitness")] });
      expect(statusAt(gym, at(DAY, "19:10"))).toEqual(["kept"]);
    });

    test("unrelated gyms and custom tag mismatches still miss", () => {
      for (const [tagPattern, tag] of [["gold", "Random Fitness Fraser"], ["home", "Anytime Fitness Fraser"]]) {
        const { gym } = planned(30, { proof: "workout-tag", tagPattern });
        feed(gym, at(DAY, "22:31"), { workouts: [tagged(tag)] });
        expect(statusAt(gym, at(DAY, "22:31"))).toEqual(["missed"]);
      }
    });

    test("the report lists both default gym tags", () => {
      const settings = { ...DEFAULT_GYM_SETTINGS, proof: "workout-tag" };
      expect(describeReport({ settings })).toContain('containing "gold" or "anytime"');
      expect(describeReport({ settings: { ...settings, tagPattern: "Gold" } })).toContain('containing "Gold" or "anytime"');
    });

    test("a workout tagged at Gold's keeps the plan with no check-ins", () => {
      const gym = tagMode();
      feed(gym, at(DAY, "19:10"), { workouts: [tagged("Gold's Gym Broadway")] });
      expect(evaluateGym(gym, at(DAY, "19:10"))[0]).toMatchObject({ status: "kept", sessionId: "w1" });
      expect(gym.sessions[0].gymTag).toBe("Gold's Gym Broadway");
    });

    test("no lock mid-workout: a plan can only miss once start + grace + 4 h has passed", () => {
      const gym = tagMode();
      for (const t of ["18:31", "20:00", "22:29"]) {
        feed(gym, at(DAY, t), {});
        expect(statusAt(gym, at(DAY, t))).toEqual(["upcoming"]);
        expect(gymOutstanding(gym, at(DAY, t))).toEqual([]);
      }
      feed(gym, at(DAY, "22:31"), {});
      const [r] = evaluateGym(gym, at(DAY, "22:31"));
      expect(r).toMatchObject({ status: "missed", reason: "no workout tagged at the gym starting by 18:30" });
      expect(gymOutstanding(gym, at(DAY, "22:31"))).toHaveLength(1);
    });

    test("a workout tagged elsewhere, untagged, short or late doesn't count", () => {
      for (const [w, why] of [
        [tagged("Home"), "not tagged at the gym"],
        [tagged(null), "not tagged at the gym"],
        [tagged("Gold's", at(DAY, "18:05"), at(DAY, "18:30")), "under 45"],
        [tagged("Gold's", at(DAY, "18:05"), at(DAY, "19:00"), 3), "sets, under 6"],
      ] as const) {
        const gym = tagMode();
        feed(gym, at(DAY, "22:31"), { workouts: [w] });
        const [r] = evaluateGym(gym, at(DAY, "22:31"));
        expect(r.status).toBe("missed");
        expect(gym.sessions.map((s) => checkSessionReason(gym, s.id))[0]).toContain(why);
      }
      const late = tagMode();
      feed(late, at(DAY, "22:31"), { workouts: [tagged("Gold's", at(DAY, "18:45"), at(DAY, "19:45"))] });
      expect(statusAt(late, at(DAY, "22:31"))).toEqual(["made-up"]);
    });

    test("check-in mode ignores the tag", () => {
      const { gym } = planned();
      feed(gym, at(DAY, "19:10"), { workouts: [tagged("Gold's Gym Broadway")] });
      expect(evaluateGym(gym, at(DAY, "19:10"))[0].status).toBe("missed");
    });

    test("a gym tag that arrives on a later read fills in; times, sets and an existing tag stay", () => {
      const gym = tagMode();
      feed(gym, at(DAY, "19:10"), { workouts: [tagged(null)] });
      const first = { ...gym.sessions[0] };
      expect(first.gymTag).toBeUndefined();
      feed(gym, at(DAY, "19:20"), { workouts: [tagged("Golds", at(DAY, "18:00"), at(DAY, "20:00"), 30)] });
      expect(gym.sessions).toHaveLength(1);
      expect(gym.sessions[0]).toEqual({ ...first, gymTag: "Golds" });
      expect(evaluateGym(gym, at(DAY, "19:20"))[0]).toMatchObject({ status: "kept", sessionId: "w1" });
      feed(gym, at(DAY, "19:30"), { workouts: [tagged("Home")] });
      expect(gym.sessions[0].gymTag).toBe("Golds");
    });

    test("a miss whose 4 h wait ends on a travel day doesn't lock after landing", () => {
      const gym = tagMode();
      // Deadline 18:30 PST (Nov 6 01:30Z) is before the flight; failedAt 22:30 PST (05:30Z) is in it.
      const after = Date.parse("2026-11-07T01:00:00Z");
      feed(gym, after, {});
      expect(statusAt(gym, after)).toEqual(["missed"]);
      expect(gymOutstanding(gym, after)).toHaveLength(1);
      try {
        setZoneHistory([
          { zone: "America/Vancouver", from: "2026-11-01T12:00:00Z", seenAt: "2026-11-06T03:00:00Z" },
          { zone: "Asia/Jakarta", from: "2026-11-07T00:00:00Z", seenAt: "2026-11-07T00:00:00Z" },
        ]);
        expect(statusAt(gym, after)).toEqual(["missed"]);
        expect(gymOutstanding(gym, after)).toEqual([]);
      } finally {
        setZoneHistory(undefined);
      }
    });

    test("a plan keeps the proof and tag it was added with: a settings change can't rewrite it", () => {
      const { gym } = planned();
      feed(gym, at(DAY, "19:10"), { workouts: [tagged("Gold's Gym Broadway")] });
      gym.settings = { proof: "workout-tag" };
      expect(evaluateGym(gym, at(DAY, "19:10"))[0].status).toBe("missed");
      expect(gymOutstanding(gym, at(DAY, "19:10"))).toHaveLength(1);
      const home = tagMode();
      feed(home, at(DAY, "22:31"), { workouts: [tagged("Home")] });
      home.settings = { ...home.settings, tagPattern: "home" };
      expect(evaluateGym(home, at(DAY, "22:31"))[0].status).toBe("missed");
      // A plan added after the change follows it.
      expect(editPlan(home, { action: "add", start: iso(at("2026-11-06", "18:00")), by: "t" }, at(DAY, "22:40")).ok && home.plans[1].tagPattern).toBe("home");
    });
  });

  describe("travel pause", () => {
    const jkt = { from: iso(at("2026-11-14", "00:00")), to: iso(at("2026-12-03", "23:59")), reason: "Jakarta", by: "test" };

    test("plans can't start inside it; a plan already inside it never misses or locks", () => {
      const gym = emptyGym();
      const inside = editPlan(gym, { action: "add", start: iso(at("2026-11-16", "09:00")), by: "t" }, at(DAY, "12:00"));
      expect(inside.ok).toBe(true);
      const p = addPause(gym, jkt, at(DAY, "13:00"));
      expect(p.ok && p.message).toContain("2026-11-16-1");
      expect(editPlan(gym, { action: "add", start: iso(at("2026-11-20", "09:00")), by: "t" }, at(DAY, "14:00")).ok).toBe(false);
      const later = at("2026-11-17", "12:00");
      feed(gym, later, {});
      expect(statusAt(gym, later)).toEqual(["paused"]);
      expect(gymOutstanding(gym, later)).toEqual([]);
      const after = editPlan(gym, { action: "add", start: iso(at("2026-12-05", "09:00")), by: "t" }, at(DAY, "14:00"));
      expect(after.ok).toBe(true);
    });

    test("it can't reach back over a started plan, and a miss already locking still locks", () => {
      const { gym } = planned();
      feed(gym, at(DAY, "18:31"), {});
      expect(gymOutstanding(gym, at(DAY, "18:31"))).toHaveLength(1);
      const back = addPause(gym, { from: iso(at(DAY, "00:00")), to: iso(at("2026-11-10", "00:00")), reason: "r" }, at(DAY, "18:40"));
      expect(back.ok).toBe(false);
      const now = addPause(gym, { from: iso(at(DAY, "18:40")), to: iso(at("2026-11-10", "00:00")), reason: "r" }, at(DAY, "18:40"));
      expect(now.ok).toBe(true);
      feed(gym, at(DAY, "18:45"), {});
      expect(gymOutstanding(gym, at(DAY, "18:45"))).toHaveLength(1);
    });

    test("a pause made after a plan started, before it failed, can't erase its miss", () => {
      for (const settings of [undefined, { proof: "workout-tag" as const }]) {
        const { gym } = planned(30, settings);
        const p = addPause(gym, { from: iso(at(DAY, "18:10")), to: iso(at("2026-11-10", "00:00")), reason: "r" }, at(DAY, "18:10"));
        expect(p.ok).toBe(true);
        const late = at(DAY, "22:31");
        feed(gym, late, {});
        expect(statusAt(gym, late)).toEqual(["missed"]);
        expect(gymOutstanding(gym, late)).toHaveLength(1);
      }
    });

    test("limits, overlap and ending early", () => {
      const gym = emptyGym();
      expect(addPause(gym, { ...jkt, to: iso(at("2027-02-01", "00:00")) }, at(DAY, "12:00")).ok).toBe(false);
      expect(addPause(gym, { ...jkt, reason: " " }, at(DAY, "12:00")).ok).toBe(false);
      const p = addPause(gym, jkt, at(DAY, "12:00"));
      if (!p.ok) throw new Error(p.error);
      expect(addPause(gym, jkt, at(DAY, "12:00")).ok).toBe(false);
      expect(endPause(gym, p.pause.id, at("2026-11-20", "12:00")).ok).toBe(true);
      expect(editPlan(gym, { action: "add", start: iso(at("2026-11-21", "09:00")), by: "t" }, at("2026-11-20", "13:00")).ok).toBe(true);
    });

    test("a miss just before the trip locks until the pause starts, not during it", () => {
      const gym = emptyGym();
      const r = editPlan(gym, { action: "add", start: iso(at("2026-11-13", "22:00")), by: "t" }, at(DAY, "12:00"));
      if (!r.ok) throw new Error(r.error);
      expect(addPause(gym, jkt, at(DAY, "13:00")).ok).toBe(true);
      feed(gym, at("2026-11-13", "22:31"), {});
      expect(gymOutstanding(gym, at("2026-11-13", "22:31"))).toHaveLength(1);
      feed(gym, at("2026-11-14", "00:01"), {});
      expect(gymOutstanding(gym, at("2026-11-14", "00:01"))).toEqual([]);
    });
  });

  test("a miss locks for 24 h at most, stays missed, and can still be made up", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "18:31"), {});
    expect(gymOutstanding(gym, at(DAY, "18:31"))).toHaveLength(1);
    const late = at(DAY, "18:30") + 24 * 3_600_000;
    feed(gym, late - 60_000, {});
    expect(gymOutstanding(gym, late - 60_000)).toHaveLength(1);
    feed(gym, late, {});
    expect(gymOutstanding(gym, late)).toEqual([]);
    expect(statusAt(gym, late)).toEqual(["missed"]);
    const next = "2026-11-07";
    feed(gym, at(next, "20:00"), {
      checkins: [checkin("c9", "start", at(next, "18:00")), checkin("c9", "finish", at(next, "19:00"))],
      workouts: [workout("w9", "c9", at(next, "18:00"), at(next, "19:00"))],
    });
    expect(statusAt(gym, at(next, "20:00"))).toEqual(["made-up"]);
  });

  test("a gym photo stands in for missing Uplifting location; a far photo doesn't", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "far", distanceM: 500, at: at(DAY, "18:05"), now: at(DAY, "18:06") });
    feed(gym, at(DAY, "18:31"), {});
    expect(statusAt(gym, at(DAY, "18:31"))).toEqual(["missed"]);

    const { gym: g2 } = planned();
    expect(recordGymPhoto(g2, { id: "near", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:06"), dhash: "00" })).toBe("recorded");
    expect(recordGymPhoto(g2, { id: "near", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:07") })).toBe("replay");
    expect(recordGymPhoto(g2, { id: "other", distanceM: 20, at: at(DAY, "18:06"), now: at(DAY, "18:07"), dhash: "01" }, (a, b) => a[0] === b[0])).toBe("near");
    feed(g2, at(DAY, "18:40"), {});
    expect(statusAt(g2, at(DAY, "18:40"))).toEqual(["in-progress"]);
    // An old Uplifting build: no check-ins, no client id.
    feed(g2, at(DAY, "19:10"), { workouts: [{ ...workout("w1", "x", at(DAY, "18:00"), at(DAY, "19:00"), 10), client_id: null }] });
    expect(evaluateGym(g2, at(DAY, "19:10"))[0]).toMatchObject({ status: "kept", sessionId: "w1" });

    // A photo with no workout after it: the 4 h Start window ends in a miss.
    const { gym: g3 } = planned();
    recordGymPhoto(g3, { id: "lone", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:06") });
    feed(g3, at(DAY, "22:10"), {});
    expect(evaluateGym(g3, at(DAY, "22:10"))[0]).toMatchObject({ status: "missed", reason: "started, never finished" });
  });

  test("gymPhotoWanted only while a plan could use a photo", () => {
    const { gym } = planned();
    expect(gymPhotoWanted(gym, at(DAY, "14:59"))).toBe(false);
    expect(gymPhotoWanted(gym, at(DAY, "15:00"))).toBe(true);
    expect(gymPhotoWanted(undefined, at(DAY, "18:00"))).toBe(false);
    // Kept: nothing to help.
    const { gym: kept } = planned();
    feed(kept, at(DAY, "19:10"), {
      checkins: [checkin("c1", "start", at(DAY, "18:00")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    expect(gymPhotoWanted(kept, at(DAY, "19:10"))).toBe(false);
    // Cancelled ahead of time.
    const { gym: off, id } = planned();
    editPlan(off, { action: "cancel", id, by: "test" }, at(DAY, "12:00"));
    expect(gymPhotoWanted(off, at(DAY, "17:00"))).toBe(false);
    // A miss past its 24 h lock no longer wants photos.
    const { gym: lapsed } = planned();
    const late = at(DAY, "18:30") + 24 * 3_600_000;
    feed(lapsed, late, {});
    expect(gymPhotoWanted(lapsed, late - 1)).toBe(true);
    expect(gymPhotoWanted(lapsed, late)).toBe(false);
  });

  test("an unfinished Start locks from the end of its 4 hours, so the cap counts from there", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "22:15"), { checkins: [checkin("c1", "start", at(DAY, "18:10"))] });
    const failed = at(DAY, "22:10");
    feed(gym, failed + 24 * 3_600_000 - 60_000, {});
    expect(gymOutstanding(gym, failed + 24 * 3_600_000 - 60_000)).toHaveLength(1);
    feed(gym, failed + 24 * 3_600_000, {});
    expect(gymOutstanding(gym, failed + 24 * 3_600_000)).toEqual([]);
  });

  test("a make-up clears the miss that still locks before a lapsed one", () => {
    const gym = emptyGym();
    for (const day of ["2026-11-02", "2026-11-04"]) {
      const r = editPlan(gym, { action: "add", start: iso(at(day, "18:00")), by: "test" }, at("2026-11-01", "12:00"));
      if (!r.ok) throw new Error(r.error);
    }
    feed(gym, at("2026-11-04", "18:31"), {});
    expect(gymOutstanding(gym, at("2026-11-04", "18:31"))).toHaveLength(1);
    feed(gym, at("2026-11-04", "20:05"), {
      checkins: [checkin("c1", "start", at("2026-11-04", "19:00")), checkin("c1", "finish", at("2026-11-04", "20:00"))],
      workouts: [workout("w1", "c1", at("2026-11-04", "19:00"), at("2026-11-04", "20:00"))],
    });
    expect(statusAt(gym, at("2026-11-04", "20:05"))).toEqual(["missed", "made-up"]);
    expect(gymOutstanding(gym, at("2026-11-04", "20:05"))).toEqual([]);
  });

  test("one gym photo backs one session only; never a session that ended before it", () => {
    const gym = emptyGym();
    for (const time of ["10:00", "10:30"]) {
      const r = editPlan(gym, { action: "add", start: iso(at(DAY, time)), by: "test" }, at("2026-11-04", "12:00"));
      if (!r.ok) throw new Error(r.error);
    }
    recordGymPhoto(gym, { id: "one", distanceM: 20, at: at(DAY, "09:52"), now: at(DAY, "09:52") });
    const bare = (id: string, s: number, e: number) => ({ ...workout(id, "x", s, e, 10), client_id: null });
    feed(gym, at(DAY, "11:00"), { workouts: [bare("s1", at(DAY, "09:00"), at(DAY, "09:50")), bare("s2", at(DAY, "10:00"), at(DAY, "10:45"))] });
    const kept = evaluateGym(gym, at(DAY, "11:00")).filter((r) => r.status === "kept");
    expect(kept.map((r) => r.sessionId)).toEqual(["s2"]);

    // Two photos back two sessions: each session takes its own photo.
    const two = emptyGym();
    for (const time of ["10:00", "10:30"]) {
      const r2 = editPlan(two, { action: "add", start: iso(at(DAY, time)), by: "test" }, at("2026-11-04", "12:00"));
      if (!r2.ok) throw new Error(r2.error);
    }
    recordGymPhoto(two, { id: "a", distanceM: 20, at: at(DAY, "09:50"), now: at(DAY, "09:50") });
    recordGymPhoto(two, { id: "b", distanceM: 20, at: at(DAY, "09:55"), now: at(DAY, "09:55") });
    feed(two, at(DAY, "11:00"), { workouts: [bare("t1", at(DAY, "10:00"), at(DAY, "10:45")), bare("t2", at(DAY, "10:05"), at(DAY, "10:50"))] });
    expect(statusAt(two, at(DAY, "11:00"))).toEqual(["kept", "kept"]);

    // One photo inside two overlapping location-less workouts backs only one of them.
    const one = emptyGym();
    for (const time of ["10:00", "10:30"]) {
      const r3 = editPlan(one, { action: "add", start: iso(at(DAY, time)), by: "test" }, at("2026-11-04", "12:00"));
      if (!r3.ok) throw new Error(r3.error);
    }
    recordGymPhoto(one, { id: "solo", distanceM: 20, at: at(DAY, "10:10"), now: at(DAY, "10:10") });
    feed(one, at(DAY, "11:00"), { workouts: [bare("u1", at(DAY, "10:00"), at(DAY, "10:50")), bare("u2", at(DAY, "10:05"), at(DAY, "10:55"))] });
    expect(evaluateGym(one, at(DAY, "11:00")).filter((r) => r.status === "kept")).toHaveLength(1);
  });

  test("a photo isn't spent on a short warm-up; the main session takes it", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "17:55"), now: at(DAY, "17:55") });
    const bare = (id: string, s: number, e: number, sets: number) => ({ ...workout(id, "x", s, e, sets), client_id: null });
    feed(gym, at(DAY, "19:10"), { workouts: [bare("warm", at(DAY, "17:40"), at(DAY, "18:00"), 3), bare("main", at(DAY, "18:05"), at(DAY, "19:05"), 12)] });
    expect(evaluateGym(gym, at(DAY, "19:10"))[0]).toMatchObject({ status: "kept", sessionId: "main" });
  });

  test("a photo inside a short warm-up still holds the plan while the main session runs", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "17:50"), now: at(DAY, "17:50") });
    feed(gym, at(DAY, "18:40"), { workouts: [{ ...workout("warm", "x", at(DAY, "17:40"), at(DAY, "18:00"), 3), client_id: null }] });
    expect(statusAt(gym, at(DAY, "18:40"))).toEqual(["in-progress"]);
  });

  test("an earlier warm-up doesn't hide a finished main workout that was away from the gym", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "17:55"), now: at(DAY, "17:55") });
    feed(gym, at(DAY, "19:10"), {
      checkins: [checkin("m", "start", at(DAY, "18:05")), checkin("m", "finish", at(DAY, "19:05"), AWAY)],
      workouts: [{ ...workout("warm", "x", at(DAY, "17:40"), at(DAY, "18:00"), 3), client_id: null }, workout("main", "m", at(DAY, "18:05"), at(DAY, "19:05"))],
    });
    const [r] = evaluateGym(gym, at(DAY, "19:10"));
    expect(r.status).toBe("missed");
    expect(r.reason).toContain("from the gym at finish");
  });

  test("a miss with only a warm-up photo names the warm-up", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "17:50"), now: at(DAY, "17:50") });
    feed(gym, at(DAY, "21:55"), { workouts: [{ ...workout("warm", "x", at(DAY, "17:40"), at(DAY, "18:00"), 3), client_id: null }] });
    const [r] = evaluateGym(gym, at(DAY, "21:55"));
    expect(r.status).toBe("missed");
    expect(r.reason).toBe("session didn't count: 20 min, under 45");
  });

  test("near copies are looked for within 12 hours only", () => {
    const gym = emptyGym();
    const same = (a: string, b: string) => a[0] === b[0];
    expect(recordGymPhoto(gym, { id: "d1", distanceM: 20, at: at(DAY, "18:00"), now: at(DAY, "18:00"), dhash: "00" }, same)).toBe("recorded");
    expect(recordGymPhoto(gym, { id: "d1b", distanceM: 20, at: at(DAY, "18:30"), now: at(DAY, "18:30"), dhash: "01" }, same)).toBe("near");
    expect(recordGymPhoto(gym, { id: "d3", distanceM: 20, at: at("2026-11-07", "18:00"), now: at("2026-11-07", "18:00"), dhash: "02" }, same)).toBe("recorded");
  });

  test("a session with Uplifting locations doesn't take a photo a location-less one needs", () => {
    const gym = emptyGym();
    for (const time of ["18:00", "19:30"]) {
      const r = editPlan(gym, { action: "add", start: iso(at(DAY, time)), by: "test" }, at("2026-11-04", "12:00"));
      if (!r.ok) throw new Error(r.error);
    }
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "18:55"), now: at(DAY, "18:55") });
    feed(gym, at(DAY, "20:10"), {
      checkins: [checkin("c1", "start", at(DAY, "18:00")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("located", "c1", at(DAY, "18:00"), at(DAY, "19:00")), { ...workout("bare", "x", at(DAY, "19:05"), at(DAY, "20:05"), 10), client_id: null }],
    });
    expect(statusAt(gym, at(DAY, "20:10"))).toEqual(["kept", "kept"]);
  });

  test("a second photo of one workout is not an open Start for a later plan", () => {
    const gym = emptyGym();
    for (const time of ["18:00", "20:00"]) {
      const r = editPlan(gym, { action: "add", start: iso(at(DAY, time)), by: "test" }, at("2026-11-04", "12:00"));
      if (!r.ok) throw new Error(r.error);
    }
    recordGymPhoto(gym, { id: "a", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:05") });
    recordGymPhoto(gym, { id: "b", distanceM: 20, at: at(DAY, "18:40"), now: at(DAY, "18:40") });
    feed(gym, at(DAY, "20:35"), { workouts: [{ ...workout("s", "x", at(DAY, "18:00"), at(DAY, "19:00"), 10), client_id: null }] });
    expect(statusAt(gym, at(DAY, "20:35"))).toEqual(["kept", "missed"]);
  });

  test("a make-up clears an older miss that still locks before a newer one that lapsed", () => {
    const gym = emptyGym();
    // A: 10:00 with 6 h grace and an unfinished Start at 15:59, so it fails at 19:59. B: 11:00, no grace.
    const a = editPlan(gym, { action: "add", start: iso(at("2026-11-03", "10:00")), graceMin: 360, by: "test" }, at("2026-11-02", "12:00"));
    const b = editPlan(gym, { action: "add", start: iso(at("2026-11-03", "11:00")), graceMin: 0, by: "test" }, at("2026-11-02", "12:00"));
    if (!a.ok || !b.ok) throw new Error("add failed");
    feed(gym, at("2026-11-03", "20:00"), { checkins: [checkin("open", "start", at("2026-11-03", "15:59"))] });
    const now = at("2026-11-04", "13:10");
    feed(gym, now, {
      checkins: [checkin("c1", "start", at("2026-11-04", "12:00")), checkin("c1", "finish", at("2026-11-04", "13:00"))],
      workouts: [workout("w1", "c1", at("2026-11-04", "12:00"), at("2026-11-04", "13:00"))],
    });
    expect(statusAt(gym, now)).toEqual(["made-up", "missed"]);
    expect(gymOutstanding(gym, now)).toEqual([]);
  });

  test("a gym photo never overrides a far Uplifting location at either end", () => {
    for (const [start, finish] of [
      [null, AWAY],
      [AWAY, null],
    ] as const) {
      const { gym } = planned();
      recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:05") });
      const c = (kind: "start" | "finish", t: number, where: typeof AWAY | null) =>
        where ? checkin("c1", kind, t, where) : { ...checkin("c1", kind, t), latitude: null, longitude: null };
      feed(gym, at(DAY, "19:10"), {
        checkins: [c("start", at(DAY, "18:00"), start), c("finish", at(DAY, "19:00"), finish)],
        workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
      });
      expect(evaluateGym(gym, at(DAY, "19:10"))[0].status).toBe("missed");
    }
  });

  test("a photo just after a short warm-up waits for the main session instead of failing on the warm-up", () => {
    const { gym } = planned();
    recordGymPhoto(gym, { id: "p", distanceM: 20, at: at(DAY, "18:05"), now: at(DAY, "18:05") });
    feed(gym, at(DAY, "18:40"), { workouts: [{ ...workout("warm", "x", at(DAY, "17:40"), at(DAY, "18:00"), 3), client_id: null }] });
    expect(statusAt(gym, at(DAY, "18:40"))).toEqual(["in-progress"]);
  });

  test("a miss older than the data window no longer pins old sessions", () => {
    const gym = emptyGym();
    const r = editPlan(gym, { action: "add", start: iso(at("2026-08-01", "18:00")), by: "test" }, at("2026-07-31", "12:00"));
    if (!r.ok) throw new Error(r.error);
    feed(gym, at("2026-08-01", "18:31"), { workouts: [workout("old", "o", at("2026-08-02", "10:00"), at("2026-08-02", "10:20"))] });
    pruneGym(gym, at(DAY, "12:00"));
    expect(gym.sessions).toEqual([]);
  });

  test("a session is recorded once; editing its times later changes nothing", () => {
    const gym = emptyGym();
    const now = at(DAY, "20:00");
    mergeFeed(gym, { checkins: [], workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))] }, now);
    mergeFeed(gym, { checkins: [], workouts: [workout("w1", "c1", at(DAY, "10:00"), at(DAY, "19:00"))] }, now);
    expect(gym.sessions).toHaveLength(1);
    expect(gym.sessions[0].start).toBe(iso(at(DAY, "18:00")));
  });

  test("rest days, unfinished workouts and malformed rows are ignored; only distance is kept", () => {
    const gym = emptyGym();
    mergeFeed(
      gym,
      {
        checkins: [
          checkin("c1", "start", at(DAY, "18:00")),
          { client_workout_id: "c2", kind: "start", at: "nope", latitude: 1, longitude: 1, accuracy_m: null },
          { client_workout_id: "c3", kind: "start", at: iso(at(DAY, "18:00")), latitude: null, longitude: null, accuracy_m: null },
        ],
        workouts: [
          { ...workout("r1", "x", at(DAY, "00:00"), at(DAY, "00:00")), kind: "rest" },
          { ...workout("w2", "c2", at(DAY, "18:00"), at(DAY, "19:00")), end_time: null },
        ],
      },
      at(DAY, "20:00"),
    );
    expect(gym.sessions).toEqual([]);
    expect(gym.checkins.map((c) => [c.clientId, c.distanceM])).toEqual([
      ["c1", 0],
      ["c3", null],
    ]);
    expect(JSON.stringify(gym)).not.toContain("latitude");
  });

  test("pruning old sessions never reopens a plan they kept", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "19:30"), {
      checkins: [checkin("c1", "start", at(DAY, "18:00")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    const later = at("2027-02-01", "12:00");
    gym.syncedAt = iso(later);
    expect(pruneGym(gym, later)).toBe(true);
    expect(gym.sessions).toEqual([]);
    expect(evaluateGym(gym, later)[0]).toMatchObject({ status: "kept", sessionId: "w1" });
  });

  test("pruning a session that started before its plan settles the plan first", () => {
    const { gym } = planned();
    // Arrived early: Start at 17:50 for the 18:00 plan.
    feed(gym, at(DAY, "19:30"), {
      checkins: [checkin("c1", "start", at(DAY, "17:50")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "17:50"), at(DAY, "19:00"))],
    });
    // Step through the window where the session is past the cutoff but the plan isn't.
    for (const minutes of [0, 5, 10]) {
      const now = at(DAY, "17:50") + 60 * 86_400_000 + minutes * 60_000;
      gym.syncedAt = iso(now);
      pruneGym(gym, now);
      expect(evaluateGym(gym, now)[0]).toMatchObject({ status: "kept", sessionId: "w1" });
    }
    expect(gym.plans[0].settled).toMatchObject({ status: "kept", sessionId: "w1" });
  });

  test("settling comes before pruning even when the Start check-in is a minute before the session", () => {
    const { gym } = planned();
    feed(gym, at(DAY, "19:30"), {
      checkins: [checkin("c1", "start", at(DAY, "17:59")), checkin("c1", "finish", at(DAY, "19:00"))],
      workouts: [workout("w1", "c1", at(DAY, "18:00"), at(DAY, "19:00"))],
    });
    // The cutoff (now - 60 days) falls between the check-in (17:59) and the session start (18:00).
    const now = at(DAY, "17:59") + 60 * 86_400_000 + 30_000;
    gym.syncedAt = iso(now);
    pruneGym(gym, now);
    expect(gym.plans[0].settled).toMatchObject({ status: "kept" });
    expect(statusAt(gym, now)).toEqual(["kept"]);
  });
});

describe("the gate", () => {
  test("a missed plan is an outstanding requirement with gym wording", () => {
    const state = emptyState(iso(at("2027-01-01", "05:00")));
    state.gym = planned().gym;
    state.gym.syncedAt = iso(at(DAY, "18:31"));
    const due = outstanding(state, at(DAY, "18:31"));
    expect(due.map((r) => r.kind)).toEqual(["gym"]);
    expect(lockedText(due)).toBe(
      "💪 gate armed: gym session planned Thu, Nov 5 18:00 (no Start at the gym by 18:30)\n" +
        "Finish a workout at the gym in Uplifting (at least 45 min and 6 sets; it counts once Uplifting syncs, and a workout started there holds the lock off for up to 4 h) to unlock, or reply BYPASS.",
    );
    expect(lockedText([{ slot: "x", kind: "shower", label: "shower photo" }, ...due]).split("\n")[1]).toBe(
      "Send a fresh photo and finish a workout at the gym in Uplifting (at least 45 min and 6 sets; it counts once Uplifting syncs, and a workout started there holds the lock off for up to 4 h) to unlock, or reply BYPASS.",
    );
  });
});
