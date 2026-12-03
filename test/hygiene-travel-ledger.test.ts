import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateSlots, emptyState, setZoneHistory } from "../src/hygiene";
import { gateStatus, handleHygieneRoute, loadState, noteDeviceZone, resetGateCache, setGateDeps, startWakeRetries } from "../src/hygiene-gate";

let clock: number;
let path: string;
let oldPath: string | undefined;
const read = () => JSON.parse(readFileSync(path, "utf8"));
const store = (state: unknown) => { writeFileSync(path, JSON.stringify(state)); resetGateCache(); };
const status = async () => {
  const url = new URL("http://localhost/hygiene/status");
  return (await (await handleHygieneRoute(new Request(url), url))!.json()) as any;
};
beforeEach(() => {
  oldPath = process.env.HYGIENE_GATE_STATE;
  path = join(mkdtempSync(join(tmpdir(), "travel-ledger-")), "state.json");
  process.env.HYGIENE_GATE_STATE = path;
  clock = Date.parse("2026-12-13T14:45:00Z");
  setGateDeps({ now: () => clock, wake: async () => "sent", classify: async () => { throw new Error("no model calls in ledger tests"); } });
  const s = emptyState("2026-12-01T00:00:00Z");
  s.zones = [{ zone: "Asia/Tokyo", from: "2026-11-01T00:00:00Z", seenAt: new Date(clock).toISOString() }];
  store(s);
});
afterEach(() => {
  if (oldPath === undefined) delete process.env.HYGIENE_GATE_STATE;
  else process.env.HYGIENE_GATE_STATE = oldPath;
  resetGateCache(); setGateDeps({}); setZoneHistory(undefined);
});

test("legacy JSON loads unchanged and startup durably activates once", async () => {
  const before = read();
  expect(loadState()).toEqual(before);
  expect(read()).toEqual(before);
  await startWakeRetries(60_000)();
  expect(read().travelChargeFrom).toBe(new Date(clock).toISOString());
  const first = read().travelChargeFrom;
  resetGateCache(); clock += 3600_000;
  await startWakeRetries(60_000)();
  expect(read().travelChargeFrom).toBe(first);
});

test("backdated midnight arms stay held and charge instead of becoming excused", async () => {
  await startWakeRetries(60_000)();
  clock = Date.parse("2026-12-13T15:50:00Z"); // 00:50 JST, after midnight armed Dec 13's pair.
  const s = read();
  s.filled["2026-12-12/shower"] = new Date(clock - 3600_000).toISOString();
  s.filled["2026-12-12/night-teeth"] = new Date(clock - 3600_000).toISOString();
  store(s);
  await noteDeviceZone("America/Vancouver");
  expect(gateStatus().outstanding).toEqual([]);
  expect(gateStatus().dueToday.filter(r => r.slot.startsWith("2026-12-13/")).map(r => r.slot).sort()).toEqual(["2026-12-13/morning-teeth", "2026-12-13/night-teeth", "2026-12-13/shower"]);
  clock += 24 * 3600_000;
  await status();
  expect(read().debts.filter((d: any) => d.source === "travel").map((d: any) => d.travelSlot).sort()).toEqual(["2026-12-13/morning-teeth", "2026-12-13/night-teeth", "2026-12-13/shower"]);
});

test("westward flip freezes the arm and a second flip cannot clear or duplicate its debt", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const departure = read(); departure.zones[0].seenAt = new Date(clock).toISOString(); store(departure);
  await startWakeRetries(60_000)();
  const original = read().slotArms?.["2026-12-13/shower"];
  expect(original).toMatchObject({ at: "2026-12-13T15:00:00.000Z", zone: "Asia/Tokyo" });
  clock += 30 * 60_000;
  await noteDeviceZone("America/Vancouver");
  expect(read().slotArms?.["2026-12-13/shower"]).toEqual(original);
  clock += 60_000;
  await noteDeviceZone("Asia/Tokyo");
  clock += 24 * 3600_000;
  await status();
  const debts = read().debts.filter((d: any) => d.source === "travel");
  expect(debts.map((d: any) => d.travelSlot).sort()).toEqual(["2026-12-13/night-teeth", "2026-12-13/shower", "2026-12-14/morning-teeth"]);
  resetGateCache(); await status();
  expect(read().debts.filter((d: any) => d.source === "travel")).toEqual(debts);
});

test("clock rewind cannot revive aged-out photos inside travel", async () => {
  clock = Date.parse("2026-12-14T00:00:00Z");
  const departure = read(); departure.zones[0].seenAt = new Date(clock).toISOString(); store(departure);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000;
  await noteDeviceZone("America/Vancouver");
  expect(gateStatus().outstanding).toEqual([]);
});

