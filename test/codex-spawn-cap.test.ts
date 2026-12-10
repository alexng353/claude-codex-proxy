import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  CODEX_WEEKLY_CAP,
  __test,
  codexCapHeartbeat,
  codexSpawnCorrection,
  isCodexModel,
  noteAgentCodexStarts,
  spawnRefusal,
  type Refusal,
  type UsageAccount,
  type UsageReading,
} from "../src/codex-cap";
import type { ResponsesRequest } from "../src/types";

const H = 3_600_000;
const M = 60_000;
const NOW = 1_796_139_165_777;

const claude = (key: string, used: number, observedAgo = M): UsageAccount => ({
  provider: "claude",
  key,
  name: key,
  windows: [{ label: "week", used_percent: used, resets_at_ms: NOW + 50 * H }],
  observed_at_ms: NOW - observedAgo,
});
const codex = (used: number, patch: Partial<UsageAccount> = {}): UsageAccount => ({
  provider: "codex",
  key: "91a4",
  name: "Main · pro",
  windows: [{ label: "week", used_percent: used, resets_at_ms: NOW + 63 * H + 12 * M }],
  observed_at_ms: NOW - M,
  ...patch,
});
const dec1 = (used: number, patch: Partial<UsageAccount> = {}): UsageReading => ({
  accounts: [claude("work", 32), claude("default", 49), codex(used, patch)],
});

let logs: string[] = [];
let logSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  __test.reset();
  logs = [];
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});
afterEach(() => {
  logSpy.mockRestore();
  __test.reset();
});

test("the cap is Alex's Dec 1 80%, the daemon's CODEX_WEEKLY_CAP", () => {
  expect(CODEX_WEEKLY_CAP).toBe(80);
});

test("isCodexModel: gpt-* and codex* in any case; claude, empty and other names are not", () => {
  for (const model of ["gpt-6.1-sol", "GPT-5", "gpt-6-astra", "codex-mini", "Codex", " gpt-5 "]) expect(isCodexModel(model)).toBe(true);
  for (const model of ["claude-opus-5-5", "opus", "", "o3", "my-gpt-5", undefined, null, 5])
    expect(isCodexModel(model)).toBe(false);
});

test("the refusal names the %, the cap, the reset and the Claude accounts with headroom, least used first", () => {
  expect(spawnRefusal("gpt-6.1-sol", dec1(88), NOW)).toEqual({
    reason: "over_cap",
    percent: 88,
    text:
      "spawn_agent refused for model gpt-6.1-sol: Codex weekly is 88% (cap 80%), resets in 2d15h; " +
      "name a claude-* model (claude-work 32%, claude-default 49% used) or omit model.",
  });
  expect(spawnRefusal("gpt-6.1-sol", dec1(80), NOW)?.reason).toBe("over_cap");
  expect(spawnRefusal("gpt-6.1-sol", dec1(79.9), NOW)).toBeUndefined();
  expect(spawnRefusal("claude-opus-5-5", dec1(99), NOW)).toBeUndefined();
});

test("a reset over a day away reads in days", () => {
  const reading = { accounts: [codex(90, { windows: [{ label: "week", used_percent: 90, resets_at_ms: NOW + 50 * H }] })] };
  expect(spawnRefusal("gpt-5", reading, NOW)?.text).toContain("resets in 2d2h;");
});

test("Claude accounts without headroom, unread or stale are left out of the suggestion", () => {
  const reading = { accounts: [claude("work", 95), claude("old", 5, 40 * M), claude("default", 49), codex(88)] };
  expect(spawnRefusal("gpt-5", reading, NOW)?.text).toContain("name a claude-* model (claude-default 49% used) or omit model.");
  expect(spawnRefusal("gpt-5", { accounts: [claude("work", 95), codex(88)] }, NOW)?.text).toContain(
    "name a claude-* model (no Claude account has weekly headroom) or omit model.",
  );
});

