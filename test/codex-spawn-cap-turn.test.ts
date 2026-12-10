import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAccountState } from "../src/accounts";
import { closeIdleWorkers, runClaude } from "../src/claude";
import type { ResponsesRequest } from "../src/types";

// The Codex spawn cap (q spawn-agent-codex-cap, Alex Dec 1): a Claude turn's
// spawn_agent with a gpt-*/codex-* model is answered locally with a tool error while
// Codex weekly is at or over its cap (80%, rising to 95% over the last day), or its usage is stale or unreadable. Usage comes
// from a fake `today-daemon read-usage`, the same command the proxy runs live.

type Call = { name: string; arguments: string };
type Step = { text: string; tool_calls?: Call[] };

const TOOLS: ResponsesRequest["tools"] = [
  { type: "function", name: "exec_command", parameters: { type: "object" } },
  { type: "function", name: "spawn_agent", parameters: { type: "object" } },
  {
    type: "namespace",
    name: "multi_agent_v1",
    tools: [{ type: "function", name: "spawn_agent", parameters: { type: "object" } }],
  },
];
const H = 3_600_000;
const M = 60_000;

let root = "";
let saved: Record<string, string | undefined> = {};
let logs: string[] = [];
let logSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codex-spawn-cap-"));
  saved = Object.fromEntries(
    ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "TODAY_DAEMON_BIN"].map((key) => [key, process.env[key]]),
  );
  await mkdir(join(root, "base"));
  await mkdir(join(root, "state"));
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  process.env.PROXY_STATE_DIR = join(root, "state");
  closeIdleWorkers();
  resetAccountState();
  logs = [];
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(async () => {
  logSpy.mockRestore();
  closeIdleWorkers();
  resetAccountState();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

/** A fake Claude Code that plays `steps`, one per stdin message (the last repeats). */
async function fakeClaude(steps: Step[]): Promise<{ messages: () => Promise<string[]> }> {
  const fake = join(root, `fake-${crypto.randomUUID()}.mjs`);
  const inbox = join(root, `inbox-${crypto.randomUUID()}`);
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const steps = ${JSON.stringify(steps)};
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const content = JSON.parse(line).message.content;
  appendFileSync(${JSON.stringify(inbox)}, JSON.stringify(content.map((block) => block.text ?? "").join("")) + "\\n");
  const step = steps[Math.min(count++, steps.length - 1)];
  const output = { text: step.text, tool_calls: step.tool_calls ?? [] };
  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_so_" + count, name: "StructuredOutput", input: output }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
}
`);
  await chmod(fake, 0o755);
  process.env.CLAUDE_BIN = fake;
  return {
    messages: async () =>
      (await readFile(inbox, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}

type Usage = { codex?: number; observedAgoMs?: number; resetInMs?: number };

/** A fake today-daemon whose read-usage answers like the live one on Dec 1; `null` fails. */
async function fakeDaemon(usage: Usage | null): Promise<{ calls: () => Promise<number> }> {
  const dir = join(root, `daemon-${crypto.randomUUID()}`);
  await mkdir(dir);
  const bin = join(dir, "today-daemon");
  const calls = join(dir, "calls");
  const now = Date.now();
  const report = usage && {
    kind: "usage",
    accounts: [
      { provider: "claude", key: "work", name: "work", windows: [{ label: "week", used_percent: 32.0, resets_at_ms: now + 120 * H }], observed_at_ms: now - M, active: true },
      { provider: "claude", key: "default", name: "default", windows: [{ label: "week", used_percent: 49.0, resets_at_ms: now + 31 * H }], observed_at_ms: now - M },
      { provider: "antigravity", key: "f5eb", name: "Google subscription", windows: [], note: "Remaining quota unknown." },
      {
        provider: "codex",
        key: "91a4",
        name: "Main · pro",
        windows: [{ label: "week", used_percent: usage.codex ?? 88, resets_at_ms: now + (usage.resetInMs ?? 39 * H + 30_000) }],
        observed_at_ms: now - (usage.observedAgoMs ?? M),
      },
    ],
  };
  await writeFile(join(dir, "usage.json"), JSON.stringify(report, null, 2));
  await writeFile(
    bin,
    `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$1" = read-usage ] || exit 2\n${report ? `cat ${JSON.stringify(join(dir, "usage.json"))}` : "echo 'daemon: socket refused' >&2; exit 1"}\n`,
  );
  await chmod(bin, 0o755);
  process.env.TODAY_DAEMON_BIN = bin;
  return { calls: async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length };
}

const spawn = (model?: string, name = "spawn_agent"): Call => ({
  name,
  arguments: JSON.stringify({ message: "review the diff", ...(model === undefined ? {} : { model }) }),
});

const ask = () =>
  runClaude({ model: "sonnet", input: "start a reviewer", tools: TOOLS, prompt_cache_key: crypto.randomUUID() });

const calls = (output: { toolCalls: Call[] }) => output.toolCalls.map(({ name, arguments: args }) => ({ name, arguments: args }));
const refusals = () =>
  logs.filter((line) => line.includes('"codexSpawnRefused"')).map((line) => JSON.parse(line).codexSpawnRefused);

test("gpt-6.1-sol at 85% is refused locally with the %, the reset and the Claude accounts; the retry passes", async () => {
  await fakeDaemon({ codex: 85 });
  const fake = await fakeClaude([
    { text: "", tool_calls: [spawn("gpt-6.1-sol")] },
    { text: "", tool_calls: [spawn()] },
  ]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn()]);
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("<tool_error>");
  expect(messages[1]).toContain("No tool calls were executed.");
  expect(messages[1]).toContain(
    "spawn_agent refused for model gpt-6.1-sol: Codex weekly is 85% (cap 80%), resets in 1d15h; " +
      "name a claude-* model (claude-work 32%, claude-default 49% used) or omit model.",
  );
  expect(refusals()).toEqual([
    expect.objectContaining({ tool: "spawn_agent", model: "gpt-6.1-sol", codexWeeklyPercent: 85, reason: "over_cap" }),
  ]);
});

