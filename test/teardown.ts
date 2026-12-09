/**
 * Per-row teardown for the timing rows (dhg3 M4 r3): what a row started (a poller, a barrier) and
 * must not outlive it. `signal` asks it to stop; `join` settles once it has.
 */
export type Fixture = { label: string; signal: () => void; join: Promise<unknown> };
export type TeardownOptions = {
  /** True once nothing the row queued is left. */
  drained: () => boolean;
  /** Resets shared hooks and caches for the next row. */
  reset: () => void;
  deadlineMs?: number;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Signals every fixture to stop before awaiting any (a poller can be blocked behind a barrier),
 * joins them all against one deadline, then waits up to another deadline for the queue to drain.
 * The two deadlines (2 s each by default) stay inside bun's 5 s hook timeout. The reset always
 * runs. Anything left over, a join that threw, or a queue still busy fails the row as an
 * undrained fixture (r3b, Galileo G-M2, Hooke L3).
 */
export async function teardown(fixtures: Fixture[], { drained, reset, deadlineMs = 2_000 }: TeardownOptions): Promise<void> {
  const taken = fixtures.splice(0).reverse();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const problems: string[] = [];
    const expired = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), deadlineMs)));
    for (const f of taken) stop(f, problems);
    const joins = await Promise.all(
      taken.map((f) =>
        Promise.race([f.join.then(() => "ok", (e: unknown) => `${f.label}: ${message(e)}`), expired]).then((r) =>
          r === "late" ? `${f.label}: not stopped within ${deadlineMs} ms` : r,
        ),
      ),
    );
    problems.push(...joins.filter((r) => r !== "ok"));
    const end = Date.now() + deadlineMs;
    while (!drained() && Date.now() < end) await Bun.sleep(5);
    if (!drained()) problems.push(`the row's queue did not drain within ${deadlineMs} ms`);
    if (problems.length) throw new Error(`undrained fixture: ${problems.join("; ")}`);
  } finally {
    clearTimeout(timer);
    reset();
  }
}

function stop(f: Fixture, problems: string[]) {
  try {
    f.signal();
  } catch (e) {
    problems.push(`${f.label}: stop threw ${message(e)}`);
  }
}