test("known grant survives a long outage and pruned history without a billing horizon", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const departure = read(); departure.zones[0].seenAt = new Date(clock).toISOString(); store(departure);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000;
  await noteDeviceZone("America/Vancouver");
  const before = read();
  expect(before.travelWindows.map((w: any) => w.knownAt)).toEqual(["2026-11-01T00:00:00.000Z", "2026-12-13T23:30:00.000Z"]);
  clock += 420 * 86400_000;
  const pruned = read(); pruned.zones = [pruned.zones.at(-1)]; store(pruned);
  await status();
  expect(read().travelWindows).toEqual(before.travelWindows);
  expect(read().debts.filter((d: any) => d.source === "travel").map((d: any) => d.travelSlot).sort()).toEqual(["2026-12-13/night-teeth", "2026-12-13/shower", "2026-12-14/morning-teeth"]);
});

test("old serving writer's skip removal cannot erase the skip at expiry", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString();
  s.skips = [{ day: "2026-12-13", item: "shower", at: new Date(clock).toISOString(), by: "Bubble", reason: "travel" }]; store(s);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000; await noteDeviceZone("America/Vancouver");
  clock += 24 * 3600_000 + 60_000;
  const peer = read(); peer.skips = []; store(peer); // A knows only the current skip list.
  await status();
  expect(read().travelSettled.find((r: any) => r.slot === "2026-12-13/shower").outcome).toBe("exempt");
  expect(read().skipIntervals.find((r: any) => r.item === "shower").to).toBe(new Date(clock).toISOString());
});

test("old serving writer's real zone report is ingested once after handoff", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString(); store(s);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000;
  const peer = read();
  peer.zones.push({ zone: "America/Vancouver", from: new Date(clock).toISOString(), seenAt: new Date(clock).toISOString() }); store(peer);
  await status();
  expect(read().travelWindows.map((w: any) => w.knownAt)).toEqual(["2026-11-01T00:00:00.000Z", new Date(clock).toISOString()]);
  clock += 24 * 3600_000 + 60_000;
  await status();
  expect(read().debts.filter((d: any) => d.source === "travel").map((d: any) => d.travelSlot).sort()).toEqual(["2026-12-13/night-teeth", "2026-12-13/shower", "2026-12-14/morning-teeth"]);
});


test("backdated morning photos remain payable on the destination's previous date", async () => {
  clock = Date.parse("2026-12-13T19:45:00Z"); // 04:45 JST Dec 14.
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString();
  s.weighInStartsAt = s.creatineStartsAt = s.walkStartsAt = s.startsAt; store(s);
  await startWakeRetries(60_000)();
  clock += 65 * 60_000; await noteDeviceZone("America/Vancouver");
  expect(gateStatus().outstanding).toEqual([]);
  const state = loadState();
  expect(candidateSlots(state, "weight", clock)).toEqual(["2026-12-14/morning-weight"]);
  expect(candidateSlots(state, "creatine", clock)).toEqual(["2026-12-14/morning-creatine"]);
  expect(candidateSlots(state, "walk", clock)).toEqual(["2026-12-14/morning-walk-start"]);
});

test("validated serving writer proof reconciles an existing travel charge", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString(); store(s);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000; await noteDeviceZone("America/Vancouver");
  const end = clock + 24 * 3600_000;
  clock = end + 60_000; await status();
  const peer = read();
  const name = "2026-12-13/shower";
  peer.filled[name] = new Date(clock).toISOString();
  peer.images.push({ sha256: "peer-proof", dhash: null, at: new Date(clock).toISOString(), sentAt: new Date(end - 60_000).toISOString(), capturedAt: new Date(end - 120_000).toISOString(), travelTimingValidated: true, source: { thread: "cairn", key: "peer-proof" }, slot: name, kind: "shower", verdict: "accepted" });
  store(peer); await status();
  expect(read().debts.find((d: any) => d.travelSlot === name).status).toBe("justified");
  expect(read().travelSettled.find((r: any) => r.slot === name).outcome).toBe("charged");
});

test("later zone history correction cannot move a frozen arm into a suspension", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString(); store(s);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000; await noteDeviceZone("America/Vancouver");
  const corrected = read();
  corrected.zones = [{ zone: "America/Vancouver", from: "2026-11-01T00:00:00Z", seenAt: new Date(clock).toISOString() }];
  corrected.suspensions = [{ item: "shower", at: "2026-12-14T06:55:00Z", resolvedAt: "2026-12-14T07:05:00Z", debtId: "test", fixRef: { kind: "q", id: "test" } }]; store(corrected);
  clock = Date.parse("2026-12-14T10:00:00Z");
  expect(candidateSlots(loadState(), "shower", clock)).toEqual(["2026-12-13/shower", "2026-12-14/shower"]);
});


