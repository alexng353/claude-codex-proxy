import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAccountState } from "../src/accounts";
import { repairToolArguments } from "../src/args-json";
import { closeIdleWorkers, runClaude, runIsolatedClaude } from "../src/claude";
import { nudgeMessage } from "../src/native-tools";
import { outputSchema, requestToPrompt } from "../src/request";
import { responseObject } from "../src/responses";
import type { ResponsesRequest } from "../src/types";
import { argsObjectRequest } from "./fixtures/args-object-request";

// proxy-args-structured-cmd (c1): with PROXY_ARGS_OBJECT=1, a function tool's arguments
// may come from Claude as a JSON object, so the command is escaped once (by the outer
// StructuredOutput layer) instead of twice. Measured on Forge's December rollouts
// (~/.cache/agent-tmp/pasc/REPORT.md): 2,461 of the 2,470 failures the repair leaves
// have every break inside a string value. Flag off, the schema and prompt are HEAD's.

const FLAG = "PROXY_ARGS_OBJECT";
const HEAD = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/args-object-head-5281e07.json"), "utf8")) as {
  schema: string;
  prompt: string;
};

// Same notation as args-json-replay.test.ts: ⧵ is one backslash.
const j = (strings: TemplateStringsArray, ...values: unknown[]) =>
  strings.reduce((text, part, i) => text + part + (i < values.length ? String(values[i]) : ""), "")
    .replaceAll("⧵", String.fromCharCode(92));

type Call = { name: string; arguments: unknown };
type Step = { text?: string; tool_calls?: Call[]; raw?: string };

let root = "";
let saved: Record<string, string | undefined> = {};
let logSpy: ReturnType<typeof spyOn>;
let errSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "args-object-"));
  saved = Object.fromEntries(["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", FLAG].map((key) => [key, process.env[key]]));
  await mkdir(join(root, "base"));
  await mkdir(join(root, "state"));
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  process.env.PROXY_STATE_DIR = join(root, "state");
  delete process.env[FLAG];
  closeIdleWorkers();
  resetAccountState();
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  errSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  closeIdleWorkers();
  resetAccountState();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

/**
 * A fake Claude Code that plays `steps`, one per stdin message (the last repeats). A
 * `raw` step answers with result text and no structured_output, as a cut-off answer does.
 * It records its argv and the text of every message it got.
 */
async function fakeClaude(steps: Step[]) {
  const fake = join(root, `fake-${crypto.randomUUID()}.mjs`);
  const inbox = join(root, `inbox-${crypto.randomUUID()}`);
  const argv = join(root, `argv-${crypto.randomUUID()}`);
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)));
const steps = ${JSON.stringify(steps)};
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const content = JSON.parse(line).message.content;
  appendFileSync(${JSON.stringify(inbox)}, JSON.stringify(content.map((block) => block.text ?? "").join("")) + "\\n");
  const step = steps[Math.min(count++, steps.length - 1)];
  if (step.raw !== undefined) {
    console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: step.raw }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: step.raw }));
    continue;
  }
  const output = { text: step.text ?? "", tool_calls: step.tool_calls ?? [] };
  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_so_" + count, name: "StructuredOutput", input: output }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: output }));
}
`);
  await chmod(fake, 0o755);
  process.env.CLAUDE_BIN = fake;
  return {
    messages: async () =>
      (await readFile(inbox, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string),
    argv: async () => JSON.parse(await readFile(argv, "utf8")) as string[],
  };
}

const request = (): ResponsesRequest => ({ ...argsObjectRequest(), prompt_cache_key: crypto.randomUUID() });

/** One turn through the proxy, as Codex would get it: the response's output items. */
async function turn(steps: Step[]) {
  const fake = await fakeClaude(steps);
  const req = request();
  const output = await runClaude(req);
  const items = responseObject(req, output).output as Array<Record<string, unknown>>;
  return { items, fake };
}

const argsOf = (items: Array<Record<string, unknown>>) =>
  items.filter((item) => item.type === "function_call").map((item) => item.arguments as string);

// ---------------------------------------------------------------------------------
// Kill switch (PROXY_ARGS_OBJECT=0): byte-identical to HEAD 5281e07.
// ---------------------------------------------------------------------------------
describe("flag off", () => {
  beforeEach(() => { process.env[FLAG] = "0"; });
  for (const value of ["0"]) {
    test(`${FLAG}=${JSON.stringify(value)}: schema and prompt are HEAD 5281e07's, byte for byte`, () => {
      process.env[FLAG] = value;
      expect(JSON.stringify(outputSchema(request().tools ?? []))).toBe(HEAD.schema);
      expect(requestToPrompt(argsObjectRequest())).toBe(HEAD.prompt);
    });
  }

  test("the --json-schema the CLI is started with is HEAD's", async () => {
    const { fake } = await turn([{ text: "done" }]);
    const argv = await fake.argv();
    expect(argv[argv.indexOf("--json-schema") + 1]).toBe(HEAD.schema);
  });
});

