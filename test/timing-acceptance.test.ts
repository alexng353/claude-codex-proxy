// dhg3 M4 Part A r3 (Nietzsche N-H1): the elapsed deadline is accepted only on a controlled
// quiet run with a complete raw set; anything else is reported unverified, never passed silently.
import { afterEach, expect, test } from "bun:test";
import { acceptance, type Interval } from "./timing-acceptance";

const under50 = (times: number[]) => times.every((t) => t < 50);
const saved = process.env.HYGIENE_TIMING_QUIET;
afterEach(() => {
  if (saved === undefined) delete process.env.HYGIENE_TIMING_QUIET;
  else process.env.HYGIENE_TIMING_QUIET = saved;
});

test("a loaded run (54 ms raw, 6 ms of it run-queue wait) passes on the net figure but its elapsed criterion is unverified", () => {
  delete process.env.HYGIENE_TIMING_QUIET;
  const loaded: Interval[] = [{ raw: 54, wait: 6 }, { raw: 10, wait: 0 }];
  const verdict = acceptance(loaded, under50);
  expect(verdict).toMatchObject({ ok: true, elapsed: "unverified" });
  expect(verdict.note).toContain("UNVERIFIED");
});

test("a controlled quiet run (HYGIENE_TIMING_QUIET=1) that turns out loaded fails: the elapsed criterion must be verified there", () => {
  process.env.HYGIENE_TIMING_QUIET = "1";
  expect(acceptance([{ raw: 54, wait: 6 }, { raw: 10, wait: 0 }], under50).ok).toBe(false);
});

test("an interval with an unknown run-queue wait makes the raw set incomplete: unverified", () => {
  delete process.env.HYGIENE_TIMING_QUIET;
  expect(acceptance([{ raw: 10, wait: null }, { raw: 10, wait: 0 }], under50)).toMatchObject({ ok: true, elapsed: "unverified" });
});

test("control: a quiet run with a 54 ms interval fails on its raw time", () => {
  expect(acceptance([{ raw: 54, wait: 0.5 }, { raw: 10, wait: 0 }], under50)).toMatchObject({ ok: false, elapsed: "verified" });
});

test("control: a quiet run within the bound passes, verified", () => {
  process.env.HYGIENE_TIMING_QUIET = "1";
  expect(acceptance([{ raw: 12, wait: 0.2 }, { raw: 10, wait: 0 }], under50)).toMatchObject({ ok: true, elapsed: "verified" });
});
