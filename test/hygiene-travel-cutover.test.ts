import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyState, setZoneHistory } from "../src/hygiene";
import { loadState, recordTravelActivation, startWakeRetries, resetGateCache, setGateDeps, handleHygieneRoute } from "../src/hygiene-gate";

// Version adapter: on the frozen release this executes its documented activate-while-A-serves
// and restore-backup-before-stopping-B procedures. New releases exercise the shipped helper.
async function cutover(options: any) {
  const modulePath = join(import.meta.dir, "../src/hygiene-travel-cutover.ts");
  if (existsSync(modulePath)) return (await import(modulePath)).cutoverTravelState(options);
  if (options.mode === "rollback") writeFileSync(options.statePath, readFileSync(options.backupPath));
  else await options.activate();
  await options.quiesce();
}
const saved = process.env.HYGIENE_GATE_STATE;
afterEach(() => { if (saved === undefined) delete process.env.HYGIENE_GATE_STATE; else process.env.HYGIENE_GATE_STATE = saved; resetGateCache(); setGateDeps({}); setZoneHistory(undefined); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "travel-cutover-"));
  const statePath = join(dir, "state.json"), backupPath = join(dir, "backup.json");
  process.env.HYGIENE_GATE_STATE = statePath;
  let now = Date.parse("2026-12-14T23:29:00Z");
  setGateDeps({ now: () => now, wake: async () => "sent", classify: async () => { throw Error("no model calls"); } });
  const state = emptyState("2026-10-01T00:00:00Z");
  state.zones = [{ zone: "Asia/Tokyo", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-13T23:00:00Z" }, { zone: "America/Vancouver", from: "2026-12-13T23:30:00Z", seenAt: "2026-12-13T23:30:00Z" }];
  const read = () => JSON.parse(readFileSync(statePath, "utf8"));
  const store = (s: any) => { writeFileSync(statePath, JSON.stringify(s)); resetGateCache(); };
  store(state); writeFileSync(backupPath, JSON.stringify(state));
  return { statePath, backupPath, read, store, time: (n: number) => { now = n; } };
}
for (const direction of ["remove before expiry", "add before and remove after expiry"]) test(`cutover fences old skip writers: ${direction}`, async () => {
  const f = fixture();
  const skip = { day: "2026-12-13", item: "shower", at: "2026-12-14T22:00:00Z", by: "Bubble", reason: "travel" };
  if (direction === "remove before expiry") { const s = f.read(); s.skips = [skip]; f.store(s); }
  let stopped = false;
  await cutover({ ...f, backupPath: `${f.backupPath}.prepare`, mode: "activate", activate: recordTravelActivation, quiesce: async () => {
    // A's queued operations complete before its process/timers stop. Only A's legacy list is written.
    if (direction.startsWith("add")) { const s = f.read(); s.skips = [skip]; f.store(s); }
    const s = f.read(); s.skips = []; f.store(s);
    f.time(Date.parse("2026-12-14T23:31:00Z")); stopped = true;
  } });
  expect(stopped).toBe(true);
  const url = new URL("http://localhost/hygiene/status");
  await handleHygieneRoute(new Request(url), url);
  expect(f.read().skipIntervals).toEqual([]);
  expect(f.read().debts).toEqual([]); // Completed pre-activation windows are never billed.
  expect(f.read().travelChargeFrom).toBe("2026-12-14T23:31:00.000Z");
});

test("rollback keeps post-backup proof ruling and skip with writers stopped", async () => {
  const f = fixture(); await recordTravelActivation();
  const s = f.read();
  s.filled["2026-12-13/shower"] = "2026-12-14T23:29:01Z";
  s.images.push({ sha256: "post-backup", dhash: null, at: "2026-12-14T23:29:01Z", source: { thread: "test", key: "proof" }, kind: "shower", verdict: "accepted", slot: "2026-12-13/shower" });
  s.debts.push({ id: "post-backup", at: "2026-12-14T23:29:02Z", status: "justified", reason: "ruled after backup", skipped: [], items: [] });
  s.skips = [{ day: "2026-12-13", item: "night-teeth", at: "2026-12-14T23:29:03Z", by: "Bubble", reason: "after backup" }];
  f.store(s);
  const stopRetries = startWakeRetries(1);
  let stopped = false;
  await cutover({ ...f, mode: "rollback", quiesce: async () => { await stopRetries(); stopped = true; } });
  await Bun.sleep(20);
  expect(stopped).toBe(true);
  resetGateCache(); const restored = loadState(); // Previous version's first read must retain compatible data.
  expect(restored.filled).toEqual(s.filled);
  expect(restored.images).toEqual(s.images);
  expect(restored.debts).toEqual(s.debts);
  expect(restored.skips).toEqual(s.skips);
  expect(restored.travelChargeFrom).toBeUndefined();
  expect(restored.travelWindows).toBeUndefined();
});


test("a failed fence cannot activate or restore anything", async () => {
  for (const mode of ["activate", "rollback"]) {
    const f = fixture(); const before = readFileSync(f.statePath, "utf8");
    await expect(cutover({ ...f, mode, activate: recordTravelActivation, quiesce: async () => { throw Error("writer still running"); } })).rejects.toThrow("writer still running");
    expect(readFileSync(f.statePath, "utf8")).toBe(before);
  }
});

test("rollback refuses a still-held state lock without changing current facts", async () => {
  const f = fixture(); const before = readFileSync(f.statePath, "utf8");
  const holder = Bun.spawn(["nice", "python3", "-c", "import fcntl,sys; f=open(sys.argv[1],'a'); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.read(1)", `${f.statePath}.lock`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  await holder.stdout.getReader().read();
  try {
    await expect(cutover({ ...f, mode: "rollback", quiesce: async () => {} })).rejects.toThrow("state lock");
    expect(readFileSync(f.statePath, "utf8")).toBe(before);
  } finally { holder.stdin.write("x"); holder.stdin.end(); await holder.exited; }
});
