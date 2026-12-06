/**
 * Bubble's pause of every Cairn Screen Time lock (Alex, 01:09 MST Dec 6: "I want to disable the
 * screen time locks we've set up in cairn. It's too much change ... all at once."). Nothing is
 * deleted: the phone keeps its picks and wake time, so one switch restores each lock.
 *
 * While paused, bedtime and adult-filter unlocks are granted without a phrase, a bypass or a
 * debt, and no switch (bedtime_enabled, gate_enabled, adult_filter_enabled) can be turned back on
 * from here until the pause is lifted. The adult filter's 00:00-to-wake window still holds: Cairn
 * enforces it on the phone until the off switch lands, so the reply says that instead. The
 * hygiene photo gate, its bypasses and debts, and the model-router gate are not paused. The
 * phone's own switches are not changed by the pause, and the offline passcode (Alex's own
 * channel) can still turn one back on.
 */
import type { GateState } from "./hygiene";

export type PauseEntry = { paused: boolean; at: string; by: string; reason: string };
/** The current setting (since `at`) and every change, oldest first. */
export type ScreenTimePause = PauseEntry & { history: PauseEntry[] };

const MAX_HISTORY = 200;

export const locksPaused = (state: GateState): boolean => state.screenTimePause?.paused === true;

/** What a paused lock says instead of counting anything. */
export const PAUSED_NOTE = "Screen Time locks are paused, so this counts no bypass and no debt.";

export function pauseRefusal(state: GateState): string {
  const p = state.screenTimePause!;
  return `Screen Time locks are paused (since ${p.at}: ${JSON.stringify(p.reason)}), so no lock can be turned back on. Lift the pause with screen_time_pause {paused: false} first.`;
}

/** Sets or lifts the pause; false when it already was that way, which changes nothing. */
export function setPause(state: GateState, paused: boolean, by: string, reason: string, now: number): boolean {
  const cur = state.screenTimePause;
  if ((cur?.paused ?? false) === paused) return false;
  const entry: PauseEntry = { paused, at: new Date(now).toISOString(), by, reason };
  state.screenTimePause = { ...entry, history: [...(cur?.history ?? []), entry].slice(-MAX_HISTORY) };
  return true;
}

export function describePause(p: PauseEntry | undefined): string {
  if (!p) return "Locks not paused (never paused).";
  return p.paused
    ? `Locks paused since ${p.at} by ${p.by}: ${JSON.stringify(p.reason)}. Bedtime and adult-filter unlocks count nothing; no switch can be turned back on until screen_time_pause {paused: false}.`
    : `Locks not paused (lifted ${p.at} by ${p.by}: ${JSON.stringify(p.reason)}).`;
}
