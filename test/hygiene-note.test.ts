import { expect, test } from "bun:test";
import { noteText, zonedTime, type Debt } from "../src/hygiene";

const debt = (extra: Partial<Debt> = {}): Debt => ({
  id: "2026-11-09-1",
  at: new Date(zonedTime("2026-11-09", 6 * 60)).toISOString(),
  skipped: ["morning teeth photo"],
  items: ["morning-teeth"],
  status: "open",
  ...extra,
});

// Captured against d2537fb0 before changing noteText.
for (const [name, extra] of Object.entries({
  BYPASS: {},
  move: { source: "move", moveSlot: "2026-11-08/shower", itemsComplete: false },
  bedtime: { bedtime: true, items: [], skipped: ["bedtime"] },
  "phone filter": { kind: "adult-filter", items: [], skipped: ["adult-filter"] },
  "BYPASS over penance": { items: ["penance/2026-11-08-1"], skipped: ["penance photo"] },
}) as [string, Partial<Debt>][]) {
  test(`${name} note stays byte-identical`, () => {
    expect(noteText(debt(extra), "http://gate")).toMatchSnapshot();
  });
}

for (const items of [undefined, ["shower", "night-teeth", "gym/fixture", "penance/2026-11-08-1"]]) {
  const shield = debt({ id: "2026-11-09-shield-1", itemsComplete: false, items });
  const label = items ? "inferred items" : "no inferred items";
  test(`shield note identifies an Emergency tap (${label})`, () => {
    const note = noteText(shield, "http://gate");
    expect(note).toContain("Emergency tap");
    expect(note).not.toContain("replied BYPASS");
  });
  test(`shield note says a ruling skips nothing (${label})`, () => {
    expect(noteText(shield, "http://gate")).toContain("A ruling skips nothing");
  });
  test(`shield note names the current locking slot and skip endpoint (${label})`, () => {
    const note = noteText(shield, "http://gate");
    expect(note).toContain("GET http://gate/hygiene/status");
    expect(note).toContain("POST http://gate/hygiene/skip");
    expect(note).toContain('"target":"<that slot>"');
    expect(note).toContain("If you judge an item still locking excused");
  });
  test(`shield note gives no ineffective skip advice (${label})`, () => {
    const note = noteText(shield, "http://gate");
    expect(note).not.toMatch(/"?skip"?\s*:\s*true/);
    expect(note).not.toContain("or a list of item keys");
    expect(note).not.toContain("excuses the gym plans");
    expect(note).not.toContain("excuses only its faulty item");
    expect(note).not.toContain("retires that penance");
  });
}

test("shield note routes penance slots to their own ruling revision, never skip", () => {
  const note = noteText(debt({
    id: "2026-11-09-shield-1",
    itemsComplete: false,
    items: ["shower", "penance/2026-11-08-1"],
  }), "http://gate");
  expect(note).toContain('A penance slot (penance/<debt id>) cannot be skipped');
  expect(note).toContain('POST http://gate/hygiene/debt/<debt id>/revise {"verdict":"justified","reason":"<why>"}');
  expect(note).toContain("when Alex sends its accepted penance photo");
  expect(note).toContain("still unpaid and in penance status");
  expect(note).toContain("within 12 h of that penance's ruling");
  expect(note).toContain("for a non-penance slot only, POST http://gate/hygiene/skip");
});
