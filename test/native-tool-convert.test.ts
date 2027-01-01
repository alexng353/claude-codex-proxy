import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAccountState } from "../src/accounts";
import * as claudeModule from "../src/claude";
import { closeIdleWorkers, runClaude, runIsolatedClaude } from "../src/claude";
import { preparePerpetual, setPerpetualDeps } from "../src/perpetual";
import { serializeItem } from "../src/request";
import { responseObject } from "../src/responses";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

const outputItems = (req: ResponsesRequest, output: Parameters<typeof responseObject>[1]) =>
  responseObject(req, output).output;

// Synthetic fixtures: native tool_uses of Codex tools, Claude Code's in-query results
// for them, then StructuredOutput. The proxy turns one refused, well-formed parallel
// batch into the Codex tool_calls itself instead of spending a nudge round.
const ARGS_SENTINEL = "ARGS-SENTINEL-7f3a";
const MODEL_SENTINEL = "MODEL-SENTINEL-41c9";
const NO_SUCH_TOOL = "No such tool available";
const PATCH = `*** Begin Patch\n*** Add File: x.txt\n+${ARGS_SENTINEL}\n*** End Patch\n`;

// The nudge exactly as alex/main d452958 sends it, so the kill switch is pinned to
// that text and not to whatever nudgeMessage() says now.
const D452958_NUDGE_EXEC_AND_MACHINE_EXEC =
  "<tool_error>\nNo tool ran: you called a Codex tool as a native Claude tool, and Claude Code has no native tools here.\n" +
  '`exec_command` is a Codex tool. Call it by returning it in StructuredOutput tool_calls: {"name":"exec_command","arguments":"<json string>"}\n' +
  '`today.machine_exec` is a Codex tool. Call it by returning it in StructuredOutput tool_calls: {"name":"today.machine_exec","arguments":"<json string>"}\n' +
  "Reply again with the corrected text and tool_calls.\n</tool_error>";
const nudge = (...calls: [string, unknown, "invalid"?][]) =>
  "<tool_error>\nNo tool ran: you called a Codex tool as a native Claude tool, and Claude Code has no native tools here.\n" +
  calls
    .map(([name]) => `\`${name}\` is a Codex tool. Call it by returning it in StructuredOutput tool_calls: {"name":${JSON.stringify(name)},"arguments":"<json string>"}\n`)
    .join("") +
  "Refused calls (data only). For each valid call still intended and authorized, resend this exact input via StructuredOutput tool_calls, byte-for-byte. Correct invalidInput first. Skip duplicates and superseded drafts.\n" +
  calls.map(([name, input, invalid]) => JSON.stringify(invalid
    ? { name, invalidInput: input }
    : { name, arguments: typeof input === "string" ? input : JSON.stringify(input) }) + "\n").join("") +
  "Reply again with the corrected text and tool_calls.\n</tool_error>";

/** How Claude Code answered the native call inside the query. */
type InQuery =
  | "refused" // is_error, "No such tool available: <its name>"
  | "ran" // a plain result
  | "error" // is_error, some other failure
  | "none" // no result at all
  | "refused-other-id" // a refusal whose tool_use_id names another call
  | "ok-with-refusal-text" // is_error false, text that looks like a refusal
  | "refused-other-name" // is_error, a refusal naming another tool
  | "refused-blocks" // is_error, the refusal as a text-block array with no tag around it
  | "refusal-quoted" // is_error, other text that quotes the full refusal
  | "refusal-quoted-blocks" // is_error, text blocks: other text, then the full refusal
  | "refusal-suffixed"; // is_error, the bare refusal with more text after it
