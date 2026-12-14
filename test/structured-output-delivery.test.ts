import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAccountState } from "../src/accounts";
import { handleRequest } from "../src/app";
import { closeIdleWorkers, runClaude, systemPrompt } from "../src/claude";

// memory-summary-haiku-502: Haiku answered tool-less memory summaries in prose and
// never called StructuredOutput, even after Claude Code's own enforce nudge. The
// proxy threw "invalid structured output" and the daemon got a bare 502.

/** A fake CLI that answers in prose for the first `proseTurns` turns, then via StructuredOutput. */
async function withFake(
  proseTurns: number,
  run: (paths: { state: string; seen: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "claude-delivery-"));
  const saved = Object.fromEntries(["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR"]
    .map((key) => [key, process.env[key]]));
  const base = join(root, "base");
  const state = join(root, "state");
  const seen = join(root, "seen.jsonl");
  const fake = join(root, "fake.mjs");
  await mkdir(base);
  await mkdir(state);
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(${JSON.stringify(seen)}, line + "\\n");
  turn++;
  const say = (content) => console.log(JSON.stringify({ type: "assistant", message: { content } }));
  if (turn <= ${proseTurns}) {
    const prose = "I can't call the StructuredOutput tool here, so here is the line: 12|assistant: merged.";
    say([{ type: "text", text: prose }]);
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: prose }));
  } else {
    say([{ type: "tool_use", name: "StructuredOutput", input: { text: "12|assistant: merged.", tool_calls: [] } }]);
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "12|assistant: merged.", tool_calls: [] } }));
  }
}
`);
  await chmod(fake, 0o755);
  closeIdleWorkers();
  resetAccountState();
  process.env.CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.PROXY_STATE_DIR = state;
  try {
    await run({ state, seen });
  } finally {
    closeIdleWorkers();
    resetAccountState();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const summaryRequest = () => ({
  model: "claude-haiku-5-5",
  input: "Compress this message into one memory line. Output just the line.",
  reasoning: { effort: "none" },
});

const turnsSeen = async (seen: string) =>
  (await readFile(seen, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("a prose-only answer gets one correction and is delivered", async () => {
  await withFake(1, async ({ seen }) => {
    const output = await runClaude(summaryRequest());
    expect(output.text).toBe("12|assistant: merged.");
    expect(output.toolCalls).toEqual([]);
    const turns = await turnsSeen(seen);
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[1])).toContain("StructuredOutput");
  });
});

test("a model that keeps answering in prose fails once, with its own category and message", async () => {
  await withFake(99, async ({ state, seen }) => {
    await expect(runClaude(summaryRequest())).rejects.toThrow("Claude CLI returned invalid structured output");
    // Bounded: one correction, not a loop.
    expect(await turnsSeen(seen)).toHaveLength(2);
    const rows = (await readFile(join(state, "failures.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    const failed = rows.filter((row) => row.event === "request_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].category).toBe("invalid_output");
    expect(failed[0].message).toBe("Claude CLI returned invalid structured output");
  });
});

test("a tool-less request's system prompt says plain answers go through StructuredOutput", () => {
  const plain = systemPrompt({ model: "claude-haiku-5-5", input: "x" });
  expect(plain).toContain("Deliver every answer through StructuredOutput");
  // Requests with tools keep their exact prompt, so Codex chats keep their prompt cache.
  const withTools = systemPrompt({
    model: "sonnet",
    input: "x",
    tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }],
  } as never);
  expect(withTools).not.toContain("Deliver every answer through StructuredOutput");
});

test("CLI stderr never lands in a failure row's message", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-stderr-"));
  const saved = Object.fromEntries(["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR"]
    .map((key) => [key, process.env[key]]));
  const base = join(root, "base");
  const state = join(root, "state");
  const fake = join(root, "fake.mjs");
  await mkdir(base);
  await mkdir(state);
  await writeFile(fake, `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const _ of createInterface({ input: process.stdin })) {
  process.stderr.write("private-stderr-marker\\n");
  process.exit(1);
}
`);
  await chmod(fake, 0o755);
  closeIdleWorkers();
  resetAccountState();
  process.env.CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.PROXY_STATE_DIR = state;
  try {
    await expect(runClaude(summaryRequest())).rejects.toThrow("private-stderr-marker");
    const log = await readFile(join(state, "failures.jsonl"), "utf8");
    expect(log).toContain("request_failed");
    expect(log).not.toContain("private-stderr-marker");
    expect(log).not.toContain("\"message\"");
  } finally {
    closeIdleWorkers();
    resetAccountState();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("the 502 names its failure category in error.code, a fixed word callers may log", async () => {
  await withFake(99, async () => {
    const response = await handleRequest(new Request("http://local/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...summaryRequest(), stream: false }),
    }));
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("invalid_output");
  });
});