test("departure morning is held without locking and settles once", async () => {
  clock = Date.parse("2026-12-13T16:00:00Z"); // Vancouver 09:00.
  const s = read();
  s.zones = [{ zone: "America/Vancouver", from: s.startsAt, seenAt: new Date(clock).toISOString() }];
  s.weighInStartsAt = s.creatineStartsAt = s.walkStartsAt = s.startsAt;
  store(s); await startWakeRetries(60_000)();
  clock += 15 * 60_000; await noteDeviceZone("America/Halifax");
  expect(read().travelWindows).toHaveLength(1);
  expect(gateStatus().outstanding).toEqual([]);
  const morning = ["morning-creatine", "morning-teeth", "morning-walk", "morning-weight"].map(x => `2026-12-13/${x}`);
  expect(read().travelWindows[0].heldSlots.filter((x: string) => x.includes("/morning-"))).toEqual(morning);
  clock += 24 * 3600_000; await status();
  expect(read().debts.filter((d: any) => d.travelSlot?.includes("/morning-")).map((d: any) => d.travelSlot)).toEqual(morning);
});

test("activation after window end preserves still-live morning exemptions", async () => {
  clock = Date.parse("2026-12-04T18:00:00Z"); // Halifax 14:00, expiry 12:15.
  const s = read();
  s.zones = [
    { zone: "America/Vancouver", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-03T16:00:00Z" },
    { zone: "America/Halifax", from: "2026-12-03T16:15:00Z", seenAt: "2026-12-03T16:15:00Z" },
  ];
  store(s);
  const before = gateStatus().outstanding;
  expect(before).toEqual([]);
  await startWakeRetries(60_000)();
  expect(gateStatus().outstanding).toEqual(before);
  resetGateCache(); await startWakeRetries(60_000)();
  expect(gateStatus().outstanding).toEqual(before);
  expect(read().debts).toEqual([]);
});

test("backdated weight opens at its own five am arm", async () => {
  clock = Date.parse("2026-12-13T19:45:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString(); s.weighInStartsAt = s.startsAt; store(s);
  await startWakeRetries(60_000)();
  clock += 65 * 60_000; await noteDeviceZone("America/Vancouver");
  expect(candidateSlots(loadState(), "weight", clock, Date.parse("2026-12-13T19:59:00Z"))).toEqual([]);
  expect(candidateSlots(loadState(), "weight", clock, Date.parse("2026-12-13T20:00:00Z"))).toEqual(["2026-12-14/morning-weight"]);
});

test("legacy shower without validated capture provenance keeps its ruling", async () => {
  clock = Date.parse("2026-12-13T23:00:00Z");
  const s = read(); s.zones[0].seenAt = new Date(clock).toISOString(); store(s);
  await startWakeRetries(60_000)();
  clock += 30 * 60_000; await noteDeviceZone("America/Vancouver");
  const end = clock + 24 * 3600_000;
  clock = end + 60_000; await status();
  const peer = read();
  const name = "2026-12-13/shower";
  const debt = peer.debts.find((d: any) => d.travelSlot === name);
  debt.status = "penance"; debt.penance = { description: "ten push-ups", kind: "exercise" };
  peer.filled[name] = new Date(clock).toISOString();
  peer.images.push({ sha256: "peer-proof", dhash: null, at: new Date(clock).toISOString(), sentAt: new Date(end - 60_000).toISOString(), source: { thread: "cairn", key: "peer-proof" }, slot: name, kind: "shower", verdict: "accepted" });
  store(peer); await status();
  expect(read().debts.find((d: any) => d.travelSlot === name).status).toBe("penance");
  expect(read().travelSettled.find((r: any) => r.slot === name).outcome).toBe("charged");
});

test("activation during travel holds a still-live departure morning", async () => {
  clock = Date.parse("2026-12-03T17:00:00Z");
  const s = read();
  s.zones = [
    { zone: "America/Vancouver", from: "2026-11-01T00:00:00Z", seenAt: "2026-12-03T16:00:00Z" },
    { zone: "America/Halifax", from: "2026-12-03T16:15:00Z", seenAt: "2026-12-03T16:15:00Z" },
  ];
  store(s); await startWakeRetries(60_000)();
  expect(gateStatus().outstanding).toEqual([]);
  expect(read().travelWindows.at(-1).heldSlots).toEqual(["2026-12-02/night-teeth", "2026-12-02/shower", "2026-12-03/morning-teeth"]);
});