// ---------------------------------------------------------------------------------
// Default on (proxy-args-default-on, after canary run 5): unset or any value but "0" is on.
// ---------------------------------------------------------------------------------
describe("default on", () => {
  for (const value of [undefined, "", "1", "true", "yes"]) {
    test(`${FLAG}=${JSON.stringify(value)}: the schema and prompt offer an object`, () => {
      if (value === undefined) delete process.env[FLAG];
      else process.env[FLAG] = value;
      const args = (outputSchema(request().tools ?? []) as any).properties.tool_calls.items.properties.arguments;
      expect(args.anyOf.map((branch: { type: string }) => branch.type)).toEqual(["object", "string"]);
      expect(requestToPrompt(argsObjectRequest())).toContain("arguments must be the JSON object of its parameters, not a string.");
    });
  }

  test("unset: an object reaches Codex as its JSON string", async () => {
    delete process.env[FLAG];
    const { items } = await turn([{ text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: "ls" } }] }]);
    expect(argsOf(items)).toEqual(['{"cmd":"ls"}']);
  });
});

// ---------------------------------------------------------------------------------
// Flag on: the schema and prompt offer an object.
// ---------------------------------------------------------------------------------
describe("flag on: schema and prompt", () => {
  beforeEach(() => { process.env[FLAG] = "1"; });

  test("arguments accepts an object or a string; nothing else in the schema moves", () => {
    const schema = outputSchema(request().tools ?? []) as any;
    const args = schema.properties.tool_calls.items.properties.arguments;
    expect(args.anyOf.map((branch: { type: string }) => branch.type)).toEqual(["object", "string"]);
    const head = JSON.parse(HEAD.schema);
    delete schema.properties.tool_calls.items.properties.arguments;
    delete head.properties.tool_calls.items.properties.arguments;
    expect(schema).toEqual(head);
  });

  test("the CLI is started with the object schema", async () => {
    const { fake } = await turn([{ text: "done" }]);
    const argv = await fake.argv();
    expect(argv[argv.indexOf("--json-schema") + 1]).toBe(JSON.stringify(outputSchema(request().tools ?? [])));
    expect(argv[argv.indexOf("--json-schema") + 1]).not.toBe(HEAD.schema);
  });

  test("the prompt asks for an object for function tools and a raw string for custom tools", () => {
    const prompt = requestToPrompt(argsObjectRequest());
    expect(prompt).not.toContain("For a function tool, arguments must be a JSON object encoded as a string.");
    expect(prompt).toContain("For a function tool, arguments must be the JSON object of its parameters, not a string.");
    expect(prompt).toContain("For a custom tool, arguments must be the exact raw input string.");
    // Only the tool-instruction paragraph changes.
    const differ = prompt.split("\n").filter((line, i) => line !== HEAD.prompt.split("\n")[i]);
    expect(differ).toHaveLength(1);
    expect(differ[0]).toStartWith("You are the model inside the Codex agent loop.");
  });
});

