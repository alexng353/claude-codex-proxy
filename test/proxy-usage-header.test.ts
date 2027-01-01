import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetAccountState } from "../src/accounts";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";

// x-proxy-usage (Today's summary-haiku-switch): a non-streaming /v1/responses reply
// carries the request's real Claude tokens, summed over every worker turn of the
// request, as integers only. The body, with its visible estimate and reasoning_tokens
// 0, is the same with or without it. A fake CLI answers; USAGE_MODE (a file, read per
// turn) says which results carry a usage block. "overlap-N" in the input answers after
// 200 ms with usage(N); a worker on the account "spare" answers with usage(50).

let directory = "";
let modeFile = "";
const old: Record<string, string | undefined> = {};

beforeAll(async () => {
  // BASELINE predates object tool-call arguments (default on), whose prompt line is longer.
  old.PROXY_ARGS_OBJECT = process.env.PROXY_ARGS_OBJECT;
  process.env.PROXY_ARGS_OBJECT = "0";
  directory = await mkdtemp(join(tmpdir(), "proxy-usage-header-"));
  modeFile = join(directory, "mode");
  const executable = join(directory, "claude.js");
  await writeFile(
    executable,
    `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
let turn = 0;
const spare = (process.env.CLAUDE_CONFIG_DIR ?? '').endsWith('/spare');
const usage = (i) => ({ input_tokens: 10 + i, cache_read_input_tokens: 100 + i,
  cache_creation_input_tokens: 20 + i, output_tokens: 7 + i, output_tokens_details: { thinking_tokens: 3 + i } });
for await (const line of createInterface({ input: process.stdin })) {
  turn++;
  const mode = readFileSync(process.env.USAGE_MODE, 'utf8').trim();
  const wrongTool = !spare && line.includes('needs-correction') && turn === 1;
  let out = { type: 'result', subtype: 'success', is_error: false,
    structured_output: wrongTool ? { text: '', tool_calls: [{ name: 'nope', arguments: '{}' }] }
      : { text: 'answer', tool_calls: [] } };
  if (mode === 'with' || (mode === 'first-only' && turn === 1)) out.usage = usage(turn - 1);
  if (mode === 'no-thinking') out.usage = { ...usage(0), output_tokens_details: undefined };
  if (mode === 'missing-cache') {
    out.usage = usage(turn - 1);
    if (turn === 2) delete out.usage.cache_read_input_tokens;
  }
  if (mode === 'unsafe') out.usage = { ...usage(0), cache_read_input_tokens: 2 ** 53 };
  if (mode === 'big') out.usage = { ...usage(turn - 1), input_tokens: 5e15 };
  if (mode === 'failover')
    out = spare ? { ...out, usage: usage(50) }
      : { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'rate limit', usage: usage(0) };
  // The first answer needs a correction, and the correction hits quota.
  if (mode === 'failover-correction')
    out = spare ? { ...out, usage: usage(50) }
      : turn === 1 ? { ...out, usage: usage(0) }
      : { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'rate limit', usage: usage(1) };
  const overlap = line.match(/overlap-(\\d+)/);
  if (overlap) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    out.usage = usage(Number(overlap[1]));
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
}
`,
  );
  await chmod(executable, 0o755);
  for (const key of ["CLAUDE_BIN", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR", "USAGE_MODE"])
    old[key] = process.env[key];
  process.env.CLAUDE_BIN = executable;
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "config");
  process.env.USAGE_MODE = modeFile;
});

afterAll(async () => {
  closeIdleWorkers();
  for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

const base = {
  model: "claude-haiku-5-5",
  instructions: "proxy-usage-header-test",
  reasoning: { effort: "none" },
  tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
};

async function post(mode: string, body: Record<string, unknown>) {
  await writeFile(modeFile, mode);
  const response = await handleRequest(
    new Request("http://local/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...base, ...body }),
    }),
  );
  return { response, text: await response.text(), header: response.headers.get("x-proxy-usage") };
}

/** The body with its per-response random ids and clock removed. */
const stable = (text: string) =>
  text.replace(/"([a-z]+)_[0-9a-f]{32}"/g, '"$1_ID"').replace(/"created_at":\d+/, '"created_at":0');

test("a non-streaming reply carries the real tokens, integers only, and the body is unchanged", async () => {
  const withUsage = await post("with", { input: "plain request" });
  expect(withUsage.response.status).toBe(200);
  expect(withUsage.header).toBe('{"input":10,"cache_read":100,"cache_write":20,"output":7,"thinking":3}');
  const parsed = JSON.parse(withUsage.header!);
  expect(Object.keys(parsed)).toEqual(["input", "cache_read", "cache_write", "output", "thinking"]);
  expect(Object.values(parsed).every((value) => Number.isInteger(value))).toBe(true);

  // The same request where Claude reports no usage: no header, and the same body.
  const without = await post("without", { input: "plain request" });
  expect(without.response.status).toBe(200);
  expect(without.header).toBeNull();
  expect(stable(withUsage.text)).toBe(stable(without.text));
  const body = JSON.parse(withUsage.text);
  expect(body.usage.output_tokens_details).toEqual({ reasoning_tokens: 0 });
  expect(body.usage.input_tokens).not.toBe(10);
});

test("a correction turn is summed into the request's tokens", async () => {
  const corrected = await post("with", { input: "needs-correction one" });
  expect(corrected.response.status).toBe(200);
  expect(JSON.parse(corrected.text).output[0].content[0].text).toBe("answer");
  // Turn 1 (wrong tool) 10/100/20/7/3 plus turn 2 (the correction) 11/101/21/8/4.
  expect(corrected.header).toBe('{"input":21,"cache_read":201,"cache_write":41,"output":15,"thinking":7}');
});

test("no header when any turn's count is missing: never a partial number", async () => {
  const partial = await post("first-only", { input: "needs-correction two" });
  expect(partial.response.status).toBe(200);
  expect(partial.header).toBeNull();
  // Without a thinking count, 0 thinking would be a guess: no header either.
  const noThinking = await post("no-thinking", { input: "no thinking count" });
  expect(noThinking.response.status).toBe(200);
  expect(noThinking.header).toBeNull();
});

test("a streaming reply never carries the header", async () => {
  const streamed = await post("with", { input: "streamed request", stream: true });
  expect(streamed.response.status).toBe(200);
  expect(streamed.text).toContain("response.completed");
  expect(streamed.header).toBeNull();
});

test("a turn counts only with all five counts as safe integers, and the sums stay safe", async () => {
  // The correction turn has no cache_read: the total would miss it.
  const missing = await post("missing-cache", { input: "needs-correction three" });
  expect(missing.response.status).toBe(200);
  expect(missing.header).toBeNull();
  // 2^53 is an integer, but not one a sum can carry exactly.
  const unsafe = await post("unsafe", { input: "unsafe count" });
  expect(unsafe.response.status).toBe(200);
  expect(unsafe.header).toBeNull();
  // Each turn's 5e15 is safe; their sum, 1e16, is not.
  const big = await post("big", { input: "needs-correction four" });
  expect(big.response.status).toBe(200);
  expect(big.header).toBeNull();
});

test("overlapping requests each carry only their own tokens", async () => {
  await writeFile(modeFile, "with");
  const send = (input: string) =>
    handleRequest(
      new Request("http://local/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...base, input }),
      }),
    );
  const [a, b] = await Promise.all([send("overlap-20 first"), send("overlap-30 second")]);
  expect(a.headers.get("x-proxy-usage")).toBe('{"input":30,"cache_read":120,"cache_write":40,"output":27,"thinking":23}');
  expect(b.headers.get("x-proxy-usage")).toBe('{"input":40,"cache_read":130,"cache_write":50,"output":37,"thinking":33}');
});

/** The body 7a08d76 (before x-proxy-usage) gave this request, ids and clock masked. */
const BASELINE =
  '{"id":"resp_ID","object":"response","created_at":0,"status":"completed","error":null,"incomplete_details":null,' +
  '"model":"claude-haiku-5-5","output":[{"id":"msg_ID","type":"message","status":"completed","role":"assistant",' +
  '"phase":"final_answer","content":[{"type":"output_text","annotations":[],"text":"answer"}]}],' +
  '"parallel_tool_calls":true,"tool_choice":"auto","tools":[{"type":"function","name":"lookup","parameters":{"type":"object"}}],' +
  '"usage":{"input_tokens":490,"input_tokens_details":{"cached_tokens":0},"output_tokens":4,' +
  '"output_tokens_details":{"reasoning_tokens":0},"total_tokens":494}}';

test("the body matches the one from before the header", async () => {
  // Effort low: the base predates effort none.
  const reply = await post("with", { input: "plain request", reasoning: { effort: "low" } });
  expect(reply.response.status).toBe(200);
  expect(stable(reply.text)).toBe(BASELINE);
});

for (const [mode, input, expected, why] of [
  ["failover", "failover request", '{"input":70,"cache_read":250,"cache_write":90,"output":64,"thinking":56}',
    // default's 429 turn 10/100/20/7/3 plus spare's answer 60/150/70/57/53.
    "a failed turn"],
  ["failover-correction", "needs-correction failover", '{"input":81,"cache_read":351,"cache_write":111,"output":72,"thinking":60}',
    // default's wrong-tool turn 10/100/20/7/3 and its 429 correction 11/101/21/8/4,
    // then spare's replay 60/150/70/57/53.
    "a correction that failed"],
] as const)
test(`a failover after ${why}: every turn on both accounts is summed`, async () => {
  const state = process.env.PROXY_STATE_DIR;
  process.env.PROXY_STATE_DIR = join(directory, `${mode}-state`);
  await mkdir(join(directory, `${mode}-state`, "accounts", "spare"), { recursive: true });
  await writeFile(join(directory, `${mode}-state`, "accounts", "spare", ".credentials.json"), "{}");
  closeIdleWorkers();
  resetAccountState();
  try {
    const failover = await post(mode, { input });
    expect(failover.response.status).toBe(200);
    expect(JSON.parse(failover.text).output[0].content[0].text).toBe("answer");
    expect(failover.header).toBe(expected);
  } finally {
    closeIdleWorkers();
    resetAccountState();
    process.env.PROXY_STATE_DIR = state;
  }
});
