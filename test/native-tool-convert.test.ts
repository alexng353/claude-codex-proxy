import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAccountState } from "../src/accounts";
import { closeIdleWorkers, runClaude } from "../src/claude";
import { nudgeMessage } from "../src/native-tools";
import { responseObject } from "../src/responses";
import type { ResponsesRequest } from "../src/types";

const outputItems = (req: ResponsesRequest, output: Parameters<typeof responseObject>[1]) =>
  responseObject(req, output).output;

// Synthetic fixtures: a native tool_use of a Codex tool, Claude Code's in-query result
// for it, then StructuredOutput. The proxy should turn a refused, well-formed native
// call into the Codex tool_call itself instead of spending a nudge round.
const ARGS_SENTINEL = "ARGS-SENTINEL-7f3a";
const MODEL_SENTINEL = "MODEL-SENTINEL-41c9";
const NO_SUCH_TOOL = "No such tool available";
const PATCH = `*** Begin Patch\n*** Add File: x.txt\n+${ARGS_SENTINEL}\n*** End Patch\n`;

/** How Claude Code answered the native call inside the query. */
type InQuery = "refused" | "ran" | "error" | "none";
type Native = { name: string; input?: unknown; result?: InQuery };
type Step = { native?: Native[]; text: string; tool_calls?: Array<{ name: string; arguments: string }> };

const TOOLS: ResponsesRequest["tools"] = [
  { type: "tool_search" },
  {
    type: "function",
    name: "exec_command",
    parameters: {
      type: "object",
      properties: { cmd: { type: "string" }, yield_time_ms: { type: "number" } },
      required: ["cmd"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "write_stdin",
    parameters: {
      type: "object",
      properties: { session_id: { type: "number" }, chars: { type: "string" } },
      required: ["session_id"],
    },
  },
  { type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition: "start: x" } },
  { type: "computer" } as never,
  {
    type: "namespace",
    name: "today",
    tools: [
      { type: "function", name: "create_thread", parameters: { type: "object" } },
      { type: "function", name: "machine_exec", parameters: { type: "object" } },
      {
        type: "function",
        name: "machine_write_file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
      {
        type: "function",
        name: "wake_on_exit",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            target: { oneOf: [{ type: "object", properties: { pid: { type: "integer" } } }, { type: "object" }] },
          },
          required: ["id", "target"],
        },
      },
    ],
  },
];

let root = "";
let saved: Record<string, string | undefined> = {};
let logs: string[] = [];
let logSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "native-convert-"));
  saved = Object.fromEntries(
    ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "PROXY_NATIVE_CONVERT"].map((key) => [key, process.env[key]]),
  );
  delete process.env.PROXY_NATIVE_CONVERT;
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
  const say = (role, blocks) => console.log(JSON.stringify({ type: role, message: { role, content: blocks } }));
  for (const [index, native] of (step.native ?? []).entries()) {
    const id = "toolu_" + count + "_" + index;
    say("assistant", [{ type: "tool_use", id, name: native.name, input: native.input ?? {} }]);
    const result = native.result ?? "refused";
    if (result === "refused")
      say("user", [{ type: "tool_result", tool_use_id: id, is_error: true,
        content: "<tool_use_error>Error: ${NO_SUCH_TOOL}: " + native.name + "</tool_use_error>" }]);
    if (result === "ran")
      say("user", [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "ok" }] }]);
    if (result === "error")
      say("user", [{ type: "tool_result", tool_use_id: id, is_error: true, content: "Blocked by a PreToolUse hook" }]);
  }
  const output = { text: step.text, tool_calls: step.tool_calls ?? [] };
  say("assistant", [{ type: "tool_use", id: "toolu_so_" + count, name: "StructuredOutput", input: output }]);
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