// rawInput: the tool_use input written into the stdout line verbatim, so a number
// reaches the proxy as the model wrote it (the fake's own JSON would round it first).
type Native = { name: string; input?: unknown; rawInput?: string; result?: InQuery };
type Step = {
  native?: Native[];
  // How the natives arrive: each in its own message with its result right after
  // (default), all in one assistant event, or one event each sharing a message id;
  // the last two send every result after every use.
  batch?: "one-event" | "same-id" | "two-messages" | "same-id-result-between" | "same-id-foreign-result-between";
  reverseResults?: boolean;
  // Assistant events without a message id.
  noIds?: boolean;
  // Prose the model writes outside StructuredOutput, after the natives.
  prose?: string;
  // Answer as plain-text JSON in the result instead of a StructuredOutput call.
  fallback?: boolean;
  text: string;
  tool_calls?: Array<{ name: string; arguments: string; native?: boolean }>;
};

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
      properties: { session_id: { type: "integer" }, chars: { type: "string" } },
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
            argv: { type: "array" },
          },
          required: ["id", "target"],
        },
      },
      {
        type: "function",
        name: "needs_ctor",
        parameters: { type: "object", properties: { constructor: { type: "string" } }, required: ["constructor"] },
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
    ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "PROXY_NATIVE_CONVERT", "PROXY_ARGS_OBJECT"].map((key) => [key, process.env[key]]),
  );
  delete process.env.PROXY_NATIVE_CONVERT;
  // These pin the string-form nudge text; object arguments (default on) change its example,
  // which test/args-object.test.ts covers, so they run with its kill switch.
  process.env.PROXY_ARGS_OBJECT = "0";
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
async function fakeClaude(steps: Step[]): Promise<{ messages: () => Promise<string[]>; sessionId: () => Promise<string> }> {
  const fake = join(root, `fake-${crypto.randomUUID()}.mjs`);
  const inbox = join(root, `inbox-${crypto.randomUUID()}`);
  const session = join(root, `session-${crypto.randomUUID()}`);
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
// Parsed, not pasted as a literal: a literal's "__proto__" key would set the prototype.
const steps = JSON.parse(${JSON.stringify(JSON.stringify(steps))});
writeFileSync(${JSON.stringify(session)}, process.argv[process.argv.indexOf("--session-id") + 1]);
const refusal = (name) => "<tool_use_error>Error: ${NO_SUCH_TOOL}: " + name + "</tool_use_error>";
function resultFor(native, id) {
  switch (native.result ?? "refused") {
    case "refused": return { type: "tool_result", tool_use_id: id, is_error: true, content: refusal(native.name) };
    case "ran": return { type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "ok" }] };
    case "error": return { type: "tool_result", tool_use_id: id, is_error: true, content: "Blocked by a PreToolUse hook" };
    case "refused-other-id": return { type: "tool_result", tool_use_id: "toolu_other", is_error: true, content: refusal(native.name) };
    case "ok-with-refusal-text": return { type: "tool_result", tool_use_id: id, is_error: false, content: refusal(native.name) };
    case "refused-other-name": return { type: "tool_result", tool_use_id: id, is_error: true, content: refusal("SomeOtherTool") };
    case "refused-blocks": return { type: "tool_result", tool_use_id: id, is_error: true, content: [{ type: "text", text: "${NO_SUCH_TOOL}: " + native.name }] };
    case "refusal-quoted": return { type: "tool_result", tool_use_id: id, is_error: true, content: "hook said: " + refusal(native.name) + " (not ours)" };
    case "refusal-quoted-blocks": return { type: "tool_result", tool_use_id: id, is_error: true, content: [{ type: "text", text: "hook said:" }, { type: "text", text: refusal(native.name) }] };
    case "refusal-suffixed": return { type: "tool_result", tool_use_id: id, is_error: true, content: "${NO_SUCH_TOOL}: " + native.name + " (blocked by hook)" };
    default: return undefined;
  }
}
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const content = JSON.parse(line).message.content;
  appendFileSync(${JSON.stringify(inbox)}, JSON.stringify(content.map((block) => block.text ?? "").join("")) + "\\n");
  const step = steps[Math.min(count++, steps.length - 1)];
  const natives = step.native ?? [];
  const say = (role, blocks, id) => {
    let line = JSON.stringify({ type: role, message: { ...(step.noIds ? {} : { id }), role, content: blocks } });
    natives.forEach((native, index) => {
      if (typeof native.rawInput === "string") line = line.replace(JSON.stringify("@@raw-" + index), native.rawInput);
    });
    console.log(line);
  };
  const ids = natives.map((_, index) => "toolu_" + count + "_" + index);
  const use = (native, index) => ({
    type: "tool_use", id: ids[index], name: native.name,
    input: typeof native.rawInput === "string" ? "@@raw-" + index : native.input ?? {},
  });
  const results = () => {
    const order = natives.map((native, index) => resultFor(native, ids[index]));
    for (const result of step.reverseResults ? order.reverse() : order) if (result) say("user", [result]);
  };
  if (step.batch === "one-event") {
    say("assistant", natives.map(use), "msg_" + count);
    results();
  } else if (step.batch === "same-id") {
    natives.forEach((native, index) => say("assistant", [use(native, index)], "msg_" + count));
    results();
  } else if (step.batch === "two-messages") {
    natives.forEach((native, index) => say("assistant", [use(native, index)], "msg_" + count + "_" + index));
    results();
  } else if (step.batch === "same-id-result-between") {
    natives.forEach((native, index) => {
      say("assistant", [use(native, index)], "msg_" + count);
      const result = resultFor(native, ids[index]);
      if (result) say("user", [result]);
    });
  } else if (step.batch === "same-id-foreign-result-between") {
    natives.forEach((native, index) => {
      say("assistant", [use(native, index)], "msg_" + count);
      if (index === 0) say("user", [{ type: "tool_result", tool_use_id: "toolu_unknown", content: "ok" }]);
    });
    results();
  } else {
    natives.forEach((native, index) => {
      say("assistant", [use(native, index)], "msg_" + count + "_" + index);
      const result = resultFor(native, ids[index]);
      if (result) say("user", [result]);
    });
  }
  const output = { text: step.text, tool_calls: step.tool_calls ?? [] };
  if (step.prose) say("assistant", [{ type: "text", text: step.prose }], "msg_prose_" + count);
  if (step.fallback) {
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(output) }));
    continue;
  }
  say("assistant", [{ type: "tool_use", id: "toolu_so_" + count, name: "StructuredOutput", input: output }], "msg_so_" + count);
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
}
`);
  await chmod(fake, 0o755);
  process.env.CLAUDE_BIN = fake;
  return {
    messages: async () =>
      (await readFile(inbox, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    sessionId: async () => readFile(session, "utf8"),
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
const reasons = () => hitLines().map((hit) => `${hit.tool}:${hit.action}:${hit.reason}`);
const nudgeLines = () =>
  logs.filter((line) => line.includes("nativeToolNudge")).map((line) => JSON.parse(line).nativeToolNudge);

/** Runs one request against `steps`; returns the output and what the fake was sent. */
async function play(steps: Step[], req = request()) {
  closeIdleWorkers();
  logs = [];
  const fake = await fakeClaude(steps);
  const output = await runClaude(req);
  return { output, messages: await fake.messages(), req };
}

/** A step whose answer is the nudge's expected follow-up: these calls, made properly. */
const fixed = (...toolCalls: Array<{ name: string; arguments: string }>): Step => ({ text: "fixed", tool_calls: toolCalls });

// ---- conversion ----

test("a refused native exec_command becomes one Codex tool_call with no nudge round", async () => {
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: `echo ${ARGS_SENTINEL}` } }], text: "" },
    { text: "a nudge was sent" },
  ]);
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: JSON.stringify({ cmd: `echo ${ARGS_SENTINEL}` }) }]);
  expect(output.text).toBe("");
  expect(messages).toHaveLength(1);
  expect(nudgeLines()).toEqual([]);
});

test("a native custom tool converts its input, patch or arguments key to the raw string", async () => {
  for (const key of ["input", "patch", "arguments"]) {
    const { output, messages, req } = await play([{ native: [{ name: "apply_patch", input: { [key]: PATCH } }], text: "" }, { text: "nudged" }]);
    expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
    expect(messages).toHaveLength(1);
    const items = outputItems(req, output) as Array<{ type: string; input?: string }>;
    expect(items.find((item) => item.type === "custom_tool_call")?.input).toBe(PATCH);
  }
});

test("a custom tool input under any other key, or not exactly one non-empty string, keeps today's nudge", async () => {
  const bad: unknown[] = [{}, { input: PATCH, extra: "x" }, { input: 7 }, { input: "" }, { description: PATCH }, { path: "x.txt" }];
  for (const input of bad) {
    const { output, messages } = await play([
      { native: [{ name: "apply_patch", input }], text: "" },
      fixed({ name: "apply_patch", arguments: PATCH }),
    ]);
    expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudge(["apply_patch", input, "invalid"]));
    expect(hitLines()).toEqual([{ tool: "apply_patch", threadId: expect.stringContaining(THREAD), action: "nudged", reason: "invalid-args" }]);
  }
});

test("a JSON string of a field's declared type is decoded", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "write_stdin", input: { session_id: "12", chars: "" } },
        { name: "today.wake_on_exit", input: { id: "w1", target: '{"pid":5}' } },
      ],
      batch: "one-event",
      text: "",
    },
    { text: "nudged" },
  ]);
  expect(calls(output)).toEqual([
    { name: "write_stdin", arguments: JSON.stringify({ session_id: 12, chars: "" }) },
    { name: "today.wake_on_exit", arguments: JSON.stringify({ id: "w1", target: { pid: 5 } }) },
  ]);
  expect(messages).toHaveLength(1);
});

test("a decoded value must have the declared type, and a number must decode exactly", async () => {
  // 'true' and '"12"' parse, but to a boolean and a string, not an integer;
  // 9007199254740993 parses to ...992; 'twelve' does not parse.
  for (const session_id of ["true", '"12"', "9007199254740993", "12.0", "twelve"]) {
    const { messages } = await play([
      { native: [{ name: "write_stdin", input: { session_id } }], text: "" },
      fixed({ name: "write_stdin", arguments: '{"session_id":1}' }),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudge(["write_stdin", { session_id }, "invalid"]));
    expect(reasons()).toEqual(["write_stdin:nudged:invalid-args"]);
  }
});

test("function arguments that break the contract keep today's nudge", async () => {
  const cases: Array<[string, unknown]> = [
    ["write_stdin", { chars: "x" }], // required session_id missing
    ["write_stdin", ["not", "an", "object"]],
    ["exec_command", { cmd: "ls", shell: "bash" }], // additionalProperties: false
    ["exec_command", { cmd: "ls", toString: "x" }], // an inherited name is not a declared property
  ];
  for (const [name, input] of cases) {
    const { messages } = await play([{ native: [{ name, input }], text: "" }, fixed({ name, arguments: "{}" })]);
    expect(messages).toHaveLength(2);
    expect(reasons()).toEqual([`${name}:nudged:invalid-args`]);
  }
});

test("an own __proto__ key passes through as data", async () => {
  const input = JSON.parse('{"session_id":3,"__proto__":{"polluted":true}}');
  const { output } = await play([{ native: [{ name: "write_stdin", input }], text: "" }]);
  expect(output.toolCalls).toHaveLength(1);
  expect(JSON.parse(output.toolCalls[0]!.arguments)).toEqual(JSON.parse('{"session_id":3,"__proto__":{"polluted":true}}'));
  expect(output.toolCalls[0]!.arguments).toContain('"__proto__"');
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("a string-typed field holding JSON-looking text is passed through unchanged", async () => {
  for (const cmd of ['{"a":1}', "123", "true", "[1]"]) {
    const { output } = await play([{ native: [{ name: "exec_command", input: { cmd } }], text: "" }]);
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: JSON.stringify({ cmd }) }]);
  }
});

// ---- names ----

test("a native name not in this request's tool list converts nothing and nudges nothing", async () => {
  for (const native of ["exec_command", "WebFetch"]) {
    const { output, messages } = await play(
      [{ native: [{ name: native, input: { cmd: "ls" } }], text: `${MODEL_SENTINEL} answered` }, { text: "a nudge was sent" }],
      { ...request(), tools: [{ type: "function", name: "other", parameters: { type: "object" } }] },
    );
    expect(output.toolCalls).toEqual([]);
    expect(output.text).toBe(`${MODEL_SENTINEL} answered`);
    expect(messages).toHaveLength(1);
    expect(hitLines()).toEqual([]);
  }
});

test("only the verbatim name or mcp__server__tool converts; other spellings are nudged", async () => {
  const nudged: Array<[string, string]> = [
    ["create_thread", "today.create_thread"], // a bare suffix match
    ["mcp__exec_command", "exec_command"], // mcp__ with no server
    ["mcp__today.create_thread", "today.create_thread"],
  ];
  for (const [native, codex] of nudged) {
    const { messages } = await play([{ native: [{ name: native, input: {} }], text: "" }, fixed({ name: codex, arguments: "{}" })]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudge([codex, {}, codex === "exec_command" ? "invalid" : undefined]));
    expect(reasons()).toEqual([`${codex}:nudged:inexact-name`]);
  }
  const { output, messages } = await play([{ native: [{ name: "mcp__today__machine_exec", input: { argv: ["ls"] } }], text: "" }]);
  expect(calls(output)).toEqual([{ name: "today.machine_exec", arguments: '{"argv":["ls"]}' }]);
  expect(messages).toHaveLength(1);
});

// ---- in-query results ----

test("only an is_error 'No such tool available: <its name>' result on its own id counts as refused", async () => {
  for (const result of [
    "ran", "error", "none", "refused-other-id", "ok-with-refusal-text", "refused-other-name",
    "refusal-quoted", "refusal-quoted-blocks", "refusal-suffixed",
  ] as const) {
    const { output, messages } = await play([
      { native: [{ name: "exec_command", input: { cmd: "ls" }, result }], text: "" },
      fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
    ]);
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    expect(messages).toHaveLength(2);
    expect(reasons()).toEqual(["exec_command:nudged:not-refused"]);
  }
});

// ---- the answer as a whole ----

// Scrubbed Dec 26 drafts and revisions. Both refusals were followed by a
// same-name StructuredOutput call with materially different arguments.
const draftCmd = `cd ~; python3 -I -c "
import json,time,datetime
d=json.load(open('/tmp/tasks.json'))
ms=d.get('machines',d if isinstance(d,list) else [])
def day(ms): return datetime.datetime.fromtimestamp(ms/1000)
"`;
const revisedCmd = `cd ~; python3 -I -c "
import json,datetime
d=json.load(open('/tmp/tasks.json'))
ms=d.get('machines',[]) if isinstance(d,dict) else d
day=lambda ms: datetime.datetime.fromtimestamp(ms/1000)
"`;
const draftPatch = `*** Begin Patch
*** Add File: report.md
+1. Reproduce from this transcript why the convert path skipped this call.
+- The convert test fails on current main.
*** End Patch`;
const revisedPatch = draftPatch.replace("this call", "these calls").replace("test fails", "tests fail");

