import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { emptyState, noteText, slotLabel, zonedTime, type Debt, type GateState } from "../src/hygiene";
import { flushWakes, loadState, readStateUncached, gateStatus, handleHygieneRoute, resetGateCache, setGateDeps } from "../src/hygiene-gate";

const DAY = "2026-11-28";
const at = (minute: number) => zonedTime(DAY, minute);
const iso = (ms: number) => new Date(ms).toISOString();
const P = "bedtime-1795801383756-52";
const B = `${DAY}-53`;
let dir: string;
const now = at(270);
const saved = process.env.HYGIENE_GATE_STATE;
const path = () => process.env.HYGIENE_GATE_STATE!;

const call = async (route: string, body: unknown) => {
  const url = new URL(`http://localhost/hygiene/${route}`);
  const res = (await handleHygieneRoute(new Request(url, { method: "POST", body: JSON.stringify(body) }), url)) ?? new Response(null, { status: 404 });
  return { status: res.status, body: (await res.json()) as any };
};
const read = (): GateState => JSON.parse(readFileSync(path(), "utf8"));
const debt = (id: string) => read().debts.find((d) => d.id === id)!;
const penanceDue = () => gateStatus().outstanding.filter((r: any) => r.kind === "penance").map((r: any) => r.slot);

function write(extra: (s: GateState) => void = () => {}) {
  const state = emptyState(iso(at(1)));
  const penanceDebt: Debt = {
    id: P,
    at: iso(at(43)),
    skipped: ["bedtime"],
    items: [],
    bedtime: true,
    status: "penance",
    reason: "00:43 unlock",
    reasonClass: "other",
    ruledAt: iso(at(90)),
    penance: { description: "photo of you outside on a short walk", setAt: iso(at(90)) },
  };
  const bypassDebt: Debt = {
    id: B,
    at: iso(at(103)),
    skipped: ["penance photo: photo of you outside on a short walk"],
    items: [`penance/${P}`],
    status: "open",
  };
  state.debts = [penanceDebt, bypassDebt];
  extra(state);
  writeFileSync(path(), JSON.stringify(state));
  resetGateCache();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-penance-retire-"));
  process.env.HYGIENE_GATE_STATE = join(dir, "state.json");
  setGateDeps({ now: () => now, wake: async () => "sent", fixStatus: () => "open" });
  write();
});
afterEach(async () => {
  await flushWakes();
  setGateDeps({});
  resetGateCache();
  if (saved === undefined) delete process.env.HYGIENE_GATE_STATE;
  else process.env.HYGIENE_GATE_STATE = saved;
  rmSync(dir, { recursive: true, force: true });
});

for (const legacy of [true, false]) {
  test(`unjustified ruling never arms the gate (legacy field: ${legacy})`, async () => {
    write(s => { s.debts = [s.debts[1]]; });
    const result = await call(`debt/${B}/resolve`, {
      verdict: "unjustified", reason: "no exception", ...(legacy ? { penance: "walk" } : {}),
    });
    expect(result.status).toBe(200);
    expect({ armed: gateStatus().armed, due: penanceDue(), status: debt(B).status })
      .toEqual({ armed: false, due: [], status: "unjustified" });
    expect(debt(B).reason).toBe("no exception");
    expect(debt(B).penance).toBeUndefined();
  });
}

test("legacy unpaid task clears on first load only, preserving paid history", () => {
  write(s => {
    const paid = structuredClone(s.debts[0]);
    paid.id = "paid";
    paid.status = "paid";
    paid.penance!.paidAt = iso(now);
    s.debts = [s.debts[0], paid];
  });
  const paid = read().debts[1];
  const first = loadState();
  expect({ armed: gateStatus().armed, due: penanceDue(), status: first.debts[0].status })
    .toEqual({ armed: false, due: [], status: "unjustified" });
  expect(gateStatus().openDebts).toEqual([]);
  expect(first.debts[0].reason).toBe("00:43 unlock");
  expect(first.debts[0].penance).toBeUndefined();
  expect(first.debts[0].history?.map(h => h.note)).toEqual(["penance system removed Dec 24 (Alex)"]);
  expect(first.debts[1]).toEqual(paid);
  const bytes = readFileSync(path(), "utf8");
  expect(read().debts).toEqual(first.debts);
  resetGateCache();
  expect(loadState().debts).toEqual(first.debts);
  expect(readFileSync(path(), "utf8")).toBe(bytes);
});

test("historical proofs and bypasses keep their audit data without advertising a task", () => {
  write(s => {
    s.images.push({
      sha256: "a".repeat(64), at: iso(now), dhash: null, source: { thread: "old", key: "proof" },
      kind: "penance", slot: `penance/${P}`, verdict: "accepted",
    });
  });
  expect(readStateUncached().debts[0].status).toBe("unjustified");
  const status = gateStatus();
  expect(status.lastProofs).toEqual([]);
  expect(status.openDebts.map(d => d.id)).toEqual([B]);
  expect(JSON.stringify(status.openDebts)).not.toContain("penance");
  expect(noteText(debt(B), "http://gate")).not.toContain("penance");
  expect(slotLabel(read().images[0].slot!)).toBe("penance");
});