const THREAD = "thread-convert-test";
const request = (input: ResponsesRequest["input"] = "go"): ResponsesRequest => ({
  model: "sonnet",
  input,
  tools: TOOLS,
  prompt_cache_key: `${THREAD}-${crypto.randomUUID()}`,
});
const calls = (output: { toolCalls: Array<{ name: string; arguments: string }> }) =>
  output.toolCalls.map(({ name, arguments: args }) => ({ name, arguments: args }));
const hitLines = () =>
  logs.filter((line) => line.includes("nativeToolHit")).map((line) => JSON.parse(line).nativeToolHit);
const nudgeLines = () =>
  logs.filter((line) => line.includes("nativeToolNudge")).map((line) => JSON.parse(line).nativeToolNudge);

test("a refused native exec_command becomes one Codex tool_call with no nudge round", async () => {
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: `echo ${ARGS_SENTINEL}` } }], text: "Running it." },
    { text: "a nudge was sent" },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: JSON.stringify({ cmd: `echo ${ARGS_SENTINEL}` }) }]);
  expect(output.text).toBe("Running it.");
  expect(await fake.messages()).toHaveLength(1);
  expect(nudgeLines()).toEqual([]);
});

test("a native custom tool converts to its raw string input", async () => {
  for (const key of ["input", "arguments"]) {
    closeIdleWorkers();
    const fake = await fakeClaude([{ native: [{ name: "apply_patch", input: { [key]: PATCH } }], text: "" }, { text: "nudged" }]);
    const req = request();
    const output = await runClaude(req);
    expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
    expect(await fake.messages()).toHaveLength(1);
    const items = outputItems(req, output) as Array<{ type: string; input?: string }>;
    expect(items.find((item) => item.type === "custom_tool_call")?.input).toBe(PATCH);
  }
});

test("a custom tool without exactly one string input keeps today's nudge", async () => {
  for (const input of [{}, { input: PATCH, extra: "x" }, { input: 7 }, { input: "" }]) {
    closeIdleWorkers();
    logs = [];
    const fake = await fakeClaude([
      { native: [{ name: "apply_patch", input }], text: "" },
      { text: "", tool_calls: [{ name: "apply_patch", arguments: PATCH }] },
    ]);
    const output = await runClaude(request());
    expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
    const messages = await fake.messages();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudgeMessage(["apply_patch"]));
    expect(hitLines()).toEqual([{ tool: "apply_patch", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "invalid-args" }]);
  }
});

test("function arguments are checked against the contract; a JSON string of the declared type is decoded", async () => {
  const fake = await fakeClaude([
    {
      native: [
        { name: "write_stdin", input: { session_id: "12", chars: "" } },
        { name: "today.wake_on_exit", input: { id: "w1", target: '{"pid":5}' } },
      ],
      text: "",
    },
    { text: "nudged" },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([
    { name: "write_stdin", arguments: JSON.stringify({ session_id: 12, chars: "" }) },
    { name: "today.wake_on_exit", arguments: JSON.stringify({ id: "w1", target: { pid: 5 } }) },
  ]);
  expect(await fake.messages()).toHaveLength(1);
});

test("function arguments that break the contract keep today's nudge", async () => {
  const bad: unknown[] = [
    { session_id: "twelve" }, // not a number, not JSON of one
    { chars: "x" }, // required session_id missing
    ["not", "an", "object"],
  ];
  for (const input of bad) {
    closeIdleWorkers();
    logs = [];
    const fake = await fakeClaude([
      { native: [{ name: "write_stdin", input }], text: "" },
      { text: "", tool_calls: [{ name: "write_stdin", arguments: '{"session_id":1}' }] },
    ]);
    await runClaude(request());
    const messages = await fake.messages();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudgeMessage(["write_stdin"]));
    expect(hitLines().map((hit) => hit.reason)).toEqual(["invalid-args"]);
  }
  // additionalProperties: false
  closeIdleWorkers();
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls", shell: "bash" } }], text: "" },
    { text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] },
  ]);
  await runClaude(request());
  expect(await fake.messages()).toHaveLength(2);
});