for (const { name, input, draft, revised } of [
  { name: "exec_command", input: { cmd: draftCmd }, draft: JSON.stringify({ cmd: draftCmd }), revised: JSON.stringify({ cmd: revisedCmd }) },
  { name: "apply_patch", input: { input: draftPatch }, draft: draftPatch, revised: revisedPatch },
]) {
  test(`Dec 26: only the revised ${name} reaches Codex after refusal`, async () => {
    const resend = { name, arguments: revised };
    const { output, messages } = await play([{ native: [{ name, input }], text: "", tool_calls: [resend] }]);
    expect(calls(output)).toEqual([resend]);
    expect(messages).toHaveLength(1);
    expect(hitLines()).toEqual([]);
  });

  test(`Dec 26: without a resend the refused ${name} converts silently`, async () => {
    const { output, messages } = await play([{ native: [{ name, input }], text: "" }]);
    expect(calls(output)).toEqual([{ name, arguments: draft }]);
    expect(messages).toHaveLength(1);
    expect(reasons()).toEqual([`${name}:converted:refused-in-query`]);
  });
}

test("a call the final StructuredOutput already makes is not converted again", async () => {
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] },
    { text: "a nudge was sent" },
  ]);
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(messages).toHaveLength(1);
  expect(hitLines()).toEqual([]);
});

test("an answer whose StructuredOutput makes any tool call converts nothing: the natives are nudged", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      batch: "one-event",
      text: "",
      tool_calls: [{ name: "today.create_thread", arguments: "{}" }],
    },
    fixed({ name: "today.create_thread", arguments: "{}" }),
  ]);
  expect(calls(output)).toEqual([{ name: "today.create_thread", arguments: "{}" }]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudge(["exec_command", { cmd: "first" }], ["today.machine_exec", { argv: ["second"] }]));
  expect(reasons()).toEqual(["exec_command:nudged:answer-has-calls", "today.machine_exec:nudged:answer-has-calls"]);
});

// Seen live (pnts worker, Dec 9): a native machine_write_file with placeholder content
// was a draft of the apply_patch the same answer made properly.
test("a native draft of a different tool the answer calls properly is nudged, never converted", async () => {
  const { output, messages } = await play([
    {
      native: [{ name: "today.machine_write_file", input: { path: "/tmp/x.txt", content: "placeholder" } }],
      text: "",
      tool_calls: [{ name: "apply_patch", arguments: PATCH }],
    },
    fixed({ name: "apply_patch", arguments: PATCH }),
  ]);
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudge(["today.machine_write_file", { path: "/tmp/x.txt", content: "placeholder" }]));
  expect(reasons()).toEqual(["today.machine_write_file:nudged:answer-has-calls"]);
});

test("one parallel batch converts whole, in the model's order, however its results arrive", async () => {
  const batch: Native[] = [
    { name: "exec_command", input: { cmd: "first" } },
    { name: "today.machine_exec", input: { argv: ["second"] } },
  ];
  for (const shape of [
    { batch: "one-event" as const },
    { batch: "same-id" as const },
    { batch: "one-event" as const, reverseResults: true },
  ]) {
    const { output, messages } = await play([{ native: batch, ...shape, text: "" }, { text: "nudged" }]);
    expect(calls(output)).toEqual([
      { name: "exec_command", arguments: '{"cmd":"first"}' },
      { name: "today.machine_exec", arguments: '{"argv":["second"]}' },
    ]);
    expect(new Set(output.toolCalls.map((call) => call.callId)).size).toBe(2);
    expect(messages).toHaveLength(1);
  }
});

test("a retry after a refusal is not one batch: the same call twice, or a fallback, is nudged", async () => {
  const retries: Native[][] = [
    [{ name: "exec_command", input: { cmd: "git push" } }, { name: "exec_command", input: { cmd: "git push" } }],
    [{ name: "exec_command", input: { cmd: "git push" } }, { name: "exec_command", input: { cmd: "git push origin" } }],
    [{ name: "exec_command", input: { cmd: "git push" } }, { name: "today.machine_exec", input: { argv: ["git", "push"] } }],
  ];
  for (const native of retries) {
    const { output, messages } = await play([{ native, text: "" }, fixed()]);
    expect(output.toolCalls).toEqual([]);
    expect(messages).toHaveLength(2);
    expect(hitLines().every((hit) => hit.action === "nudged" && hit.reason === "not-one-batch")).toBe(true);
    expect(hitLines()).toHaveLength(2);
  }
});

test("a batch with the same call twice is nudged", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "git push", yield_time_ms: 5 } },
        { name: "exec_command", input: { yield_time_ms: 5, cmd: "git push" } },
      ],
      batch: "one-event",
      text: "",
    },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:duplicate", "exec_command:nudged:duplicate"]);
});

test("natives from two assistant messages are not one batch, even before any result", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      batch: "two-messages",
      text: "",
    },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:not-one-batch", "today.machine_exec:nudged:not-one-batch"]);
});

test("a native after any tool_result is a retry, even under the same message id", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      batch: "same-id-result-between",
      text: "",
    },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:not-one-batch", "today.machine_exec:nudged:not-one-batch"]);
});

