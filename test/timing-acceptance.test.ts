// dhg3 M4 Part A r3 (Nietzsche N-H1): the elapsed deadline is accepted only on a controlled
// quiet run with a complete raw set; anything else is reported unverified, never passed silently.
import { afterEach, expect, test } from "bun:test";
import { acceptance, adjusted, sampler, type Interval } from "./timing-acceptance";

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

// r3b (Galileo G-M3): net of its 1 ms wait this interval is 49.5 ms, inside the bound; only the
// raw comparison can fail it, so dropping that comparison turns this row red.
test("control: a quiet run with a 50.5 ms interval (1 ms of it run-queue wait, 49.5 ms net) fails on its raw time", () => {
  delete process.env.HYGIENE_TIMING_QUIET;
  expect(acceptance([{ raw: 50.5, wait: 1 }, { raw: 10, wait: 0 }], under50)).toMatchObject({ ok: false, elapsed: "verified" });
});

test("control: a quiet run within the bound passes, verified", () => {
  process.env.HYGIENE_TIMING_QUIET = "1";
  expect(acceptance([{ raw: 12, wait: 0.2 }, { raw: 10, wait: 0 }], under50)).toMatchObject({ ok: true, elapsed: "verified" });
});

// r3b (Galileo G-M1): a fake clock and run-queue counter. The 60 ms interval is a real block (no
// run-queue wait in it); 30 ms of wait falls right after the wall read that closes it, so it
// belongs to the next interval. Deducting it from the block (net 30 ms) would pass a real block.
test("sample boundary: run-queue wait after an interval's closing wall read is not deducted from it, so a real 60 ms block fails", () => {
  delete process.env.HYGIENE_TIMING_QUIET;
  let t = 0;
  let q = 0;
  let lastCall = "";
  let armed = false;
  const clock = () => {
    lastCall = "clock";
    return t;
  };
  const counter = () => {
    if (armed && lastCall === "clock") {
      armed = false;
      t += 30;
      q += 30;
    }
    lastCall = "counter";
    return q;
  };
  const s = sampler(clock, counter);
  t += 60;
  armed = true;
  s.sample();
  t += 10;
  s.sample();
  expect(s.intervals).toHaveLength(2);
  expect(adjusted(s.intervals[0]!)).toBe(60);
  expect(acceptance(s.intervals, under50).ok).toBe(false);
});

test("sampler control: wait inside an interval is deducted from that interval", () => {
  let t = 0;
  let q = 0;
  const s = sampler(() => t, () => q);
  t += 54;
  q += 6;
  s.sample();
  expect(s.intervals).toEqual([{ raw: 54, wait: 6 }]);
  expect(s.span()).toBe(54);
});
