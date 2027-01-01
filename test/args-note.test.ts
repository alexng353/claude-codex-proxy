import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";

// proxy-args-structured-cmd option 3 (lead go 21:45 PCT Dec 31): with
// PROXY_ARGS_OBJECT_NOTE=1, a turn on a worker resumed from a stored session gets one
// line asking for object arguments. Canary run 5: chats whose first run resumed sent 68
// of 480 calls as strings (new chats 8 of 822), copying the string calls in their history.
// Off (unset or anything but "1"), and whenever object arguments are off, input is unchanged.

const NOTE = "send each function tool's arguments as a JSON object";
let directory = "";
let n = 0;
const saved: Record<string, string | undefined> = {};
const KEYS = ["CLAUDE_BIN", "PROXY_STATE_DIR", "CLAUDE_CONFIG_DIR", "PROXY_ARGS_OBJECT", "PROXY_ARGS_OBJECT_NOTE"];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "args-note-"));
  for (const k of KEYS) saved[k] = process.env[k];
  const mock = join(directory, "claude");
  await writeFile(mock, `#!/bin/sh
while IFS= read -r input; do
  printf '%s\\n' "$input" >> '${directory}/inputs'
  if printf '%s' "$input" | grep -q 'note-first' && ! printf '%s' "$input" | grep -q 'tool_result'; then
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"","tool_calls":[{"name":"lookup","arguments":{"query":"value"}}]}}'
  else
    printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"mock-ok","tool_calls":[]}}'
  fi
done
`);
  await chmod(mock, 0o755);
  process.env.CLAUDE_BIN = mock;
  process.env.PROXY_STATE_DIR = join(directory, "state");
  process.env.CLAUDE_CONFIG_DIR = join(directory, "claude-config");
});

beforeEach(() => {
  closeIdleWorkers();
  delete process.env.PROXY_ARGS_OBJECT;
  delete process.env.PROXY_ARGS_OBJECT_NOTE;
});

afterEach(() => closeIdleWorkers());

afterAll(async () => {
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  await rm(directory, { recursive: true, force: true });
});

const inputs = async () => (await readFile(join(directory, "inputs"), "utf8").catch(() => "")).split("\n").filter(Boolean);

/** Three turns of one chat: a fresh worker, a resume from its stored session, a live turn on that worker. */
async function chat(tools: unknown[] = [{ type: "function", name: "lookup", parameters: { type: "object" } }], extra: Record<string, unknown> = {}) {
  const base = { model: "claude-opus-5-5", instructions: `note-test-${++n}`, tools, ...extra };
  const send = async (input: unknown) => (await (await handleRequest(new Request("http://local/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...base, input }),
  }))).json()) as any;
  const before = (await inputs()).length;
  const first = await send("note-first");
  const call = first.output.find((item: any) => item.type === "function_call");
  const history: unknown[] = call
    ? [{ role: "user", content: "note-first" }, { type: "function_call", name: call.name, call_id: call.call_id, arguments: call.arguments }, { type: "function_call_output", call_id: call.call_id, output: "result" }]
    : [{ role: "user", content: "note-first" }, { role: "assistant", content: first.output[0].content[0].text }, { role: "user", content: "note-second" }];
  const live1 = await send(history);
  const afterLive = (await inputs()).length;
  closeIdleWorkers(); // idle expiry or a proxy restart: the next turn resumes the stored session
  const resumed = await send([...history, { role: "assistant", content: live1.output[0].content[0].text }, { role: "user", content: "note-third" }]);
  const again = await send([...history, { role: "assistant", content: live1.output[0].content[0].text }, { role: "user", content: "note-third" },
    { role: "assistant", content: resumed.output[0].content[0].text }, { role: "user", content: "note-fourth" }]);
  expect(again.output[0].content[0].text).toBe("mock-ok");
  const all = await inputs();
  return { fresh: all.slice(before, afterLive), resumed: all.slice(afterLive) };
}

test("on: turns on a resumed worker carry the line; a fresh worker's turns do not", async () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "1";
  const { fresh, resumed } = await chat();
  expect(fresh.length).toBeGreaterThan(0);
  for (const line of fresh) expect(line).not.toContain(NOTE);
  expect(resumed).toHaveLength(2);
  for (const line of resumed) expect(line).toContain(NOTE);
});

for (const value of [undefined, "", "0", "true"]) {
  test(`PROXY_ARGS_OBJECT_NOTE=${JSON.stringify(value)}: no line anywhere`, async () => {
    if (value !== undefined) process.env.PROXY_ARGS_OBJECT_NOTE = value;
    const { fresh, resumed } = await chat();
    for (const line of [...fresh, ...resumed]) expect(line).not.toContain(NOTE);
  });
}

test("object arguments off (PROXY_ARGS_OBJECT=0): no line even with the note flag", async () => {
  process.env.PROXY_ARGS_OBJECT = "0";
  process.env.PROXY_ARGS_OBJECT_NOTE = "1";
  const { resumed } = await chat();
  for (const line of resumed) expect(line).not.toContain(NOTE);
});

test("a request without function tools gets no line", async () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "1";
  const { resumed } = await chat([]);
  expect(resumed.length).toBeGreaterThan(0);
  for (const line of resumed) expect(line).not.toContain(NOTE);
});

// Canary design (pasc): the resumed-chat string share also falls by itself as histories
// written before object arguments age out, so the canary compares arms at the same time.
// PROXY_ARGS_OBJECT_NOTE=ab splits by chat: the Codex thread id (prompt_cache_key), hashed,
// so every worker of a chat stays in one arm across resumes and failovers (review r2: a
// session-id arm was redrawn on each fork, and a control fork inherited the line through
// its transcript). sha256: thread-a 8…, thread-c c… (note); thread-b f…, thread-d 7… (control).
import { resumedArgumentsNote, noteArm } from "../src/args-object";
const FN = [{ type: "function" }];

test("ab: the arm follows the thread id's hash, and no thread means no line", () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "ab";
  expect(noteArm("thread-a")).toBe("note");
  expect(noteArm("thread-c")).toBe("note");
  expect(noteArm("thread-b")).toBe("control");
  expect(noteArm("thread-d")).toBe("control");
  expect(noteArm(undefined)).toBe("off");
  expect(resumedArgumentsNote(FN, "thread-a")).toContain(NOTE);
  expect(resumedArgumentsNote(FN, "thread-b")).toBeUndefined();
});

test("1: every resumed worker is in the note arm, thread or not; off: none", () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "1";
  expect(resumedArgumentsNote(FN, "thread-b")).toContain(NOTE);
  expect(resumedArgumentsNote(FN, undefined)).toContain(NOTE);
  delete process.env.PROXY_ARGS_OBJECT_NOTE;
  expect(resumedArgumentsNote(FN, "thread-a")).toBeUndefined();
});

test("ab, note-arm chat: its resumed turns carry the line", async () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "ab";
  const { fresh, resumed } = await chat(undefined, { prompt_cache_key: "thread-a" });
  for (const line of fresh) expect(line).not.toContain(NOTE);
  expect(resumed).toHaveLength(2);
  for (const line of resumed) expect(line).toContain(NOTE);
});

test("ab, control-arm chat: never the line", async () => {
  process.env.PROXY_ARGS_OBJECT_NOTE = "ab";
  const { fresh, resumed } = await chat(undefined, { prompt_cache_key: "thread-b" });
  expect(resumed).toHaveLength(2);
  for (const line of [...fresh, ...resumed]) expect(line).not.toContain(NOTE);
});