test("stale or unreadable Codex usage counts as over the cap (fail closed), with the reason", () => {
  const cases: Array<[UsageReading, Refusal["reason"], string]> = [
    [dec1(10, { observed_at_ms: NOW - 31 * M }), "stale", "Codex weekly usage is stale (observed 31m ago)"],
    [dec1(10, { observed_at_ms: undefined }), "stale", "Codex weekly usage is stale (no observation time)"],
    [dec1(10, { note: "usage stale" }), "stale", "Codex weekly usage is stale (usage stale)"],
    [dec1(10, { failed: true }), "unreadable", "Codex weekly usage is unreadable (read failed)"],
    [dec1(10, { windows: [] }), "unreadable", "Codex weekly usage is unreadable (no weekly window)"],
    [dec1(10, { windows: [{ label: "week", used_percent: 10, resets_at_ms: NOW - 1 }] }), "stale", "Codex weekly usage is stale (its window reset"],
    [{ accounts: [claude("work", 32)] }, "unreadable", "Codex weekly usage is unreadable (no Codex usage report)"],
    [{ error: "today-daemon read-usage exited 1" }, "unreadable", "Codex weekly usage is unreadable (today-daemon read-usage exited 1)"],
  ];
  for (const [reading, reason, text] of cases) {
    const refusal = spawnRefusal("gpt-6.1-sol", reading, NOW);
    expect(refusal?.reason).toBe(reason);
    expect(refusal?.text).toContain(`spawn_agent refused for model gpt-6.1-sol: ${text}`);
    expect(refusal?.text).toContain("which counts as over the 80% cap;");
    expect(refusal?.text).toEndWith("or omit model.");
  }
});

/**
 * The cap's rise over the last 24 h before the weekly reset (Alex, Dec 9). Today's daemon
 * decides on the same formula: keep this table the same as CAP_TABLE in its
 * crates/today-daemon/src/model_policy.rs. [ms to the reset (null: not reported), % used,
 * the cap a refusal names (null: the start is allowed)].
 */
const CAP_TABLE: Array<[number | null, number, string | null]> = [
  [48 * H, 79.9, null],
  [48 * H, 80, "80"],
  [24 * H, 79.9, null],
  [24 * H, 80, "80"],
  [12 * H, 87.4, null],
  [12 * H, 87.5, "87.5"],
  [4 * H, 92.4, null],
  [4 * H, 92.5, "92.5"],
  [4 * H, 92.6, "92.5"],
  [1 * H, 94.37, null],
  [1 * H, 94.375, "94.4"],
  [1 * M, 94.9, null],
  [1 * M, 95, "95"],
  [null, 79.9, null],
  [null, 80, "80"],
];
const weekAt = (used: number, left: number | null): Partial<UsageAccount> => ({
  windows: [{ label: "week", used_percent: used, resets_at_ms: left === null ? null : NOW + left }],
});

for (const [left, used, cap] of CAP_TABLE) {
  const when = left === null ? "no reset reported" : left < H ? `${left / M} min left` : `${left / H} h left`;
  test(`${when}: ${used}% is ${cap === null ? "allowed" : `refused at the ${cap}% cap`}`, () => {
    const refusal = spawnRefusal("gpt-6.1-sol", dec1(used, weekAt(used, left)), NOW);
    if (cap === null) expect(refusal).toBeUndefined();
    else {
      expect(refusal?.reason).toBe("over_cap");
      expect(refusal?.text).toContain(`(cap ${cap}%), reset`);
    }
  });
}

test("a reset that is now or past, or a stale report near the reset, never gets the raised cap", () => {
  const cases: Partial<UsageAccount>[] = [
    weekAt(10, 0),
    weekAt(10, -H),
    { ...weekAt(10, H), observed_at_ms: NOW - 31 * M },
    { ...weekAt(10, H), observed_at_ms: NOW + 1 },
  ];
  for (const patch of cases) {
    const refusal = spawnRefusal("gpt-6.1-sol", dec1(10, patch), NOW);
    expect(refusal?.reason).toBe("stale");
    expect(refusal?.text).toContain("which counts as over the 80% cap;");
  }
});

