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

/** Stops and joins every fixture (newest first), waits for the queue to drain, then resets. */
export async function teardown(fixtures: Fixture[], { drained, reset }: TeardownOptions): Promise<void> {
  while (fixtures.length) {
    const f = fixtures.pop()!;
    f.signal();
    await f.join;
  }
  const end = Date.now() + 10_000;
  while (!drained()) {
    if (Date.now() > end) throw new Error("timed out waiting for the row's queue to drain");
    await Bun.sleep(5);
  }
  reset();
}