test("any native call that maps to no Codex tool makes the whole answer nudge", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "ls" } },
        { name: "WebFetch", input: { url: "https://example.com" } },
      ],
      batch: "one-event",
      text: "",
    },
    fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
  ]);
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudge(["exec_command", { cmd: "ls" }]));
  expect(reasons()).toEqual(["exec_command:nudged:other-native"]);
});

test("one unconvertible native call in a batch keeps today's nudge for all of them", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "ls" } },
        { name: "apply_patch", input: {} },
      ],
      batch: "one-event",
      text: "",
    },
    fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }, { name: "apply_patch", arguments: PATCH }),
  ]);
  expect(output.toolCalls.map((call) => call.name)).toEqual(["exec_command", "apply_patch"]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudge(["exec_command", { cmd: "ls" }], ["apply_patch", {}, "invalid"]));
  expect(reasons()).toEqual(["exec_command:nudged:mixed", "apply_patch:nudged:invalid-args"]);
});

test("the computer tool is never converted", async () => {
  const { output, messages } = await play([
    { native: [{ name: "__codex_computer_use", input: { type: "click", x: 1, y: 1 } }], text: "" },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["__codex_computer_use:nudged:unsupported-type"]);
});

test("a name nudged earlier in the turn converts when the model repeats it well-formed", async () => {
  const { output, messages } = await play([
    { native: [{ name: "apply_patch", input: {} }], text: "" },
    { native: [{ name: "apply_patch", input: { input: PATCH } }], text: "" },
    { text: "third answer" },
  ]);
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(messages).toHaveLength(2);
});

// ---- the next turn ----

test("the next request shows the worker its converted call before that call's result", async () => {
  closeIdleWorkers();
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    { text: "done" },
  ]);
  const first = request();
  const output = await runClaude(first);
  const callId = output.toolCalls[0]!.callId;
  const follow: ResponseInputItem[] = [
    { role: "user", content: "go" },
    { type: "function_call", call_id: callId, name: "exec_command", arguments: '{"cmd":"ls"}' },
    { type: "function_call_output", call_id: callId, output: "OUTPUT-OF-LS" },
  ];
  await runClaude({ ...first, input: follow });
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  const shown = messages[1]!;
  const call = shown.indexOf(`<assistant_tool_call name="exec_command" call_id=${JSON.stringify(callId)}>\n{"cmd":"ls"}\n</assistant_tool_call>`);
  const result = shown.indexOf(`<tool_result call_id=${JSON.stringify(callId)}>`);
  expect(call).toBeGreaterThanOrEqual(0);
  expect(result).toBeGreaterThan(call);
  expect(shown).toContain("OUTPUT-OF-LS");
});

test("control: the echo of a call the model made in StructuredOutput is still not repeated to it", async () => {
  closeIdleWorkers();
  const fake = await fakeClaude([{ text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] }, { text: "done" }]);
  const first = request();
  const output = await runClaude(first);
  const callId = output.toolCalls[0]!.callId;
  await runClaude({
    ...first,
    input: [
      { role: "user", content: "go" },
      { type: "function_call", call_id: callId, name: "exec_command", arguments: '{"cmd":"ls"}' },
      { type: "function_call_output", call_id: callId, output: "OUTPUT-OF-LS" },
    ],
  });
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).not.toContain("<assistant_tool_call");
  expect(messages[1]).toContain("OUTPUT-OF-LS");
});

// ---- kill switch and logs ----

test("the kill switch restores d452958's nudge text byte-for-byte (0, false, off, no)", async () => {
  for (const value of ["0", "false", "off", "no", "OFF"]) {
    process.env.PROXY_NATIVE_CONVERT = value;
    const { output, messages } = await play([
      {
        native: [
          { name: "exec_command", input: { cmd: "ls" } },
          { name: "today.machine_exec", input: { argv: ["ls"] } },
        ],
        batch: "one-event",
        text: "",
      },
      { text: "Again.", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] },
    ]);
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(D452958_NUDGE_EXEC_AND_MACHINE_EXEC);
    expect(nudgeLines().map((line) => line.name)).toEqual(["exec_command", "today.machine_exec"]);
    expect(reasons()).toEqual(["exec_command:nudged:disabled", "today.machine_exec:nudged:disabled"]);
  }
});

test("the kill switch keeps d452958's two failure messages word for word", async () => {
  process.env.PROXY_NATIVE_CONVERT = "0";
  closeIdleWorkers();
  let fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
  ]);
  let error = await runClaude(request()).then(() => undefined, (cause: Error) => cause);
  expect(error?.message).toBe(
    `Claude called Codex tool exec_command as a native tool again after a correction (session ${await fake.sessionId()}); no tool ran`,
  );
  closeIdleWorkers();
  fake = await fakeClaude([
    { native: [{ name: "exec_command", input: {} }], text: "" },
    { native: [{ name: "write_stdin", input: {} }], text: "" },
    { native: [{ name: "apply_patch", input: {} }], text: "" },
  ]);
  error = await runClaude(request()).then(() => undefined, (cause: Error) => cause);
  expect(error?.message).toBe(
    `Claude kept calling Codex tools as native tools after 2 corrections: apply_patch (session ${await fake.sessionId()}); no tool ran`,
  );
});

test("the hit log line carries tool, threadId, action and reason only, never arguments or text", async () => {
  const { req } = await play([{ native: [{ name: "exec_command", input: { cmd: `echo ${ARGS_SENTINEL}` } }], text: "" }]);
  expect(hitLines()).toEqual([{ tool: "exec_command", threadId: req.prompt_cache_key, action: "converted", reason: "refused-in-query" }]);
  let raw = logs.filter((line) => line.includes("nativeToolHit")).join("\n");
  for (const leak of [ARGS_SENTINEL, MODEL_SENTINEL, NO_SUCH_TOOL, "echo"]) expect(raw).not.toContain(leak);
  // The nudged path, with text, carries no text either.
  await play([
    { native: [{ name: "exec_command", input: { cmd: `echo ${ARGS_SENTINEL}` } }], text: `${MODEL_SENTINEL} running` },
    fixed(),
  ]);
  expect(reasons()).toEqual(["exec_command:nudged:has-text"]);
  raw = logs.filter((line) => line.includes("nativeToolHit")).join("\n");
  for (const leak of [ARGS_SENTINEL, MODEL_SENTINEL, NO_SUCH_TOOL, "echo"]) expect(raw).not.toContain(leak);
});

// Bubble's H4 rule (03:22 PCT Dec 9): any final text nudges. Before it, a reply that
// called the tool unavailable reached Codex beside the converted call (r1 measure).
test("text that says the tool is unavailable now gets the nudge, not a converted call", async () => {
  const said = "The exec_command tool is unavailable here, so I could not run it.";
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: said },
    fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
  ]);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toBe(nudge(["exec_command", { cmd: "ls" }]));
  expect(output.text).toBe("fixed");
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(reasons()).toEqual(["exec_command:nudged:has-text"]);
});

// ---- proxy-native-tool-convert-followup ----

test("H4: any final text nudges, whatever the tool; whitespace-only text converts", async () => {
  for (const [name, input] of [
    ["exec_command", { cmd: "ls" }],
    ["apply_patch", { input: PATCH }],
    ["today.machine_write_file", { path: "/tmp/x", content: "y" }],
  ] as const) {
    const { output, messages } = await play([
      { native: [{ name, input }], text: "Which file should I update? I'll wait." },
      fixed(),
    ]);
    expect(output.toolCalls).toEqual([]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(nudge([name, name === "apply_patch" ? PATCH : input]));
    expect(reasons()).toEqual([`${name}:nudged:has-text`]);
  }
  const { output, messages } = await play([{ native: [{ name: "exec_command", input: { cmd: "ls" } }], text: " \n\t " }]);
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(messages).toHaveLength(1);
});

test("H4: prose outside StructuredOutput becomes the answer's text, so it nudges", async () => {
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], prose: "I couldn't run it; which directory?", text: "" },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:has-text"]);
});

