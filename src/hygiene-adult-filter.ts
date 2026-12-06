/** Adult filtering has its own phrase and grant. There is deliberately no agent approval path. */
import { knownZone, recordBypass, type GateState } from "./hygiene";
import { ensurePhrase, matchesPhrase, retire } from "./bypass-phrase";
import { PAUSED_NOTE, locksPaused } from "./hygiene-pause";
import { wallTime } from "./zone";

const MIN = 60_000;

/**
 * From 00:00 until the morning unlock on the phone's wall clock no adult pause is granted or
 * handed out (Alex, 2026-11-29). The clock is the latest Screen Time report's zone and wake time.
 */
type PhoneClock = { zone: string; wake: number };

function phoneClock(state: GateState): PhoneClock | null {
  const r = state.screenTime?.at(-1);
  if (!r || typeof r.time_zone !== "string" || !knownZone(r.time_zone)) return null;
  if (!Number.isInteger(r.wake_minute) || r.wake_minute < 0 || r.wake_minute >= 1440) return null;
  return { zone: r.time_zone, wake: r.wake_minute };
}

/** By wall clock, so a DST change (or a zone that skips 00:00) moves the instants, not the rule. */
function inHardWindow(ms: number, clock: PhoneClock): boolean {
  const w = wallTime(ms, clock.zone);
  return w.hour * 60 + w.minute < clock.wake;
}

/** The first whole minute in [from, to) inside the window. Grants last 15 minutes; a day bounds the search. */
function hardWindowStart(from: number, to: number, clock: PhoneClock): number | undefined {
  const end = Math.min(to, from + 1440 * MIN);
  for (let t = Math.ceil(from / MIN) * MIN; t < end; t += MIN) if (inHardWindow(t, clock)) return t;
  return undefined;
}

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** Why no pause can be had now, or null. Without a known zone it fails closed. */
export function adultHardBlock(state: GateState, now: number): string | null {
  const clock = phoneClock(state);
  if (!clock) return "Adult sites stay blocked: Cairn hasn't reported its time zone, so it may be past midnight there.";
  return inHardWindow(now, clock) ? `Adult sites stay blocked until ${hhmm(clock.wake)}.` : null;
}

/**
 * A stored grant, cut at the next 00:00 and never handed out inside the window. Bubble's pause
 * doesn't lift the window: Cairn enforces it on the phone until the filter's off switch lands.
 */
export function adultFilterUnlockUntil(state: GateState, now: number): string | undefined {
  const until = state.adultFilter?.unlockUntil;
  const end = Date.parse(until ?? "");
  if (!until || !(end > now) || adultHardBlock(state, now)) return undefined;
  const cut = hardWindowStart(now, end, phoneClock(state)!);
  return cut === undefined ? until : new Date(cut).toISOString();
}

const PAUSED_BLOCK_NOTE =
  "Screen Time locks are paused and this counts nothing, but Cairn keeps this block on the phone until the adult filter's off switch reaches it.";

export function bypassAdultFilter(state: GateState, phrase: unknown, now: number, words: () => string) {
  if (typeof phrase !== "string" || !phrase.trim() || phrase.length > 200)
    return { ok: false as const, statusCode: 400, error: "phrase must be 1-200 characters" };
  const paused = locksPaused(state);
  // Before any phrase is minted or bypass counted: a refusal here costs nothing.
  const blocked = adultHardBlock(state, now);
  if (blocked) return { ok: true as const, granted: false, message: paused ? `${blocked} ${PAUSED_BLOCK_NOTE}` : blocked };
  const active = adultFilterUnlockUntil(state, now);
  if (active) return { ok: true as const, granted: true, message: `Adult filter unlocked until ${active}.${paused ? ` ${PAUSED_NOTE}` : ""}` };
  const filter = state.adultFilter ??= {};
  // Paused by Bubble: no phrase to type and nothing counted; the grant ends at 00:00 as on the phone.
  if (paused) {
    const cut = hardWindowStart(now, now + 15 * MIN, phoneClock(state)!);
    filter.unlockUntil = new Date(cut ?? now + 15 * MIN).toISOString();
    return { ok: true as const, granted: true, message: `Adult filter unlocked until ${filter.unlockUntil}. ${PAUSED_NOTE}` };
  }
  const challenge = ensurePhrase(filter, [`adult-filter/${new Date(now).toISOString().slice(0, 10)}`], now, words);
  if (!matchesPhrase(phrase, challenge.words))
    return { ok: true as const, granted: false, message: `Type BYPASS ${challenge.words} to unlock the adult filter for 15 minutes. This counts as a bypass.` };
  const at = new Date(now).toISOString();
  recordBypass(state, at, "adult-filter");
  state.debts.push({ id: `phone-bypass-${now}-${state.bypass.count}`, at, kind: "adult-filter", skipped: ["adult-filter"], items: [], status: "open" });
  const cut = hardWindowStart(now, now + 15 * MIN, phoneClock(state)!);
  filter.unlockUntil = new Date(cut ?? now + 15 * MIN).toISOString();
  retire(filter);
  return { ok: true as const, granted: true, message: `Adult filter unlocked until ${filter.unlockUntil}.` };
}