// ---------------------------------------------------------------------------------
// Real failures (Forge, December), scrubbed: paths and names shortened, every
// backslash, quote and escape kept as recorded. Each fails today's repair as a
// string; sent as an object it reaches Codex as exactly that value.
// ---------------------------------------------------------------------------------
const FAILURES: ReadonlyArray<readonly [string, string, string, Record<string, unknown>]> = [
  ["exec_command: lone pipes beside an escaped backslash-quote", "exec_command",
    j`{"cmd":"cd ~/w; grep -n 'chk bash⧵|cmd=(⧵|DRY' install.sh | head; grep -c '⧵⧵⧵⧵⧵"' install.sh"}`,
    { cmd: j`cd ~/w; grep -n 'chk bash⧵|cmd=(⧵|DRY' install.sh | head; grep -c '⧵⧵"' install.sh` }],
  ["exec_command: escaped quotes beside lone pipes", "exec_command",
    j`{"cmd":"cd ~/w && grep -n '⧵"stale-park⧵"⧵|⧵"reservation-failed⧵"' src/worker-events.ts"}`,
    { cmd: j`cd ~/w && grep -n '"stale-park"⧵|"reservation-failed"' src/worker-events.ts` }],
  ["exec_command: regex group beside a quoted name and a number field", "exec_command",
    j`{"cmd":"cd ~/w && grep -rnE 'set_var⧵(⧵s*⧵"(XDG_STATE_HOME|HOME)' . | head","max_output_tokens":2000}`,
    { cmd: j`cd ~/w && grep -rnE 'set_var⧵(⧵s*"(XDG_STATE_HOME|HOME)' . | head`, max_output_tokens: 2000 }],
  ["exec_command: the bare command with no JSON around it", "exec_command",
    j`cd ~/w && grep -rn 'IconNamed⧵|Lucide::[A-Za-z]*⧵.path()' src | head -5`,
    { cmd: j`cd ~/w && grep -rn 'IconNamed⧵|Lucide::[A-Za-z]*⧵.path()' src | head -5` }],
  ["machine_exec: escaped quotes in argv beside a lone pipe", "today.machine_exec",
    j`{"machine":"arch","argv":["bash","-c","for d in */; do echo ⧵"$d $(cat $d.worktree)⧵"; done; grep -rn 'fast-lane/lock⧵|CARGO_TARGET_DIR' ~/bin | head"]}`,
    { machine: "arch", argv: ["bash", "-c", j`for d in */; do echo "$d $(cat $d.worktree)"; done; grep -rn 'fast-lane/lock⧵|CARGO_TARGET_DIR' ~/bin | head`] }],
  ["write_stdin: a perl regex with backslash-n beside lone escapes", "write_stdin",
    j`{"session_id":60879,"chars":"perl -0pi -e 's/still = at⧵.map_or⧵(stale, ⧵|at⧵| ⧵{⧵n⧵s*x⧵)/still = stale/' $W⧵n"}`,
    { session_id: 60879, chars: j`perl -0pi -e 's/still = at⧵.map_or⧵(stale, ⧵|at⧵| ⧵{⧵n⧵s*x⧵)/still = stale/' $W` + "\n" }],
  ["machine_write_file: a script body with newlines, escaped quotes and a lone dollar", "today.machine_write_file",
    j`{"path":"~/w/diag.sh","content":"#!/usr/bin/env bash⧵nn=$(git show HEAD:f | grep -n 'fn x' | cut -d: -f1)⧵ngit show HEAD:f | sed -n ⧵"$((n-2)),$((n+40))p⧵"⧵necho ⧵$HOME⧵n"}`,
    { path: "~/w/diag.sh", content: "#!/usr/bin/env bash\nn=$(git show HEAD:f | grep -n 'fn x' | cut -d: -f1)\ngit show HEAD:f | sed -n \"$((n-2)),$((n+40))p\"\necho \\$HOME\n" }],
  ["send_message_to_thread: a report with newlines, escaped quotes and a lone dollar", "today.send_message_to_thread",
    j`{"threadId":"t-1","clientMessageId":"plan-1","prompt":"PLAN: grep ⧵"a⧵|b⧵" logs⧵n- cost ⧵$5, sampled 06:06-06:12"}`,
    { threadId: "t-1", clientMessageId: "plan-1", prompt: j`PLAN: grep "a⧵|b" logs` + "\n" + j`- cost ⧵$5, sampled 06:06-06:12` }],
];

const toolName = (name: string) => name;

describe("flag on: recorded failures sent as objects", () => {
  for (const [shape, tool, recorded, value] of FAILURES) {
    test(shape, async () => {
      // Today: the recorded string still fails after the repair.
      expect(() => JSON.parse(repairToolArguments(recorded, { tool, silent: true }))).toThrow();
      process.env[FLAG] = "1";
      const { items } = await turn([{ text: "", tool_calls: [{ name: toolName(tool), arguments: value }] }]);
      const [args] = argsOf(items);
      expect(JSON.parse(args!)).toEqual(value);
      expect(args).toBe(JSON.stringify(value));
    });
  }
});