test("H4: StructuredOutput with tool_calls and text: answer-has-calls wins, nothing converts", async () => {
  const { output, messages } = await play([
    {
      native: [{ name: "exec_command", input: { cmd: "ls" } }],
      text: "Patching it.",
      tool_calls: [{ name: "apply_patch", arguments: PATCH }],
    },
    fixed({ name: "apply_patch", arguments: PATCH }),
  ]);
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:answer-has-calls"]);
});

test("answer-level reasons apply in order: disabled, answer-has-calls, fallback, has-text, text-earlier, other-native, not-one-batch, duplicate", async () => {
  const twoMessagesDuplicate: Native[] = [
    { name: "exec_command", input: { cmd: "ls" } },
    { name: "exec_command", input: { cmd: "ls" } },
  ];
  const withUnmatched: Native[] = [...twoMessagesDuplicate, { name: "WebFetch", input: {} }];
  const call = { name: "apply_patch", arguments: PATCH };
  // An earlier answer in the request with text and no natives (corrected for an unknown tool).
  const spoke: Step = { text: "Hold on, checking first.", tool_calls: [{ name: "no_such_codex_tool", arguments: "{}" }] };
  // Each row satisfies its own reason and every reason after it, so only the order picks it.
  const rows: Array<[string, Step[], string | undefined]> = [
    ["disabled", [spoke, { native: withUnmatched, batch: "two-messages", text: "t", fallback: true, tool_calls: [call] }], "0"],
    ["answer-has-calls", [spoke, { native: withUnmatched, batch: "two-messages", text: "t", fallback: true, tool_calls: [call] }], undefined],
    ["fallback", [spoke, { native: withUnmatched, batch: "two-messages", text: "t", fallback: true }], undefined],
    ["has-text", [spoke, { native: withUnmatched, batch: "two-messages", text: "t" }], undefined],
    ["text-earlier", [spoke, { native: withUnmatched, batch: "two-messages", text: "" }], undefined],
    ["other-native", [{ native: withUnmatched, batch: "two-messages", text: "" }], undefined],
    ["not-one-batch", [{ native: twoMessagesDuplicate, batch: "two-messages", text: "" }], undefined],
    ["duplicate", [{ native: twoMessagesDuplicate, batch: "one-event", text: "" }], undefined],
  ];
  for (const [reason, steps, kill] of rows) {
    if (kill) process.env.PROXY_NATIVE_CONVERT = kill;
    else delete process.env.PROXY_NATIVE_CONVERT;
    await play([...steps, fixed(call)]);
    expect([reason, [...new Set(hitLines().map((hit) => hit.reason))]]).toEqual([reason, [reason]]);
  }
});

test("H1: the duplicate check compares the converted calls, not the raw inputs", async () => {
  const pairs: Native[][] = [
    [
      { name: "write_stdin", input: { session_id: 12, chars: "x" } },
      { name: "write_stdin", input: { session_id: "12", chars: "x" } },
    ],
    [
      { name: "apply_patch", input: { input: PATCH } },
      { name: "apply_patch", input: { patch: PATCH } },
    ],
    // nested key order
    [
      { name: "today.machine_exec", input: { opts: { a: 1, b: [2, { c: 3, d: 4 }] } } },
      { name: "today.machine_exec", input: { opts: { b: [2, { d: 4, c: 3 }], a: 1 } } },
    ],
  ];
  for (const native of pairs) {
    const { output, messages } = await play([{ native, batch: "one-event", text: "" }, fixed()]);
    expect(output.toolCalls).toEqual([]);
    expect(messages).toHaveLength(2);
    expect(new Set(reasons())).toEqual(new Set([`${native[0]!.name}:nudged:duplicate`]));
  }
});

test("H2: a decoded object or array that loses a number, at any depth, is invalid-args", async () => {
  const bad: Array<Record<string, unknown>> = [
    { id: "w", target: '{"pid":9007199254740993}' },
    { id: "w", target: '{"pid":5,"nested":{"n":1.0}}' },
    { id: "w", target: { pid: 5 }, argv: "[1, 2.50]" },
    { id: "w", target: { pid: 5 }, argv: "[[1e3]]" },
  ];
  for (const input of bad) {
    const { messages } = await play([{ native: [{ name: "today.wake_on_exit", input }], text: "" }, fixed()]);
    expect(messages).toHaveLength(2);
    expect(reasons()).toEqual(["today.wake_on_exit:nudged:invalid-args"]);
  }
});

test("H2 positive control: a decoded object or array whose numbers are exact converts", async () => {
  const { output } = await play([
    { native: [{ name: "today.wake_on_exit", input: { id: "w", target: '{"pid":5,"n":{"x":-0.5}}', argv: '[1,"2.50"]' } }], text: "" },
  ]);
  expect(calls(output)).toEqual([
    { name: "today.wake_on_exit", arguments: JSON.stringify({ id: "w", target: { pid: 5, n: { x: -0.5 } }, argv: [1, "2.50"] }) },
  ]);
});

test("H2: with no number source text from the runtime, decoding a number fails closed", async () => {
  const parse = JSON.parse;
  // An older runtime: the reviver gets no context argument.
  const spy = spyOn(JSON, "parse").mockImplementation(((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) =>
    reviver ? parse(text, function (this: unknown, key: string, value: unknown) { return reviver.call(this, key, value); }) : parse(text)) as typeof JSON.parse);
  try {
    for (const input of [{ id: "w", target: '{"pid":5}' }, { session_id: "12" }]) {
      const name = "session_id" in input ? "write_stdin" : "today.wake_on_exit";
      const { messages } = await play([{ native: [{ name, input }], text: "" }, fixed()]);
      expect(messages).toHaveLength(2);
      expect(reasons()).toEqual([`${name}:nudged:invalid-args`]);
    }
  } finally {
    spy.mockRestore();
  }
});

test("H3: a model-supplied native field never marks a call converted, switch on or off", async () => {
  for (const kill of [undefined, "0"]) {
    if (kill) process.env.PROXY_NATIVE_CONVERT = kill;
    else delete process.env.PROXY_NATIVE_CONVERT;
    for (const fallback of [false, true]) {
      closeIdleWorkers();
      const fake = await fakeClaude([
        { text: "", fallback, tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}', native: true }] },
        { text: "done" },
      ]);
      const first = request();
      const output = await runClaude(first);
      const callId = output.toolCalls[0]!.callId;
      expect(callId).toMatch(/^call_[0-9a-f]{32}$/);
      await runClaude({
        ...first,
        input: [
          { role: "user", content: "go" },
          { type: "function_call", call_id: callId, name: "exec_command", arguments: '{"cmd":"ls"}' },
          { type: "function_call_output", call_id: callId, output: "OUT" },
        ],
      });
      const messages = await fake.messages();
      expect(messages).toHaveLength(2);
      expect(messages[1]).not.toContain("<assistant_tool_call");
    }
  }
});

test("M1: a converted namespaced call is echoed by its namespaced name, from the real response item", async () => {
  closeIdleWorkers();
  const tools: ResponsesRequest["tools"] = [
    { type: "namespace", name: "today", tools: [{ type: "function", name: "create_thread", parameters: { type: "object" } }] },
    { type: "namespace", name: "other", tools: [{ type: "function", name: "create_thread", parameters: { type: "object" } }] },
  ];
  const fake = await fakeClaude([{ native: [{ name: "today.create_thread", input: { title: "w" } }], text: "" }, { text: "done" }]);
  const first = { ...request(), tools };
  const output = await runClaude(first);
  expect(calls(output)).toEqual([{ name: "today.create_thread", arguments: '{"title":"w"}' }]);
  const item = outputItems(first, output).find((entry) => (entry as { type: string }).type === "function_call") as ResponseInputItem & {
    call_id: string;
  };
  expect(item).toMatchObject({ name: "create_thread", namespace: "today" });
  await runClaude({
    ...first,
    input: [{ role: "user", content: "go" }, item, { type: "function_call_output", call_id: item.call_id, output: "OUT" }],
  });
  const messages = await fake.messages();
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain(`<assistant_tool_call name="today.create_thread" call_id=${JSON.stringify(item.call_id)}>`);
});