test("a native name not in this request's tool list converts nothing and nudges nothing", async () => {
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: `${MODEL_SENTINEL} answered` },
    { text: "a nudge was sent" },
  ]);
  const output = await runClaude({ ...request(), tools: [{ type: "function", name: "other", parameters: { type: "object" } }] });
  expect(output.toolCalls).toEqual([]);
  expect(output.text).toBe(`${MODEL_SENTINEL} answered`);
  expect(await fake.messages()).toHaveLength(1);
  expect(hitLines()).toEqual([]);
});

test("a bare name that only matches a namespaced tool by suffix is nudged, not converted", async () => {
  const fake = await fakeClaude([
    { native: [{ name: "create_thread", input: { title: "w" } }], text: "" },
    { text: "", tool_calls: [{ name: "today.create_thread", arguments: "{}" }] },
  ]);
  await runClaude(request());
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudgeMessage(["today.create_thread"]));
  expect(hitLines().map((hit) => hit.reason)).toEqual(["inexact-name"]);
});

test("a call that ran in-query, failed another way, or got no refusal, is never converted", async () => {
  for (const result of ["ran", "error", "none"] as const) {
    closeIdleWorkers();
    logs = [];
    const fake = await fakeClaude([
      { native: [{ name: "exec_command", input: { cmd: "ls" }, result }], text: "" },
      { text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] },
    ]);
    const output = await runClaude(request());
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    expect(await fake.messages()).toHaveLength(2);
    expect(hitLines().map((hit) => hit.reason)).toEqual(["not-refused"]);
  }
});

test("a call the final StructuredOutput already makes is not converted again", async () => {
  const fake = await fakeClaude([
    {
      native: [{ name: "exec_command", input: { cmd: "ls" } }],
      text: "",
      tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }],
    },
    { text: "a nudge was sent" },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(await fake.messages()).toHaveLength(1);
  expect(hitLines()).toEqual([]);
});

test("an answer whose StructuredOutput makes any tool call converts nothing: the natives are nudged", async () => {
  // Two native calls beside one proper call: with a proper call present, a native
  // call may be a draft of it, so nothing converts and today's nudge goes out.
  const fake = await fakeClaude([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      text: "",
      tool_calls: [{ name: "today.create_thread", arguments: "{}" }],
    },
    { text: "", tool_calls: [{ name: "today.create_thread", arguments: "{}" }] },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "today.create_thread", arguments: "{}" }]);
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudgeMessage(["exec_command", "today.machine_exec"]));
  expect(hitLines()).toEqual([
    { tool: "exec_command", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "answer-has-calls" },
    { tool: "today.machine_exec", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "answer-has-calls" },
  ]);
});

// Seen live (pnts worker, Dec 9): a native machine_write_file with placeholder content
// was a draft of the apply_patch the same answer made properly. Converting it would
// have run after the patch and overwritten the file with "placeholder".
test("a native draft of a different tool the answer calls properly is nudged, never converted", async () => {
  const fake = await fakeClaude([
    {
      native: [{ name: "today.machine_write_file", input: { path: "/tmp/x.txt", content: "placeholder" } }],
      text: "",
      tool_calls: [{ name: "apply_patch", arguments: PATCH }],
    },
    { text: "", tool_calls: [{ name: "apply_patch", arguments: PATCH }] },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(output.toolCalls.some((call) => call.name === "today.machine_write_file")).toBe(false);
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudgeMessage(["today.machine_write_file"]));
  expect(hitLines().map((hit) => [hit.action, hit.reason])).toEqual([["nudged", "answer-has-calls"]]);
});

test("two refused natives in an answer with no tool_calls convert in the order the model made them", async () => {
  await fakeClaude([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      text: "",
    },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([
    { name: "exec_command", arguments: '{"cmd":"first"}' },
    { name: "today.machine_exec", arguments: '{"argv":["second"]}' },
  ]);
  expect(new Set(output.toolCalls.map((call) => call.callId)).size).toBe(2);
});

test("a string-typed field holding JSON-looking text is passed through unchanged", async () => {
  for (const cmd of ['{"a":1}', "123", "true", "[1]"]) {
    closeIdleWorkers();
    await fakeClaude([{ native: [{ name: "exec_command", input: { cmd } }], text: "" }]);
    const output = await runClaude(request());
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: JSON.stringify({ cmd }) }]);
  }
});