// ---------------------------------------------------------------------------------
// The valid-call equality check (REPORT.md: 108,319 of 108,319), on a scrubbed sample
// chosen for the encodings that differ: whitespace, \/, \u escapes, surrogate pairs,
// nested arrays and objects, numbers, booleans, null, key order.
// ---------------------------------------------------------------------------------
const VALID = [
  j`{"cmd":"ls -la"}`,
  j`{"cmd":"git log --oneline -5","workdir":"/w","yield_time_ms":10000}`,
  j`{"yield_time_ms":1000,"cmd":"sleep 1; echo done"}`,
  j`{ "cmd" : "echo hi" ,  "max_output_tokens" : 4000 }`,
  j`{"cmd":"grep -P '⧵⧵bfoo⧵⧵b' f | sed 's/⧵⧵//g'"}`,
  j`{"cmd":"echo ⧵"a⧵" ⧵⧵$x; printf '%s⧵⧵n' y"}`,
  j`{"cmd":"cat <<'EOF' > a.py⧵nprint(⧵"x⧵⧵ty⧵")⧵nEOF"}`,
  j`{"cmd":"curl -s https:⧵/⧵/example.com⧵/a"}`,
  j`{"prompt":"caf⧵u00e9 na⧵u00efve ⧵u2014 done"}`,
  j`{"prompt":"rocket ⧵ud83d⧵ude80 and é in raw form"}`,
  j`{"machine":"arch","argv":["bash","-c","echo $HOME"],"timeout_ms":30000}`,
  j`{"session_id":42,"chars":"⧵u0003"}`,
  j`{"session_id":42,"chars":"","yield_time_ms":250}`,
  j`{"threadId":"t","prompt":"line 1⧵nline 2⧵ttabbed⧵r⧵n","files":[]}`,
  j`{"query":"browser tools","limit":8}`,
  j`{"a":{"b":[1,2.5,-3,1e-7,0],"c":null,"d":true,"e":false}}`,
  j`{"cmd":["rg","-n","⧵⧵bTODO⧵⧵b","--","src"]}`,
  j`{}`,
  j`{"path":"~/w/x.md","content":"# Title⧵n⧵n- a ⧵"quoted⧵" item⧵n"}`,
  j`{"justification":"needs ⧵"network⧵"","cmd":"curl -sI example.com","sandbox_permissions":"require_escalated"}`,
];

describe("flag on: valid calls are unchanged", () => {
  test("sent as objects: every value reaches Codex deep-equal, key order included", async () => {
    process.env[FLAG] = "1";
    const { items } = await turn([{ text: "", tool_calls: VALID.map((args) => ({ name: "exec_command", arguments: JSON.parse(args) })) }]);
    const got = argsOf(items);
    expect(got).toHaveLength(VALID.length);
    got.forEach((args, i) => expect(JSON.stringify(JSON.parse(args))).toBe(JSON.stringify(JSON.parse(VALID[i]!))));
  });

  test("sent as strings: the bytes Codex gets are today's, valid or not", async () => {
    const strings = [...VALID, ...FAILURES.map(([, , recorded]) => recorded), j`{"cmd":"ls ⧵|`];
    const calls = strings.map((args) => ({ name: "exec_command", arguments: args }));
    const off = argsOf((await turn([{ text: "", tool_calls: calls }])).items);
    closeIdleWorkers();
    process.env[FLAG] = "1";
    const on = argsOf((await turn([{ text: "", tool_calls: calls }])).items);
    expect(on).toEqual(off);
    expect(off.slice(0, VALID.length)).toEqual(VALID);
  });
});

// ---------------------------------------------------------------------------------
// Custom tools (apply_patch) take raw text: an object is never turned into a patch.
// ---------------------------------------------------------------------------------
describe("flag on: custom tools", () => {
  beforeEach(() => { process.env[FLAG] = "1"; });
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n";

  test("an object for apply_patch is refused with a correction; the raw resend goes through", async () => {
    const { items, fake } = await turn([
      { text: "", tool_calls: [{ name: "apply_patch", arguments: { input: patch } }] },
      { text: "", tool_calls: [{ name: "apply_patch", arguments: patch }] },
    ]);
    const messages = await fake.messages();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("<tool_error>");
    expect(messages[1]).toContain("apply_patch");
    expect(messages[1]).toContain("exact raw input string");
    const custom = items.filter((item) => item.type === "custom_tool_call");
    expect(custom).toHaveLength(1);
    expect(custom[0]!.input).toBe(patch);
  });

  test("a model that keeps sending an object fails the turn; no patch is ever made", async () => {
    await fakeClaude([{ text: "", tool_calls: [{ name: "apply_patch", arguments: { input: patch } }] }]);
    await expect(runClaude(request())).rejects.toThrow("Claude CLI sent a JSON object to custom tool: apply_patch");
  });

  test("a mixed answer is refused whole: the function call does not run either", async () => {
    const { items, fake } = await turn([
      { text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: "ls" } }, { name: "apply_patch", arguments: { input: patch } }] },
      { text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: "ls" } }, { name: "apply_patch", arguments: patch }] },
    ]);
    expect(await fake.messages()).toHaveLength(2);
    expect(argsOf(items)).toEqual([JSON.stringify({ cmd: "ls" })]);
    expect(items.filter((item) => item.type === "custom_tool_call").map((item) => item.input)).toEqual([patch]);
  });
});