const TOOLS: ResponsesRequest = {
  model: "sonnet",
  input: "x",
  tools: [{ type: "function", name: "spawn_agent", parameters: { type: "object" } }],
};
const call = (model?: string) => ({ name: "spawn_agent", arguments: JSON.stringify({ message: "m", ...(model ? { model } : {}) }) });

test("the read is cached for a minute", async () => {
  let reads = 0;
  let clock = NOW;
  __test.setReader(async () => {
    reads++;
    return dec1(70).accounts!;
  });
  __test.setClock(() => clock);
  expect(await codexSpawnCorrection(TOOLS, [call("gpt-5")])).toBeUndefined();
  clock += 59_000;
  expect(await codexSpawnCorrection(TOOLS, [call("gpt-5")])).toBeUndefined();
  expect(reads).toBe(1);
  clock += 2_000;
  await codexSpawnCorrection(TOOLS, [call("gpt-5")]);
  expect(reads).toBe(2);
});

test("each refusal logs one structured line; the heartbeat reports %, starts and refusals since the last one", async () => {
  __test.setReader(async () => dec1(88).accounts!);
  __test.setClock(() => NOW);
  const correction = await codexSpawnCorrection(TOOLS, [call("gpt-6.1-sol"), call()], "thread-1");
  expect(correction?.message).toContain("spawn_agent refused for model gpt-6.1-sol: Codex weekly is 88% (cap 80%)");
  expect(correction?.failure).toContain("spawn_agent refused for model gpt-6.1-sol");
  const refused = logs.filter((line) => line.includes("codexSpawnRefused"));
  expect(refused).toHaveLength(1);
  expect(JSON.parse(refused[0]).codexSpawnRefused).toEqual({
    threadId: "thread-1",
    tool: "spawn_agent",
    model: "gpt-6.1-sol",
    reason: "over_cap",
    codexWeeklyPercent: 88,
    capPercent: 80,
    resetsAt: new Date(NOW + 63 * H + 12 * M).toISOString(),
  });

  // A start is a gpt/codex spawn that went out; a claude or no-model spawn is not one.
  noteAgentCodexStarts(TOOLS, [call("gpt-5"), call("claude-opus-5-5"), call(), { name: "exec_command", arguments: '{"model":"gpt-5"}' }]);
  logs = [];
  const beat = await codexCapHeartbeat();
  expect(beat).toEqual({ codexWeeklyPercent: 88, capPercent: 80, codexUsage: "ok", agentCodexStarts: 1, refusals: 1, sinceMs: 0 });
  expect(logs).toEqual([JSON.stringify({ codexCapHeartbeat: beat })]);
  const next = await codexCapHeartbeat();
  expect(next).toMatchObject({ agentCodexStarts: 0, refusals: 0 });
});

test("the refusal line and the heartbeat log the cap in force", async () => {
  __test.setReader(async () => dec1(93, weekAt(93, 4 * H)).accounts!);
  __test.setClock(() => NOW);
  await codexSpawnCorrection(TOOLS, [call("gpt-6.1-sol")]);
  const refused = logs.filter((line) => line.includes("codexSpawnRefused"));
  expect(JSON.parse(refused[0]).codexSpawnRefused).toMatchObject({ codexWeeklyPercent: 93, capPercent: 92.5 });
  expect(await codexCapHeartbeat()).toMatchObject({ codexWeeklyPercent: 93, capPercent: 92.5 });
});

test("the heartbeat says why when Codex usage is not usable", async () => {
  __test.setReader(async () => {
    throw new Error("socket refused");
  });
  expect(await codexCapHeartbeat()).toMatchObject({ codexWeeklyPercent: null, capPercent: 80, codexUsage: "unreadable: socket refused" });
});
