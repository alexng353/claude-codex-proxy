// dhg3 M4 r3b (Galileo G-M2, Hooke L3): teardown signals every stop before awaiting any, joins
// against a deadline, always resets, and fails the row when a fixture or the queue is left over.
import { expect, test } from "bun:test";
import { teardown, type Fixture } from "./teardown";

type Outcome = { value: true } | { error: string } | { hung: true };
/** Settles within `ms` or reports hung (so a hang is a red row, not a test timeout). */
const within = (p: Promise<unknown>, ms = 1_500): Promise<Outcome> =>
  Promise.race([
    p.then(
      () => ({ value: true }) as const,
      (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
    ),
    Bun.sleep(ms).then(() => ({ hung: true }) as const),
  ]);
/** The rejection message, or a description of what happened instead. */
const errorOf = (o: Outcome) => ("error" in o ? o.error : JSON.stringify(o));
function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
/** A fixture whose join settles when it is signalled (or never, with `stuck`). */
function fixture(label: string, signals: string[], how: "ok" | "stuck" | "throws" = "ok"): Fixture & { joined: () => boolean } {
  const d = deferred();
  let joined = false;
  const join = d.promise.then(() => (joined = true));
  join.catch(() => {});
  return {
    label,
    signal: () => {
      signals.push(label);
      if (how === "ok") d.resolve();
      if (how === "throws") d.reject(new Error(`${label} boom`));
    },
    join,
    joined: () => joined,
  };
}

test("a join that never settles: teardown fails as an undrained fixture by its deadline, every stop signalled, the reset run", async () => {
  const signals: string[] = [];
  let resets = 0;
  const fixtures = [fixture("stuck", signals, "stuck"), fixture("poller", signals)];
  const outcome = await within(teardown(fixtures, { drained: () => true, reset: () => resets++, deadlineMs: 200 }));
  expect(errorOf(outcome)).toContain("undrained fixture");
  expect(errorOf(outcome)).toContain("stuck");
  expect(signals.sort()).toEqual(["poller", "stuck"]);
  expect(resets).toBe(1);
  expect(fixtures).toHaveLength(0);
});

test("a join that throws: the other fixtures are still stopped and joined, the reset runs, and teardown fails naming it", async () => {
  const signals: string[] = [];
  let resets = 0;
  const other = fixture("barrier", signals);
  const outcome = await within(teardown([other, fixture("bad", signals, "throws")], { drained: () => true, reset: () => resets++, deadlineMs: 200 }));
  expect(errorOf(outcome)).toContain("undrained fixture");
  expect(errorOf(outcome)).toContain("bad boom");
  expect(signals.sort()).toEqual(["bad", "barrier"]);
  expect(other.joined()).toBe(true);
  expect(resets).toBe(1);
});

test("every stop is signalled before any join is awaited (a join that ends only once another fixture is stopped)", async () => {
  const signals: string[] = [];
  let resets = 0;
  const earlier = fixture("barrier", signals);
  // The newest fixture's join waits on the earlier one's stop, as a poller blocked behind a barrier does.
  const newest: Fixture = { label: "poller", signal: () => signals.push("poller"), join: earlier.join };
  const t = Date.now();
  const outcome = await within(teardown([earlier, newest], { drained: () => true, reset: () => resets++, deadlineMs: 1_000 }));
  expect(outcome).toEqual({ value: true });
  expect(Date.now() - t).toBeLessThan(500);
  expect(resets).toBe(1);
});

test("a queue that does not drain fails teardown as an undrained fixture by its deadline, and the reset still runs", async () => {
  let resets = 0;
  const outcome = await within(teardown([], { drained: () => false, reset: () => resets++, deadlineMs: 200 }));
  expect(errorOf(outcome)).toContain("undrained fixture");
  expect(resets).toBe(1);
});

test("control: stopped fixtures and an empty queue pass, with one reset", async () => {
  const signals: string[] = [];
  let resets = 0;
  const fixtures = [fixture("a", signals), fixture("b", signals)];
  expect(await within(teardown(fixtures, { drained: () => true, reset: () => resets++, deadlineMs: 200 }))).toEqual({ value: true });
  expect(signals.sort()).toEqual(["a", "b"]);
  expect(resets).toBe(1);
  expect(fixtures).toHaveLength(0);
});