// ---------------------------------------------------------------------------------
// tool_search keeps its own item shape with an object.
// ---------------------------------------------------------------------------------
test("flag on: tool_search with object arguments becomes the same tool_search_call", async () => {
  process.env[FLAG] = "1";
  const { items } = await turn([{ text: "", tool_calls: [{ name: "__codex_tool_search", arguments: { query: "browser", limit: 8 } }] }]);
  const search = items.find((item) => item.type === "tool_search_call")!;
  expect(search.arguments).toEqual({ query: "browser", limit: 8 });
});

// ---------------------------------------------------------------------------------
// Truncation fails as safely as today.
// ---------------------------------------------------------------------------------
describe("truncated answers", () => {
  const cut = j`{"text":"","tool_calls":[{"name":"exec_command","arguments":{"cmd":"grep -n '⧵"x`;
  for (const flag of ["0", "1", undefined]) {
    test(`a cut-off object answer gets the delivery correction, then fails (${FLAG}=${flag ?? "unset"})`, async () => {
      if (flag) process.env[FLAG] = flag;
      const fake = await fakeClaude([{ raw: cut }]);
      await expect(runClaude(request())).rejects.toThrow("Claude CLI returned invalid structured output");
      expect(await fake.messages()).toHaveLength(2);
    });
  }

  test("an object missing its required field reaches Codex as today's string would", async () => {
    process.env[FLAG] = "0";
    const off = argsOf((await turn([{ text: "", tool_calls: [{ name: "exec_command", arguments: "{}" }] }])).items);
    closeIdleWorkers();
    process.env[FLAG] = "1";
    const on = argsOf((await turn([{ text: "", tool_calls: [{ name: "exec_command", arguments: {} }] }])).items);
    expect(on).toEqual(off);
    expect(on).toEqual(["{}"]);
  });
});

// ---------------------------------------------------------------------------------
// Review r1 (Opus 5.5): an object's numbers are already JS numbers when the proxy gets
// them, so an integer past 2^53 has been rounded. On today's string path its digits
// reach Codex as written; here the model is asked for the string form instead.
// ---------------------------------------------------------------------------------
describe("flag on: numbers an object cannot carry exactly", () => {
  beforeEach(() => { process.env[FLAG] = "1"; });

  test("an unsafe integer gets a correction; the string resend reaches Codex byte for byte", async () => {
    const exact = '{"session_id":12345678901234567890,"chars":"y"}';
    const { items, fake } = await turn([
      { text: "", tool_calls: [{ name: "write_stdin", arguments: JSON.parse(exact) }] },
      { text: "", tool_calls: [{ name: "write_stdin", arguments: exact }] },
    ]);
    const messages = await fake.messages();
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("<tool_error>");
    expect(messages[1]).toContain("write_stdin");
    expect(messages[1]).toContain("JSON-encoded string");
    expect(argsOf(items)).toEqual([exact]);
  });

  test("a safe 0 is not corrected", async () => {
    const { items, fake } = await turn([
      { text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: "ls", yield_time_ms: 0 } }] },
    ]);
    expect(await fake.messages()).toHaveLength(1);
    expect(argsOf(items)).toEqual(['{"cmd":"ls","yield_time_ms":0}']);
  });

  test("safe integers, floats and nested numbers pass with no correction", async () => {
    const value = { cmd: "ls", yield_time_ms: 9007199254740991, x: [1.5, -2, { y: 1e-7 }] };
    const { items, fake } = await turn([{ text: "", tool_calls: [{ name: "exec_command", arguments: value }] }]);
    expect(await fake.messages()).toHaveLength(1);
    expect(argsOf(items)).toEqual([JSON.stringify(value)]);
  });

  test("a model that keeps sending the unsafe integer fails the turn", async () => {
    await fakeClaude([{ text: "", tool_calls: [{ name: "write_stdin", arguments: { session_id: 12345678901234567890 } }] }]);
    await expect(runClaude(request())).rejects.toThrow("Claude CLI sent an inexact number in object arguments: write_stdin");
  });
});

