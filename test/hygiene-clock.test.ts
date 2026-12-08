/**
 * dhg3 CL-1, the proxy half (design-r5 §4.2, E3): `monoMs()` is the first field of
 * /proc/uptime (CLOCK_BOOTTIME, suspend included), machine-wide and never decreasing. The
 * daemon half (`boot_now()` within 50 ms of the same field) comes with M4.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { monoMs } from "../src/hygiene-run";

const uptimeMs = () => Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;

test("CL-1: monoMs is /proc/uptime's first field (within 50 ms), not a per-process clock", () => {
  const before = uptimeMs();
  const mono = monoMs();
  const after = uptimeMs();
  expect(mono).toBeGreaterThanOrEqual(before - 50);
  expect(mono).toBeLessThanOrEqual(after + 50);
});

test("CL-1: monoMs never decreases over 10,000 reads", () => {
  let previous = monoMs();
  for (let i = 0; i < 10_000; i++) {
    const next = monoMs();
    expect(next >= previous).toBe(true);
    previous = next;
  }
});

test("CL-1 control: two reads 1 s apart differ by 1 s +- 50 ms", async () => {
  const a = monoMs();
  await Bun.sleep(1_000);
  expect(Math.abs(monoMs() - a - 1_000)).toBeLessThanOrEqual(50);
});