test("at exactly 80% a gpt spawn is refused (>=, not >)", async () => {
  await fakeDaemon({ codex: 80 });
  const fake = await fakeClaude([
    { text: "", tool_calls: [spawn("gpt-6.1-sol")] },
    { text: "", tool_calls: [spawn("claude-opus-5-5")] },
  ]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn("claude-opus-5-5")]);
  expect((await fake.messages())[1]).toContain("Codex weekly is 80% (cap 80%)");
});

test("4 h before the reset the cap is 92.5%: a gpt spawn at 92% goes out, at 93% it is refused", async () => {
  await fakeDaemon({ codex: 92, resetInMs: 4 * H + 30_000 });
  const under = await fakeClaude([{ text: "", tool_calls: [spawn("gpt-6.1-sol")] }]);
  expect(calls(await ask())).toEqual([spawn("gpt-6.1-sol")]);
  expect(await under.messages()).toHaveLength(1);
  closeIdleWorkers();
  await fakeDaemon({ codex: 93, resetInMs: 4 * H + 30_000 });
  const over = await fakeClaude([
    { text: "", tool_calls: [spawn("gpt-6.1-sol")] },
    { text: "", tool_calls: [spawn()] },
  ]);
  expect(calls(await ask())).toEqual([spawn()]);
  expect((await over.messages())[1]).toContain("Codex weekly is 93% (cap 92.5%), resets in 4h0m; ");
});

test("gpt-6.1-sol at 70% passes unchanged", async () => {
  await fakeDaemon({ codex: 70 });
  const fake = await fakeClaude([{ text: "", tool_calls: [spawn("gpt-6.1-sol")] }]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn("gpt-6.1-sol")]);
  expect(await fake.messages()).toHaveLength(1);
  expect(refusals()).toEqual([]);
});

test("claude-opus-5-5 at 95% passes unchanged", async () => {
  await fakeDaemon({ codex: 95 });
  const fake = await fakeClaude([{ text: "", tool_calls: [spawn("claude-opus-5-5")] }]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn("claude-opus-5-5")]);
  expect(await fake.messages()).toHaveLength(1);
});

test("a spawn with no model at 95% passes unchanged", async () => {
  await fakeDaemon({ codex: 95 });
  const fake = await fakeClaude([{ text: "", tool_calls: [spawn()] }]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn()]);
  expect(await fake.messages()).toHaveLength(1);
});

test("stale Codex usage refuses a gpt spawn and passes a claude one", async () => {
  await fakeDaemon({ codex: 10, observedAgoMs: 31 * M });
  const fake = await fakeClaude([
    { text: "", tool_calls: [spawn("gpt-6.1-sol")] },
    { text: "", tool_calls: [spawn("claude-opus-5-5")] },
  ]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn("claude-opus-5-5")]);
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("spawn_agent refused for model gpt-6.1-sol: Codex weekly usage is stale");
  expect(messages[1]).toContain("counts as over the 80% cap");
  expect(refusals()).toEqual([expect.objectContaining({ model: "gpt-6.1-sol", reason: "stale" })]);
});

test("unreadable usage (the daemon fails) refuses a gpt spawn", async () => {
  await fakeDaemon(null);
  const fake = await fakeClaude([
    { text: "", tool_calls: [spawn("gpt-6.1-sol")] },
    { text: "", tool_calls: [spawn()] },
  ]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn()]);
  const messages = await fake.messages();
  expect(messages[1]).toContain("spawn_agent refused for model gpt-6.1-sol: Codex weekly usage is unreadable");
  expect(messages[1]).toContain("or omit model.");
  expect(refusals()).toEqual([expect.objectContaining({ model: "gpt-6.1-sol", reason: "unreadable" })]);
});

test("a namespaced multi_agent_v1.spawn_agent with codex-* is refused too, case-insensitively", async () => {
  await fakeDaemon({ codex: 88 });
  const fake = await fakeClaude([
    { text: "", tool_calls: [spawn("Codex-Mini", "multi_agent_v1.spawn_agent")] },
    { text: "", tool_calls: [spawn(undefined, "multi_agent_v1.spawn_agent")] },
  ]);
  const output = await ask();
  expect(calls(output)).toEqual([spawn(undefined, "multi_agent_v1.spawn_agent")]);
  expect((await fake.messages())[1]).toContain("spawn_agent refused for model Codex-Mini");
});

test("a model that keeps spawning gpt after the corrections ends the turn with the refusal; nothing is emitted", async () => {
  await fakeDaemon({ codex: 88 });
  const fake = await fakeClaude([{ text: "", tool_calls: [spawn("gpt-6.1-sol")] }]);
  const error = await ask().then(
    () => undefined,
    (cause: Error) => cause,
  );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toContain("spawn_agent refused for model gpt-6.1-sol: Codex weekly is 88% (cap 80%)");
  expect(await fake.messages()).toHaveLength(3);
});

test("usage is read at most once a minute, and only for a gpt/codex spawn", async () => {
  const daemon = await fakeDaemon({ codex: 70 });
  await fakeClaude([{ text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }, spawn("claude-opus-5-5")] }]);
  await ask();
  expect(await daemon.calls()).toBe(0);
  closeIdleWorkers();
  await fakeClaude([{ text: "", tool_calls: [spawn("gpt-6.1-sol")] }]);
  await ask();
  closeIdleWorkers();
  await ask();
  expect(await daemon.calls()).toBe(1);
});