describe("flag on: other paths (review r1)", () => {
  beforeEach(() => { process.env[FLAG] = "1"; });
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n";

  test("the plain-text JSON fallback with object arguments takes the same path", async () => {
    const answer = { text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: j`grep -n '⧵"x⧵"' f` } }] };
    const { items } = await turn([{ raw: JSON.stringify(answer) }]);
    expect(argsOf(items)).toEqual([JSON.stringify({ cmd: j`grep -n '⧵"x⧵"' f` })]);
  });

  test("the fallback with an object for apply_patch is refused, never a patch", async () => {
    const answer = { text: "", tool_calls: [{ name: "apply_patch", arguments: { input: patch } }] };
    await fakeClaude([{ raw: JSON.stringify(answer) }]);
    await expect(runClaude(request())).rejects.toThrow("Claude CLI sent a JSON object to custom tool: apply_patch");
  });

  for (const value of [null, ["*** Begin Patch"], 7, true]) {
    test(`apply_patch arguments ${JSON.stringify(value)} (fallback, no schema) are refused`, async () => {
      await fakeClaude([{ raw: JSON.stringify({ text: "", tool_calls: [{ name: "apply_patch", arguments: value }] }) }]);
      await expect(runClaude(request())).rejects.toThrow("Claude CLI sent a JSON object to custom tool: apply_patch");
    });
  }

  test("runIsolatedClaude refuses an object for a custom tool", async () => {
    await fakeClaude([{ text: "", tool_calls: [{ name: "apply_patch", arguments: { input: patch } }] }]);
    await expect(runIsolatedClaude(request(), new AbortController().signal)).rejects.toThrow(
      "Claude CLI sent a JSON object to custom tool: apply_patch",
    );
  });

  test("runIsolatedClaude stringifies an object for a function tool", async () => {
    await fakeClaude([{ text: "", tool_calls: [{ name: "exec_command", arguments: { cmd: "ls" } }] }]);
    const output = await runIsolatedClaude(request(), new AbortController().signal);
    expect(output.toolCalls.map((call) => call.arguments)).toEqual(['{"cmd":"ls"}']);
  });

  test("the native-call nudge shows the object form", () => {
    expect(nudgeMessage(["exec_command"])).toContain('"arguments":{');
    expect(nudgeMessage(["exec_command"])).not.toContain("<json string>");
  });
});

test("flag off: the native-call nudge is unchanged", () => {
  process.env[FLAG] = "0";
  expect(nudgeMessage(["exec_command"])).toContain('{"name":"exec_command","arguments":"<json string>"}');
});

// ---------------------------------------------------------------------------------
// Flag off at runtime: a reply that already carries non-string arguments takes
// 5281e07's path exactly (one turn, no new tool_error, no stringify, no number check).
// Same outcomes as logs/flagoff-5281e07.txt from the pasc probe, which ran 5281e07's tree.
// ---------------------------------------------------------------------------------
describe("flag off: object arguments take 5281e07's path", () => {
  beforeEach(() => { process.env[FLAG] = "0"; });
  const patch = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch\n";
  const cases: ReadonlyArray<readonly [string, Call[], unknown[][]]> = [
    ["function object", [{ name: "exec_command", arguments: { cmd: "ls" } }], [["function_call", { cmd: "ls" }]]],
    ["unsafe integer", [{ name: "write_stdin", arguments: { session_id: 12345678901234567890 } }], [["function_call", { session_id: 12345678901234567000 }]]],
    ["custom-tool object", [{ name: "apply_patch", arguments: { input: patch } }], [["custom_tool_call", { input: patch }]]],
    ["null", [{ name: "exec_command", arguments: null }], [["function_call", null]]],
  ];
  for (const [label, calls, expected] of cases) {
    test(label, async () => {
      const { items, fake } = await turn([{ text: "", tool_calls: calls }]);
      expect(await fake.messages()).toHaveLength(1);
      expect(items.map((item) => [item.type, item.type === "function_call" ? item.arguments : item.input])).toEqual(expected);
    });
  }
  test("tool_search object still throws as before", async () => {
    await fakeClaude([{ text: "", tool_calls: [{ name: "__codex_tool_search", arguments: { query: "x" } }] }]);
    const req = request();
    await expect(runClaude(req).then((output) => responseObject(req, output))).rejects.toThrow("Tool search arguments must be valid JSON");
  });
});
