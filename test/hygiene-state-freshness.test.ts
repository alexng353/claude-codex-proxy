import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyState } from "../src/hygiene";
import { loadState, noteDeviceZone, resetGateCache, setGateDeps } from "../src/hygiene-gate";

const now = Date.parse("2026-12-03T18:00:00Z");
let path: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.HYGIENE_GATE_STATE;
  path = join(mkdtempSync(join(tmpdir(), "hygiene-freshness-")), "state.json");
  process.env.HYGIENE_GATE_STATE = path;
  setGateDeps({ now: () => now, wake: async () => "sent" });
  resetGateCache();
  writeFileSync(path, JSON.stringify(emptyState(new Date(now).toISOString())));
});
afterEach(() => {
  if (previous === undefined) delete process.env.HYGIENE_GATE_STATE;
  else process.env.HYGIENE_GATE_STATE = previous;
  setGateDeps({});
  resetGateCache();
});

test("a writer keeps a peer's same-mtime rename update", async () => {
  // Whole-second timestamps make the collision deterministic on every filesystem.
  utimesSync(path, now / 1000, now / 1000);
  loadState();
  const stamp = statSync(path).mtimeMs;
  const peer = JSON.parse(readFileSync(path, "utf8"));
  peer.filled["2026-12-03/morning-teeth"] = new Date(now).toISOString();
  writeFileSync(`${path}.peer`, JSON.stringify(peer));
  utimesSync(`${path}.peer`, now / 1000, now / 1000);
  renameSync(`${path}.peer`, path);
  expect(statSync(path).mtimeMs).toBe(stamp);
  await noteDeviceZone("America/Vancouver");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.filled).toEqual(peer.filled);
  expect(saved.zones).toEqual([{ zone: "America/Vancouver", from: new Date(now).toISOString(), seenAt: new Date(now).toISOString() }]);
});

test("an old-shape writer preserves an unknown top-level field", async () => {
  const future = { version: 2, settlements: [{ slot: "2026-12-01/shower", outcome: "exempt" }] };
  const initial = { ...emptyState(new Date(now).toISOString()), futureTravelLedger: future };
  writeFileSync(path, JSON.stringify(initial));
  // Emulate a version that constructs only its known state shape for the write.
  const clone = globalThis.structuredClone;
  const oldShape = spyOn(globalThis, "structuredClone").mockImplementation((value: any, options?: any) => {
    const result = clone(value, options);
    if (result && typeof result === "object" && "startsAt" in result) delete result.futureTravelLedger;
    return result;
  });
  try {
    await noteDeviceZone("America/Vancouver");
  } finally {
    oldShape.mockRestore();
  }
  const saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.futureTravelLedger).toEqual(future);
  expect(saved.zones).toHaveLength(1);
});
