import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildClaudeArgs, closeIdleWorkers, withThinkingEnv, resolveEffort, runClaude, sessionKey } from "../src/claude";

// proxy-effort-none (prerequisite of Today's summary-haiku-switch): reasoning.effort
// "none" runs Claude with thinking off. The Claude CLI has no --effort for that; its
// MAX_THINKING_TOKENS=0 needs explicit disabled-thinking capability in CLI 2.1.302.
// A fake CLI records the child environment; server acceptance is checked separately.

const THINKING_ENV = ["CLAUDE_CODE_DISABLE_THINKING", "MAX_THINKING_TOKENS", "CLAUDE_CODE_MODEL_CAPABILITIES", "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING"];
let directory = "";
let capture = "";
const old: Record<string, string | undefined> = {};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "proxy-effort-none-"));
  capture = join(directory, "capture.jsonl");
  const executable = join(directory, "claude.js");
  await writeFile(
    executable,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const env = Object.fromEntries(${JSON.stringify(THINKING_ENV)}.map((k) => [k, process.env[k] ?? null]));
for await (const input of createInterface({ input: process.stdin })) {
  appendFileSync(process.env.EFFORT_CAPTURE, JSON.stringify({ pid: process.pid, args, env }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
    structured_output: { text: 'ok', tool_calls: [] } }) + '\\n');
}
`,
  );
  await chmod(executable, 0o755);
  for (const key of ["CLAUDE_BIN", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR", "EFFORT_CAPTURE", ...THINKING_ENV])
    old[key] = process.env[key];
  process.env.CLAUDE_BIN = executable;
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "config");
  process.env.EFFORT_CAPTURE = capture;
  // The proxy's own environment carries them, with values no worker may get: a none
  // worker must set its own (not inherit these), a thinking worker must get none.
  process.env.CLAUDE_CODE_DISABLE_THINKING = "parent-disable";
  process.env.MAX_THINKING_TOKENS = "4096";
  process.env.CLAUDE_CODE_MODEL_CAPABILITIES = "rejects_disabled_thinking";
  process.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING = "1";
});

afterAll(async () => {
  closeIdleWorkers();
  for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

type Record_ = { pid: number; args: string[]; env: Record<string, string | null> };

async function records(): Promise<Record_[]> {
  return (await readFile(capture, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const user = (text: string) => ({ role: "user", content: text });
const assistant = (text: string) => ({ role: "assistant", content: text });

test("effort none is accepted and launches with no --effort", () => {
  for (const model of ["claude-haiku-5-5", "haiku", "claude-opus-5-5"]) {
    const request = { model, input: "hello", reasoning: { effort: "none" } };
    expect(resolveEffort(request)).toBe("none");
    expect(buildClaudeArgs(request)).not.toContain("--effort");
  }
  // Stored sessions of a thinking run are never resumed for a none run.
  expect(sessionKey({ model: "haiku", input: "x", reasoning: { effort: "none" } }).effort).toBe("none");
  expect(sessionKey({ model: "haiku", input: "x" }).effort).toBe("");
  // Everything else as before.
  expect(buildClaudeArgs({ model: "haiku", input: "x", reasoning: { effort: "low" } })).toContain("--effort");
  expect(() => resolveEffort({ model: "haiku", input: "x", reasoning: { effort: "off" } })).toThrow(
    "Unsupported Claude effort",
  );
});

test("a none worker runs with thinking off and is never reused across thinking", async () => {
  const base = { model: "claude-haiku-5-5", instructions: "effort-none-test" };
  const none = { reasoning: { effort: "none" } };
  const first = [user("first")];
  // 1. none, fresh.
  await runClaude({ ...base, ...none, input: first });
  // 2. The same history continued with effort unset (the CLI default, which thinks).
  await runClaude({ ...base, input: [...first, assistant("ok"), user("second")] });
  // 3. That thinking history continued with none.
  await runClaude({
    ...base,
    ...none,
    input: [...first, assistant("ok"), user("second"), assistant("ok"), user("third")],
  });
  // 4. A none history continued with none: the same worker.
  const other = [user("other")];
  await runClaude({ ...base, ...none, input: other });
  await runClaude({ ...base, ...none, input: [...other, assistant("ok"), user("other again")] });

  const turns = await records();
  expect(turns.length).toBe(5);
  const thinkingOff = { CLAUDE_CODE_DISABLE_THINKING: null, MAX_THINKING_TOKENS: "0", CLAUDE_CODE_MODEL_CAPABILITIES: "-rejects_disabled_thinking", CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: null };
  const inherited = Object.fromEntries(THINKING_ENV.map((key) => [key, null]));
  const [one, two, three, four, five] = turns;
  expect(one.env).toEqual(thinkingOff);
  expect(one.args).not.toContain("--effort");
  expect(two.pid).not.toBe(one.pid);
  // A thinking worker gets none of these variables, even though the proxy's environment has them.
  expect(two.env).toEqual(inherited);
  expect(three.pid).not.toBe(two.pid);
  expect(three.pid).not.toBe(one.pid);
  expect(three.env).toEqual(thinkingOff);
  expect(four.env).toEqual(thinkingOff);
  expect(five.pid).toBe(four.pid);
});

test("a none worker turns thinking off when the proxy's environment has no thinking controls", async () => {
  const saved = THINKING_ENV.map((key) => [key, process.env[key]] as const);
  for (const key of THINKING_ENV) delete process.env[key];
  try {
    const before = (await records()).length;
    // Fresh: instructions no earlier worker had.
    await runClaude({
      model: "claude-haiku-5-5",
      instructions: "effort-none-clean-parent",
      reasoning: { effort: "none" },
      input: [user("clean parent")],
    });
    const turns = await records();
    expect(turns.length).toBe(before + 1);
    const fresh = turns.at(-1)!;
    expect(turns.slice(0, before).map((turn) => turn.pid)).not.toContain(fresh.pid);
    expect(fresh.env).toEqual({ CLAUDE_CODE_DISABLE_THINKING: null, MAX_THINKING_TOKENS: "0", CLAUDE_CODE_MODEL_CAPABILITIES: "-rejects_disabled_thinking", CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: null });
    expect(fresh.args).not.toContain("--effort");
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("every non-none effort strips inherited thinking controls without mutating the parent", () => {
  const parent = Object.fromEntries(THINKING_ENV.map((key) => [key, "1"]));
  for (const effort of [undefined, "low", "medium", "high", "xhigh", "max"]) {
    expect(withThinkingEnv({ ...parent, KEEP: "yes" }, effort)).toEqual({ KEEP: "yes" });
  }
  expect(Object.values(parent)).toEqual(THINKING_ENV.map(() => "1"));
});