test("one unconvertible native call in an answer keeps today's nudge for all of them", async () => {
  const fake = await fakeClaude([
    {
      native: [
        { name: "exec_command", input: { cmd: "ls" } },
        { name: "apply_patch", input: {} },
      ],
      text: "",
    },
    { text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }, { name: "apply_patch", arguments: PATCH }] },
  ]);
  const output = await runClaude(request());
  expect(output.toolCalls.map((call) => call.name)).toEqual(["exec_command", "apply_patch"]);
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudgeMessage(["exec_command", "apply_patch"]));
  expect(hitLines()).toEqual([
    { tool: "exec_command", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "mixed" },
    { tool: "apply_patch", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "invalid-args" },
  ]);
});

test("the computer tool is never converted", async () => {
  const fake = await fakeClaude([
    { native: [{ name: "__codex_computer_use", input: { type: "click", x: 1, y: 1 } }], text: "" },
    { text: "", tool_calls: [] },
  ]);
  const output = await runClaude(request());
  expect(output.toolCalls).toEqual([]);
  expect(await fake.messages()).toHaveLength(2);
  expect(hitLines().map((hit) => hit.reason)).toEqual(["unsupported-type"]);
});

test("a name nudged earlier in the turn converts when the model repeats it well-formed", async () => {
  const fake = await fakeClaude([
    { native: [{ name: "apply_patch", input: {} }], text: "" },
    { native: [{ name: "apply_patch", input: { input: PATCH } }], text: "" },
    { text: "third answer" },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(await fake.messages()).toHaveLength(2);
});

test("PROXY_NATIVE_CONVERT=0 restores the nudge byte-for-byte", async () => {
  process.env.PROXY_NATIVE_CONVERT = "0";
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    { text: "Again.", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] },
  ]);
  const output = await runClaude(request());
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(output.text).toBe("Again.");
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudgeMessage(["exec_command"]));
  expect(nudgeLines()).toEqual([{ sessionId: expect.any(String), name: "exec_command" }]);
  expect(hitLines()).toEqual([{ tool: "exec_command", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "disabled" }]);
});

test("the hit log line carries tool, threadId, action and reason only, never arguments or text", async () => {
  await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: `echo ${ARGS_SENTINEL}` } }], text: `${MODEL_SENTINEL} running` },
  ]);
  const req = request();
  await runClaude(req);
  expect(hitLines()).toEqual([{ tool: "exec_command", threadId: req.prompt_cache_key, action: "converted", reason: "refused-in-query" }]);
  const raw = logs.filter((line) => line.includes("nativeToolHit")).join("\n");
  for (const leak of [ARGS_SENTINEL, MODEL_SENTINEL, NO_SUCH_TOOL, "echo"]) expect(raw).not.toContain(leak);
});

// Measurement (q proxy-native-tool-convert, condition 6): the model's text is not
// rewritten, so a reply that calls the tool unavailable reaches Codex beside the call.
test("measure: text that says the tool is unavailable goes out unchanged beside the converted call", async () => {
  const said = "The exec_command tool is unavailable here, so I could not run it.";
  await fakeClaude([{ native: [{ name: "exec_command", input: { cmd: "ls" } }], text: said }]);
  const req = request();
  const output = await runClaude(req);
  const items = outputItems(req, output) as Array<{ type: string; name?: string; content?: Array<{ text?: string }> }>;
  expect(items.map((item) => item.type)).toEqual(["message", "function_call"]);
  expect(items[0]!.content?.[0]?.text).toBe(said);
  expect(items[1]!.name).toBe("exec_command");
});
