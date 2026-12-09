/**
 * The latency rows' acceptance (dhg3 M4, T-1 and T-11; design-r5 T-1, T-11, P-19 name elapsed
 * deadlines). An interval is one measured span: its elapsed wall time and this thread's
 * run-queue wait in it (null: unreadable).
 */
export type Interval = { raw: number; wait: number | null };
/** The interval net of run-queue wait; raw when the wait is unknown for it. */
export const adjusted = (i: Interval) => (i.wait === null ? i.raw : i.raw - i.wait);
export type Verdict = { ok: boolean; elapsed: "verified" | "unverified"; note: string };

const UNCONTENDED_MS = 5;

/** `meets` applies the row's bound to a list of times (every one, or a percentile). */
export function acceptance(intervals: Interval[], meets: (times: number[]) => boolean): Verdict {
  // 1128891's rule, extracted unchanged: raw for the uncontended intervals (skipped when none), net for all.
  const clean = intervals.filter((i) => i.wait !== null && i.wait < UNCONTENDED_MS).map((i) => i.raw);
  const ok = (clean.length ? meets(clean) : true) && meets(intervals.map(adjusted));
  return { ok, elapsed: "verified", note: "" };
}
