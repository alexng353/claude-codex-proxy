/**
 * The latency rows' acceptance (dhg3 M4, T-1 and T-11; design-r5 T-1, T-11, P-19 name elapsed
 * deadlines). An interval is one measured span: its elapsed wall time and this thread's
 * run-queue wait in it (null: unreadable).
 */
export type Interval = { raw: number; wait: number | null };
/** The interval net of run-queue wait; raw when the wait is unknown for it. */
export const adjusted = (i: Interval) => (i.wait === null ? i.raw : i.raw - i.wait);
export type Verdict = { ok: boolean; elapsed: "verified" | "unverified"; note: string };

/** A quiet interval: no other task kept this thread off the CPU for more than this. */
export const QUIET_WAIT_MS = 2;
const fmt = (i: Interval) => `raw ${i.raw.toFixed(1)} ms, run-queue wait ${i.wait === null ? "unknown" : `${i.wait.toFixed(1)} ms`}`;

/**
 * `meets` applies the row's bound to a list of times (every one, or a percentile).
 * - A **quiet** run: every interval's wait known and under QUIET_WAIT_MS, so the raw set is
 *   complete. The elapsed deadline is checked on the raw times as measured (verified), and the
 *   net times too.
 * - Otherwise the elapsed criterion is **unverified** and said so in `note`; the row is checked
 *   on the net times only (what the code itself took: any real block, sleep or I/O stays in them).
 *   With HYGIENE_TIMING_QUIET=1 (a run that was meant to be controlled and quiet) it fails.
 */
export function acceptance(intervals: Interval[], meets: (times: number[]) => boolean): Verdict {
  const net = meets(intervals.map(adjusted));
  const loud = intervals.filter((i) => i.wait === null || i.wait >= QUIET_WAIT_MS);
  if (intervals.length && !loud.length) {
    const worst = [...intervals].sort((a, b) => b.raw - a.raw)[0]!;
    return { ok: meets(intervals.map((i) => i.raw)) && net, elapsed: "verified", note: `quiet run, worst interval ${fmt(worst)}` };
  }
  const worstNet = [...intervals].sort((a, b) => adjusted(b) - adjusted(a))[0];
  const note =
    `elapsed criterion UNVERIFIED: not a quiet run (${loud.length} of ${intervals.length} intervals had run-queue wait >= ${QUIET_WAIT_MS} ms or unknown); ` +
    `checked net of run-queue wait, worst ${worstNet ? `${adjusted(worstNet).toFixed(1)} ms (${fmt(worstNet)})` : "none"}`;
  return { ok: net && process.env.HYGIENE_TIMING_QUIET !== "1", elapsed: "unverified", note };
}

/**
 * Splits a span into intervals at each `sample()`: wall time from `clock`, this thread's
 * run-queue wait from `counter` (cumulative ms; null when unreadable). `span()` is the wall time
 * from the first read to the latest sample.
 *
 * Both counter reads of an interval sit inside its two wall reads, as `timed()` does (r3b, Galileo
 * G-M1): wait counted for an interval happened in it. Wait that falls between a wall read and the
 * counter read next to it stays in raw and is never deducted, so the net figure can only overstate
 * the code's own time, never hide a block.
 */
export function sampler(clock: () => number, counter: () => number | null) {
  const intervals: Interval[] = [];
  const first = clock();
  let last = first;
  let start = counter();
  const sample = () => {
    const end = counter();
    const now = clock();
    intervals.push({ raw: now - last, wait: end === null || start === null ? null : Math.max(0, end - start) });
    last = now;
    start = counter();
  };
  return { intervals, sample, span: () => last - first };
}