test("M2: a custom-tool string that parses as a JSON object, array or string is invalid-args", async () => {
  for (const input of [
    { arguments: JSON.stringify({ input: PATCH }) },
    { input: JSON.stringify(PATCH) },
    { patch: JSON.stringify([PATCH]) },
  ]) {
    const { messages } = await play([{ native: [{ name: "apply_patch", input }], text: "" }, fixed()]);
    expect(messages).toHaveLength(2);
    expect(reasons()).toEqual(["apply_patch:nudged:invalid-args"]);
  }
});

test("M1 scope: only a converted echo is qualified; every other echo keeps the d452958 form", () => {
  const echo = (callId: string) =>
    serializeItem({ type: "function_call", call_id: callId, name: "create_thread", namespace: "today", arguments: "{}" } as never);
  expect(echo("call_0123456789abcdef0123456789abcdef")).toBe(
    '<assistant_tool_call name="create_thread" call_id="call_0123456789abcdef0123456789abcdef">\n{}\n</assistant_tool_call>',
  );
  expect(echo("call_native_0123")).toBe('<assistant_tool_call name="today.create_thread" call_id="call_native_0123">\n{}\n</assistant_tool_call>');
});

test("Low: a refusal sent as a text-block array is read as text", async () => {
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: "ls" }, result: "refused-blocks" }], text: "" },
    fixed(),
  ]);
  expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(messages).toHaveLength(1);
});

test("Low: a required key must be the input's own, not inherited", async () => {
  const { messages } = await play([{ native: [{ name: "today.needs_ctor", input: {} }], text: "" }, fixed()]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["today.needs_ctor:nudged:invalid-args"]);
});

test("Low: events without a message id each count as their own message", async () => {
  const batch: Native[] = [
    { name: "exec_command", input: { cmd: "first" } },
    { name: "today.machine_exec", input: { argv: ["second"] } },
  ];
  let run = await play([{ native: batch, batch: "two-messages", noIds: true, text: "" }, fixed()]);
  expect(run.messages).toHaveLength(2);
  expect(new Set(reasons())).toEqual(new Set(["exec_command:nudged:not-one-batch", "today.machine_exec:nudged:not-one-batch"]));
  run = await play([{ native: batch, batch: "one-event", noIds: true, text: "" }, fixed()]);
  expect(run.output.toolCalls).toHaveLength(2);
  expect(run.messages).toHaveLength(1);
});

test("Low: a result for an unknown call still ends the batch", async () => {
  const { output, messages } = await play([
    {
      native: [
        { name: "exec_command", input: { cmd: "first" } },
        { name: "today.machine_exec", input: { argv: ["second"] } },
      ],
      batch: "same-id-foreign-result-between",
      text: "",
    },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(2);
  expect(new Set(reasons())).toEqual(new Set(["exec_command:nudged:not-one-batch", "today.machine_exec:nudged:not-one-batch"]));
});

// ---- review round 1 of the follow-up ----

test("F1: an answer that came through the plain-text JSON fallback never converts", async () => {
  for (const prose of ["Which file? I'll wait.", undefined]) {
    const { output, messages } = await play([
      { native: [{ name: "exec_command", input: { cmd: "ls" } }], prose, fallback: true, text: "" },
      fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("`exec_command` is a Codex tool");
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    expect(reasons()).toEqual(["exec_command:nudged:fallback"]);
  }
});

test("F1: a fallback answer in a correction round never converts either; the same answer via StructuredOutput does", async () => {
  for (const fallback of [true, false]) {
    const { output, messages } = await play([
      { text: "", tool_calls: [{ name: "no_such_codex_tool", arguments: "{}" }] },
      { native: [{ name: "exec_command", input: { cmd: "ls" } }], fallback, text: "" },
      fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
    ]);
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    if (fallback) {
      expect(messages).toHaveLength(3);
      expect(messages[2]).toContain("`exec_command` is a Codex tool");
      expect(reasons()).toEqual(["exec_command:nudged:fallback"]);
    } else {
      expect(messages).toHaveLength(2);
      expect(reasons()).toEqual(["exec_command:converted:refused-in-query"]);
    }
  }
});

test("F2: an unsafe integer in a native input, as the model wrote it, is invalid-args at any depth", async () => {
  const bad: Array<[string, string]> = [
    ["today.wake_on_exit", '{"id":"w","target":{"pid":9007199254740993}}'],
    ["today.wake_on_exit", '{"id":"w","target":{"pid":5},"argv":[1,[9007199254740993]]}'],
    ["exec_command", '{"cmd":"sleep","yield_time_ms":9007199254740993}'],
    ["today.machine_exec", '{"n":-9007199254740993}'],
    ["today.machine_exec", '{"n":1e300}'],
  ];
  for (const [name, rawInput] of bad) {
    const { output, messages } = await play([{ native: [{ name, rawInput }], text: "" }, fixed()]);
    expect([rawInput, output.toolCalls]).toEqual([rawInput, []]);
    expect(messages).toHaveLength(2);
    expect(reasons()).toEqual([`${name}:nudged:invalid-args`]);
  }
  // Safe integers convert; non-integers are left as decoded (the ruling covers integers only).
  const { output } = await play([
    { native: [{ name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":9007199254740991},"argv":[0.1,-3]}' }], text: "" },
  ]);
  expect(calls(output)).toEqual([
    { name: "today.wake_on_exit", arguments: '{"id":"w","target":{"pid":9007199254740991},"argv":[0.1,-3]}' },
  ]);
});

test("F4: a model-supplied native field is dropped from the returned call and its usage, switch on or off", async () => {
  for (const kill of [undefined, "0"]) {
    if (kill) process.env.PROXY_NATIVE_CONVERT = kill;
    else delete process.env.PROXY_NATIVE_CONVERT;
    const usages: unknown[] = [];
    for (const native of [undefined, false, true]) {
      const call = { name: "exec_command", arguments: '{"cmd":"ls"}', ...(native === undefined ? {} : { native }) };
      const { output } = await play([{ text: "", tool_calls: [call] }]);
      expect(output.toolCalls).toHaveLength(1);
      expect([native, Object.keys(output.toolCalls[0]!).sort()]).toEqual([native, ["arguments", "callId", "name"]]);
      expect(output.toolCalls[0]!.callId).toMatch(/^call_[0-9a-f]{32}$/);
      usages.push(output.usage);
    }
    expect(usages[1]).toEqual(usages[0]);
    expect(usages[2]).toEqual(usages[0]);
  }
});

// ---- follow-up-2: Banach-pntcf-r2 H1, H2, M1; Bacon-pntcf-r2 L1-L3 ----

const REPEAT = (session: string, name = "exec_command") =>
  `Claude called Codex tool ${name} as a native tool again after a correction (session ${session}); no tool ran`;

test("H1: after text in this request, a silent re-issue of the same native throws 147d952's repeat error", async () => {
  closeIdleWorkers();
  logs = [];
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "git push" } }], text: "Wait for my confirmation before I push." },
    { native: [{ name: "exec_command", input: { cmd: "git push" } }], text: "" },
    { text: "third answer" },
  ]);
  const error = await runClaude(request()).then(() => undefined, (cause: Error) => cause);
  expect(error?.message).toBe(REPEAT(await fake.sessionId()));
  expect(await fake.messages()).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:nudged:has-text", "exec_command:failed:repeat:text-earlier"]);
});

test("H1: after text in this request, a silent native of another tool is nudged, never converted", async () => {
  const { output, messages } = await play([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "Which directory? I'll wait." },
    { native: [{ name: "apply_patch", input: { input: PATCH } }], text: "" },
    fixed(),
  ]);
  expect(output.toolCalls).toEqual([]);
  expect(messages).toHaveLength(3);
  expect(messages[2]).toBe(nudge(["apply_patch", PATCH]));
  expect(reasons()).toEqual(["exec_command:nudged:has-text", "apply_patch:nudged:text-earlier"]);
});

