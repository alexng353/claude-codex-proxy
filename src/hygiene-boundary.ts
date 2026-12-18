/**
 * `nextBoundary` (dhg3 design-r5 §4.2.1): the first instant after `now` at which `armed` could
 * change with no state write, from a closed list of kinds. A release permit is granted only
 * when this is at least G away, so the gate cannot arm by the clock alone under an open permit.
 *
 * Each kind mirrors a time `armed` reads (hygiene.ts `outstanding`, `slotOpen`, `delayActive`,
 * `bypassActive`, `itemStopped`, `movedAway`, `moveLapsed`; gym.ts `gymOutstanding`). Every
 * time comparison reachable from `armed` is listed, with its kind, in hygiene-boundary.test.ts
 * (B-source): a new comparison with no kind fails that test.
 *
 * Extra values only make a permit wait longer, so the list is conservative: a value that may
 * not change `armed` (a start date, a gym freshness expiry) is included anyway.
 * Any value that does not parse makes the result unbounded (`null`): no permit, no fail-open.
 * Call it under the state's own zones (`withZones`).
 */
import { DEFAULT_GYM_SETTINGS, evaluateGym, FINISH_SYNC_MS, FRESH_READ_MS, LOCK_MAX_MS } from "./gym";
import { addDays, localTime, MORNING_MINUTE, moveDeadline, zonedTime, type GateState } from "./hygiene";

export type BoundaryKind =
  | "midnight"
  | "morning"
  | "start"
  | "delay"
  | "bypass"
  | "stop"
  | "move"
  | "lapse"
  | "gym"
  | "gym-fresh"
  | "zone";

/** Every candidate value by kind (tests and logs); NaN entries are kept so the caller sees them. */
export function boundaryValues(state: GateState, now: number): Array<{ kind: BoundaryKind; at: number }> {
  const out: Array<{ kind: BoundaryKind; at: number }> = [];
  const add = (kind: BoundaryKind, at: number) => out.push({ kind, at });
  const iso = (kind: BoundaryKind, value: string | null | undefined) => {
    if (value !== null && value !== undefined) add(kind, Date.parse(value));
  };
  const { day } = localTime(now);
  // B-midnight: yesterday's slots become overdue at the local day change.
  add("midnight", zonedTime(addDays(day, 1), 0));
  // B-morning: this morning's slots arm at 05:00 local (today's, or tomorrow's once past).
  add("morning", zonedTime(day, MORNING_MINUTE));
  add("morning", zonedTime(addDays(day, 1), MORNING_MINUTE));
  // B-start: the enforcement start dates.
  for (const value of [state.startsAt, state.weighInStartsAt, state.creatineStartsAt, state.walkStartsAt, state.pantoprazoleStartsAt])
    iso("start", value);
  // B-delay, B-bypass.
  iso("delay", state.delay?.until);
  iso("bypass", state.bypass?.until);
  // B-stop: cancellations and suspensions take effect at their `at`.
  for (const c of Object.values(state.cancellations ?? {})) iso("stop", c?.at);
  for (const s of state.suspensions ?? []) iso("stop", s.at);
  // B-move and B-lapse: a move counts from its `at`, locks from its `to`, lapses at its deadline.
  for (const m of state.moves ?? []) {
    iso("move", m.at);
    iso("move", m.to);
    // An unparsable `to` with no deadline makes moveDeadline throw (Invalid Date): unbounded.
    let deadline = Number.NaN;
    try {
      deadline = moveDeadline(m);
    } catch {}
    add("lapse", deadline);
  }
  // B-gym: plan start, deadline, failure, the end of a miss's lock, and travel pauses.
  const gym = state.gym;
  if (gym) {
    for (const r of evaluateGym(gym, now)) {
      iso("gym", r.plan.start);
      add("gym", r.deadline);
      if (r.failedAt !== undefined) add("gym", r.failedAt);
      add("gym", (r.failedAt ?? r.deadline) + LOCK_MAX_MS);
      // A late make-up hold (979ef31): the lock comes back when it ends.
      if (r.holdUntil !== undefined) add("gym", r.holdUntil);
    }
    for (const p of gym.pauses ?? []) {
      iso("gym", p.from);
      iso("gym", p.to);
      iso("gym", p.at);
    }
    // evaluateGym also reads a Start check-in from its `at` until its open hours end, and a
    // session from its start (data from the future never arrives, but the reads compare `now`).
    const maxOpenMin = gym.settings?.maxOpenMin ?? DEFAULT_GYM_SETTINGS.maxOpenMin;
    for (const c of gym.checkins ?? []) {
      iso("gym", c.at);
      add("gym", Date.parse(c.at) + maxOpenMin * 60_000);
      // A Finish holds a late make-up FINISH_SYNC_MS for its workout to sync.
      if (c.kind === "finish") add("gym", Date.parse(c.at) + FINISH_SYNC_MS);
    }
    for (const s of gym.sessions ?? []) iso("gym", s.start);
    // B-gym-fresh: a read goes stale (only ever an unlock; kept to stay conservative).
    if (gym.syncedAt) add("gym-fresh", Date.parse(gym.syncedAt) + FRESH_READ_MS);
  }
  // B-zone: a recorded zone change that starts in the future (Galileo L1: `from`).
  for (const z of state.zones ?? []) iso("zone", z.from);
  return out;
}

/** The earliest boundary after `now`; null when any value fails to parse or a read throws (unbounded). */
export function nextBoundary(state: GateState, now: number): number | null {
  let values: Array<{ at: number }>;
  try {
    values = boundaryValues(state, now);
  } catch {
    return null;
  }
  let next = Number.POSITIVE_INFINITY;
  for (const { at } of values) {
    if (!Number.isFinite(at)) return null;
    if (at > now && at < next) next = at;
  }
  return Number.isFinite(next) ? next : null;
}