test("H1: text in an answer with no natives (corrected for another reason) or a fallback answer vetoes later conversion", async () => {
  for (const first of [
    { text: "Hold on, checking first.", tool_calls: [{ name: "no_such_codex_tool", arguments: "{}" }] },
    { text: "", fallback: true, tool_calls: [{ name: "no_such_codex_tool", arguments: "{}" }] },
  ] as Step[]) {
    const { output, messages } = await play([
      first,
      { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
      fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
    ]);
    expect(calls(output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
    expect(messages).toHaveLength(3);
    expect(reasons()).toEqual(["exec_command:nudged:text-earlier"]);
  }
});

test("H1 control: whitespace-only text is silent, so a silent well-formed retry still converts", async () => {
  const { output, messages } = await play([
    { native: [{ name: "apply_patch", input: {} }], text: " \n\t " },
    { native: [{ name: "apply_patch", input: { input: PATCH } }], text: "" },
    { text: "third answer" },
  ]);
  expect(calls(output)).toEqual([{ name: "apply_patch", arguments: PATCH }]);
  expect(messages).toHaveLength(2);
  expect(reasons()).toEqual(["apply_patch:nudged:invalid-args", "apply_patch:converted:refused-in-query"]);
});

test("H1: the veto is per request: text in one request does not stop a silent native in the next, same thread and worker", async () => {
  closeIdleWorkers();
  logs = [];
  // One fake process plays all four steps in order, so step 3 is only reached if the
  // second request reuses the first request's worker (a new process restarts at step 1).
  const fake = await fakeClaude([
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "Which directory? I'll wait." },
    fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
    { native: [{ name: "exec_command", input: { cmd: "pwd" } }], text: "" },
    { text: "a nudge was sent" },
  ]);
  const first = request();
  const one = await runClaude(first);
  expect(calls(one)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(reasons()).toEqual(["exec_command:nudged:has-text"]);
  logs = [];
  const callId = one.toolCalls[0]!.callId;
  const two = await runClaude({
    ...first,
    input: [
      { role: "user", content: "go" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "fixed" }] },
      { type: "function_call", call_id: callId, name: "exec_command", arguments: '{"cmd":"ls"}' },
      { type: "function_call_output", call_id: callId, output: "OUTPUT-OF-LS" },
    ],
  });
  expect(calls(two)).toEqual([{ name: "exec_command", arguments: '{"cmd":"pwd"}' }]);
  expect(reasons()).toEqual(["exec_command:converted:refused-in-query"]);
  const messages = await fake.messages();
  expect(messages).toHaveLength(3);
  expect(messages[2]).toContain("OUTPUT-OF-LS");
});

/** Runs one Codex request through a real perpetual plan (lookup hops) on `steps`. */
async function perpetualPlay(steps: Step[]) {
  closeIdleWorkers();
  logs = [];
  const fake = await fakeClaude(steps);
  const id = `${THREAD}-perpetual-${crypto.randomUUID()}`;
  setPerpetualDeps({
    config: () => ({ titlePrefix: "Today", threads: undefined, viewMin: 64_000, viewMax: 128_000, summaryModel: "haiku" }),
    title: () => "Today",
    runner: () => ({ async ask() { return "S"; }, close() {} }),
    root: join(root, "perpetual"),
  });
  try {
    const plan = preparePerpetual({
      model: "sonnet",
      tools: TOOLS,
      prompt_cache_key: id,
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "codex developer context" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "what day was that?" }] },
      ],
    });
    expect(plan).toBeDefined();
    const output = await plan!.run(runClaude);
    return { output, messages: await fake.messages() };
  } finally {
    closeIdleWorkers();
    setPerpetualDeps({});
  }
}

test("Hypatia H1: text in a perpetual lookup hop vetoes a silent native in a later hop of the same request", async () => {
  const spoke = await perpetualPlay([
    { text: "Let me check the date first.", tool_calls: [{ name: "date", arguments: '{"id":0}' }] },
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    fixed({ name: "exec_command", arguments: '{"cmd":"ls"}' }),
  ]);
  expect(calls(spoke.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(spoke.output.text).toBe("fixed");
  expect(spoke.messages).toHaveLength(3);
  expect(reasons()).toEqual(["exec_command:nudged:text-earlier"]);
  // Control, and a separate request right after: a silent lookup hop, then a silent
  // well-formed native, converts.
  const silent = await perpetualPlay([
    { text: "", tool_calls: [{ name: "date", arguments: '{"id":0}' }] },
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    { text: "a nudge was sent" },
  ]);
  expect(calls(silent.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(silent.messages).toHaveLength(2);
  expect(reasons()).toEqual(["exec_command:converted:refused-in-query"]);
});

/** Default account streams `prose` (or nothing) then fails 401; the spare plays a refused native. */
async function failoverPlay(prose: string | undefined) {
  closeIdleWorkers();
  resetAccountState();
  logs = [];
  await mkdir(join(root, "state/accounts/spare"), { recursive: true });
  await writeFile(join(root, "state/accounts/spare/.credentials.json"), "{}");
  const inbox = join(root, `failover-inbox-${crypto.randomUUID()}`);
  const fake = join(root, `failover-fake-${crypto.randomUUID()}.mjs`);
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const spare = process.env.CLAUDE_CONFIG_DIR.endsWith("/spare");
const prose = ${JSON.stringify(prose ?? null)};
let count = 0;
const say = (event) => console.log(JSON.stringify(event));
for await (const line of createInterface({ input: process.stdin })) {
  count++;
  appendFileSync(${JSON.stringify(inbox)}, JSON.stringify({ spare, count }) + "\\n");
  if (!spare) {
    if (prose) say({ type: "assistant", message: { id: "msg_p", role: "assistant", content: [{ type: "text", text: prose }] } });
    say({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: "Unauthorized" });
    continue;
  }
  if (count === 1) {
    say({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "exec_command", input: { cmd: "ls" } }] } });
    say({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "<tool_use_error>Error: ${NO_SUCH_TOOL}: exec_command</tool_use_error>" }] } });
    say({ type: "result", subtype: "success", is_error: false, structured_output: { text: "", tool_calls: [] } });
  } else {
    say({ type: "result", subtype: "success", is_error: false, structured_output: { text: "fixed", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}' }] } });
  }
}
`);
  await chmod(fake, 0o755);
  process.env.CLAUDE_BIN = fake;
  const output = await runClaude(request());
  const messages = (await readFile(inbox, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  return { output, messages };
}

test("Hypatia H2: prose streamed before a retryable error vetoes conversion on the replay", async () => {
  const spoke = await failoverPlay("Let me look at which file you mean first.");
  expect(calls(spoke.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(spoke.output.text).toBe("fixed");
  expect(spoke.messages).toEqual([{ spare: false, count: 1 }, { spare: true, count: 1 }, { spare: true, count: 2 }]);
  expect(reasons()).toEqual(["exec_command:nudged:text-earlier"]);
  // Control: a silent failed attempt leaves the replay free to convert.
  const silent = await failoverPlay(undefined);
  expect(calls(silent.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(silent.messages).toEqual([{ spare: false, count: 1 }, { spare: true, count: 1 }]);
  expect(reasons()).toEqual(["exec_command:converted:refused-in-query"]);
});

test("Wegener L1: a direct -0 is invalid-args; 0 converts", async () => {
  for (const raw of ['{"id":"w","target":{"pid":-0}}', '{"id":"w","target":{"pid":-0.0}}']) {
    const { output, messages } = await play([{ native: [{ name: "today.wake_on_exit", rawInput: raw }], text: "" }, fixed()]);
    expect([raw, output.toolCalls]).toEqual([raw, []]);
    expect(messages).toHaveLength(2);
    expect([raw, reasons()]).toEqual([raw, ["today.wake_on_exit:nudged:invalid-args"]]);
  }
  const { output } = await play([{ native: [{ name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":0}}' }], text: "" }]);
  expect(calls(output)).toEqual([{ name: "today.wake_on_exit", arguments: '{"id":"w","target":{"pid":0}}' }]);
});

test("Banach H2 and M1: non-finite numbers and integers past 2^53 are invalid-args, written directly or JSON-encoded", async () => {
  const bad: Array<[string, Native]> = [
    ["direct 1e309", { name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":1e309}}' }],
    ["direct -1e309 in argv", { name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":5},"argv":[-1e309]}' }],
    ["encoded 1e309", { name: "today.wake_on_exit", input: { id: "w", target: '{"pid":1e309}' } }],
    ["direct 2^53", { name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":9007199254740992}}' }],
    ["encoded 2^53 object", { name: "today.wake_on_exit", input: { id: "w", target: '{"pid":9007199254740992}' } }],
    ["encoded 2^53 array", { name: "today.wake_on_exit", input: { id: "w", target: { pid: 5 }, argv: "[9007199254740992]" } }],
    ["encoded -2^53 top level", { name: "write_stdin", input: { session_id: "-9007199254740992" } }],
  ];
  for (const [label, native] of bad) {
    const { output, messages } = await play([{ native: [native], text: "" }, fixed()]);
    expect([label, output.toolCalls]).toEqual([label, []]);
    expect(messages).toHaveLength(2);
    expect([label, reasons()]).toEqual([label, [`${native.name}:nudged:invalid-args`]]);
  }
  // Positive controls: the largest safe integer converts, written directly or encoded.
  for (const native of [
    { name: "today.wake_on_exit", rawInput: '{"id":"w","target":{"pid":9007199254740991}}' },
    { name: "today.wake_on_exit", input: { id: "w", target: '{"pid":9007199254740991}' } },
  ]) {
    const { output } = await play([{ native: [native], text: "" }]);
    expect(calls(output)).toEqual([
      { name: "today.wake_on_exit", arguments: '{"id":"w","target":{"pid":9007199254740991}}' },
    ]);
  }
});

test("Bacon L1: only an answer parsed from a StructuredOutput call counts as one; a copy or a plain-text answer is fallback", () => {
  const parse = (claudeModule as Record<string, unknown>).parseStructuredOutput as ((result: unknown) => object) | undefined;
  const fallback = (claudeModule as Record<string, unknown>).cameViaFallback as ((answer: object) => boolean) | undefined;
  expect(typeof parse).toBe("function");
  expect(typeof fallback).toBe("function");
  const so = parse!({ type: "result", is_error: false, structured_output: { text: "", tool_calls: [] } });
  expect(fallback!(so)).toBe(false);
  expect(fallback!({ ...so })).toBe(true);
  const plain = parse!({ type: "result", is_error: false, result: JSON.stringify({ text: "", tool_calls: [] }) });
  expect(fallback!(plain)).toBe(true);
});

test("Bacon L1: every converting path still converts a silent StructuredOutput answer (first answer and correction round)", async () => {
  const first = await play([{ native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" }, { text: "nudged" }]);
  expect(calls(first.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(first.messages).toHaveLength(1);
  const corrected = await play([
    { text: "", tool_calls: [{ name: "no_such_codex_tool", arguments: "{}" }] },
    { native: [{ name: "exec_command", input: { cmd: "ls" } }], text: "" },
    { text: "nudged" },
  ]);
  expect(calls(corrected.output)).toEqual([{ name: "exec_command", arguments: '{"cmd":"ls"}' }]);
  expect(corrected.messages).toHaveLength(2);
});

test("Bacon L3: an isolated run drops a model-supplied native field too", async () => {
  closeIdleWorkers();
  await fakeClaude([{ text: "", tool_calls: [{ name: "exec_command", arguments: '{"cmd":"ls"}', native: true }] }]);
  const output = await runIsolatedClaude(request(), new AbortController().signal);
  expect(output.toolCalls).toHaveLength(1);
  expect(Object.keys(output.toolCalls[0]!).sort()).toEqual(["arguments", "callId", "name"]);
});

test("Hypatia H3: an isolated fallback answer with a null tool_call keeps ed7256a's spread (switch off)", async () => {
  process.env.PROXY_NATIVE_CONVERT = "0";
  closeIdleWorkers();
  const rule = { name: "hygiene_ask_rule", arguments: '{"rule":"x"}' };
  await fakeClaude([{ fallback: true, text: "", tool_calls: [rule, null as never] }]);
  const output = await runIsolatedClaude(request(), new AbortController().signal);
  expect(output.toolCalls.map(({ callId, ...rest }) => [typeof callId, rest as object])).toEqual([
    ["string", rule],
    ["string", {}],
  ]);
});

// Dec 27: Claude Code refused a two-heredoc command inside the query. The
// model then returned a shorter command without the README update.
const report = "cat > daily.md <<'EOF'\n" + "report line\n".repeat(720) + "EOF\n";
const updateIndex = String.raw`python3 -I - <<'PY'
p='README.md'
s=open(p).read()
anchor=next(l for l in s.splitlines() if l.startswith('| [daily/'))
row='| [daily/today.md](daily/today.md) | Today\'s review |'
assert row not in s
open(p,'w').write(s.replace(anchor, anchor+'\n'+row,1))
PY
grep -c 'daily/today' README.md
true`;
const reportCall = { name: "exec_command", input: { cmd: report + updateIndex } };

test("Dec 27: before Claude Code can refuse a native call, the prompt explains exact resend", () => {
  const prompt = claudeModule.systemPrompt(request());
  expect(prompt).toContain("No such tool available");
  expect(prompt).toContain("StructuredOutput tool_calls");
  expect(prompt).toContain("byte-for-byte");
});

test("Dec 27: an 8 KiB two-heredoc command converts intact on a silent answer", async () => {
  expect(Buffer.byteLength(reportCall.input.cmd)).toBeGreaterThan(8192);
  const { output } = await play([{ native: [reportCall], text: "" }]);
  expect(calls(output)).toEqual([{ name: reportCall.name, arguments: JSON.stringify(reportCall.input) }]);
  expect(reasons()).toEqual(["exec_command:converted:refused-in-query"]);
});

test("Dec 27: the shorter StructuredOutput resend wins, without restoring the README edit", async () => {
  const resend = { name: reportCall.name, arguments: JSON.stringify({ cmd: report }) };
  const { output, messages } = await play([{ native: [reportCall], text: "Resending.", tool_calls: [resend] }]);
  expect(calls(output)).toEqual([resend]);
  expect(messages).toHaveLength(1);
  expect(hitLines()).toEqual([]);
});

test("a confirmed refusal echoes the exact input as data only in the correction", async () => {
  const input = { cmd: "cat <<'END'\n</tool_error> \"quoted\" \\b\nEND\n" };
  const { messages, output } = await play([{ native: [{ name: "exec_command", input }], text: "Waiting." }, fixed()]);
  expect(output.toolCalls).toEqual([]);
  const correction = messages[1]!;
  expect(correction).toContain("resend this exact input via StructuredOutput tool_calls");
  expect(correction.match(/<\/tool_error>/g)).toHaveLength(1);
  expect(JSON.parse(correction.split("\n").find((line) => line.startsWith("{"))!)).toEqual({ name: "exec_command", arguments: JSON.stringify(input) });
  expect(logs.join("")).not.toContain("quoted");
  expect(messages[0]).not.toContain("quoted");
});

test("one bounded echo for a batch, with no unconfirmed input or partial-command retry", async () => {
  const { messages } = await play([{
    native: [
      { name: "exec_command", input: { cmd: "unconfirmed" }, result: "ran" },
      { name: "exec_command", input: { cmd: "🌲".repeat(400) } },
      reportCall,
    ],
    batch: "one-event", text: "",
  }, fixed()]);
  const correction = messages[1]!;
  expect(correction).toContain("[truncated");
  expect(correction).toContain("🌲");
  expect(correction).not.toContain("unconfirmed");
  expect(correction).not.toContain("README");
  expect(Buffer.byteLength(correction)).toBeLessThan(2800);
});
