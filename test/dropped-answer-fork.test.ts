// q proxy-steer-fork-resume: a steer that Codex lands while a request runs drops the
// answer the proxy returned. The proxy forks the parked worker's session at the kept
// answer's checkpoint (found by its accepted StructuredOutput id) and sends only what
// came after; anything doubtful replays in full and logs why.
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as claude from "../src/claude";
import { resetAccountState } from "../src/accounts";
import { pinThreadAccount, setThreadAgentName } from "../src/sessions";
import { flushWorkerEvents } from "../src/worker-events";
import type { ResponseInputItem } from "../src/types";

import { afterEach, beforeEach, expect, test } from "bun:test";

const { closeIdleWorkers, runClaude } = claude;
// Looked up, not imported by name, so this file also loads (and runs red) on a base without the seam.
type Hooks = { afterRead?: (source: { close(reason: "shutdown"): void }) => void };
const droppedAnswerTestHooks: Hooks = (claude as { droppedAnswerTestHooks?: Hooks }).droppedAnswerTestHooks ?? {};

/** What the fake CLI answers next, one entry per answer (corrections included). */
type Step = {
  text: string;
  tool_calls?: Array<{ name: string; arguments: string }>;
  /** The transcript writes no checkpoint for this answer. */
  noCheckpoint?: boolean;
  /** The checkpoint line reaches the transcript out of order: after the next answer's call. */
  lateCheckpoint?: boolean;
  /** The transcript holds this answer's checkpoint twice. */
  dupCheckpoint?: boolean;
  /** The stream shows no StructuredOutput call or result for this answer. */
  noStreamId?: boolean;
  /** Claude Code first rejects a StructuredOutput call (an error tool_result), then accepts. */
  cliRetry?: boolean;
  /** After the accepted call, the stream shows a second call with the same text that Claude Code rejected. */
  rejectAfter?: boolean;
  /** The text the transcript records, when it differs from the answer. */
  transcriptText?: string;
  /** Fail with an expired token on the first account (forces a failover). */
  expire?: boolean;
  /** The run ends in a failed result on a healthy account: a CLI error, output that is not
   * structured, or a prompt that is too long. */
  fail?: "error" | "invalid" | "too-long";
};

let root: string;
let saved: Record<string, string | undefined>;

const read = async (name: string) =>
  existsSync(join(root, name))
    ? (await readFile(join(root, name), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];

async function script(steps: Step[]) {
  await writeFile(join(root, "script.json"), JSON.stringify(steps));
  await writeFile(join(root, "cursor"), "0");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dropped-answer-fork-"));
  const base = join(root, "base");
  const state = join(root, "state");
  await mkdir(join(base, "projects", "probe"), { recursive: true });
  await mkdir(join(state, "accounts", "spare"), { recursive: true });
  await writeFile(join(state, "accounts", "spare", ".credentials.json"), "{}");
  const fake = join(root, "fake.mjs");
  // Stream and transcript carry the same tool_use ids, as Claude Code 2.1.340 does
  // (probe ~/.cache/agent-tmp/psfr/tools/probe.sh, Dec 9); each transcript entry names
  // its parent, as the real transcripts on Forge do (tools/chain.py, Dec 10).
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const root = ${JSON.stringify(root)};
const argv = process.argv.slice(2);
const id = argv[argv.indexOf("--session-id") + 1];
const spare = (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith("/spare");
const file = join(root, "base", "projects", "probe", id + ".jsonl");
let parent = null;
const line = (value) => appendFileSync(file, JSON.stringify(value) + "\\n");
const entry = (value) => {
  const uuid = crypto.randomUUID();
  line({ uuid, parentUuid: parent, ...value });
  parent = uuid;
  return uuid;
};
const say = (value) => console.log(JSON.stringify(value));
appendFileSync(join(root, "launches.jsonl"), JSON.stringify({ spare, session: id, argv }) + "\\n");
let late = [];
for await (const input of createInterface({ input: process.stdin })) {
  const steps = JSON.parse(readFileSync(join(root, "script.json"), "utf8"));
  const cursor = Number(readFileSync(join(root, "cursor"), "utf8"));
  writeFileSync(join(root, "cursor"), String(cursor + 1));
  const step = steps[cursor] ?? { text: "extra" };
  appendFileSync(join(root, "inputs.jsonl"), JSON.stringify({ spare, session: id, line: input }) + "\\n");
  if (step.expire && !spare) {
    say({ type: "result", is_error: true, api_error_status: 401, result: "OAuth access token has expired" });
    continue;
  }
  entry({ type: "user", message: { content: [{ type: "text", text: input }] } });
  if (step.fail === "error") {
    say({ type: "result", is_error: true, result: "No conversation found with session ID: " + id });
    continue;
  }
  if (step.fail === "too-long") {
    say({ type: "result", is_error: true, result: "Prompt is too long: 250000 tokens > 200000 maximum" });
    continue;
  }
  if (step.fail === "invalid") {
    say({ type: "result", is_error: false, result: "not structured" });
    continue;
  }
  const output = { text: step.text, tool_calls: step.tool_calls ?? [] };
  const rejected = (bad) => {
    const use = { type: "tool_use", name: "StructuredOutput", id: bad, input: { ...output } };
    const result = { type: "tool_result", tool_use_id: bad, is_error: true, content: "schema" };
    entry({ type: "assistant", message: { content: [use] } });
    entry({ type: "user", message: { content: [result] } });
    say({ type: "assistant", message: { id: "m" + cursor + bad, content: [use] } });
    say({ type: "user", message: { content: [result] } });
  };
  if (step.cliRetry) rejected("toolu_bad_" + cursor);
  const useId = "toolu_" + crypto.randomUUID().replaceAll("-", "");
  const use = { type: "tool_use", name: "StructuredOutput", id: useId, input: { ...output, text: step.transcriptText ?? step.text } };
  const result = { type: "tool_result", tool_use_id: useId, content: "ok" };
  const useEntry = entry({ type: "assistant", message: { content: [use] } });
  // A checkpoint flushed late lands after the next answer's call.
  for (const write of late) write();
  late = [];
  if (!step.noCheckpoint) {
    const write = () => {
      for (let copy = 0; copy < (step.dupCheckpoint ? 2 : 1); copy++) {
        const uuid = crypto.randomUUID();
        line({ type: "user", uuid, parentUuid: useEntry, message: { content: [result] } });
        if (!step.lateCheckpoint) parent = uuid;
        appendFileSync(join(root, "checkpoints.jsonl"), JSON.stringify({ session: id, uuid, step: cursor, id: useId }) + "\\n");
      }
    };
    if (step.lateCheckpoint) late.push(write);
    else write();
  }
  if (!step.noStreamId) {
    say({ type: "assistant", message: { id: "m" + cursor, content: [use] } });
    say({ type: "user", message: { content: [result] } });
  }
  if (step.rejectAfter) rejected("toolu_after_" + cursor);
  say({ type: "result", is_error: false, structured_output: output });
}
`);
  await chmod(fake, 0o755);
  saved = Object.fromEntries(
    ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "PROXY_DROPPED_ANSWER_MAX_BYTES"].map((k) => [k, process.env[k]]),
  );
  process.env.CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.PROXY_STATE_DIR = state;
});

afterEach(async () => {
  if (droppedAnswerTestHooks) droppedAnswerTestHooks.afterRead = undefined;
  closeIdleWorkers();
  await flushWorkerEvents();
  resetAccountState();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true });
});

const tools = [{ type: "function", name: "valid", parameters: { type: "object", properties: {} } }];
const valid = [{ name: "valid", arguments: "{}" }];
const user = (content: string): ResponseInputItem => ({ role: "user", content }) as ResponseInputItem;
const assistant = (content: string): ResponseInputItem => ({ role: "assistant", content }) as ResponseInputItem;
type Answer = { text: string; toolCalls: Array<{ name: string; arguments: string; callId: string }> };

/** How Codex records an answer: its text, its calls, and (for calls) their outputs. */
function echo(answer: Answer, next: string): ResponseInputItem[] {
  if (answer.toolCalls.length === 0) return [assistant(answer.text), user(next)];
  return [
    ...(answer.text ? [assistant(answer.text)] : []),
    ...answer.toolCalls.map((c) => ({ type: "function_call", call_id: c.callId, name: c.name, arguments: c.arguments }) as ResponseInputItem),
    ...answer.toolCalls.map((c) => ({ type: "function_call_output", call_id: c.callId, output: "ok " + next }) as ResponseInputItem),
  ];
}

/** Runs `requests` requests on one chat; the last answer is the one Codex drops. */
async function chat(steps: Step[], requests = 3, first: ResponseInputItem = user("u1"), base: Record<string, unknown> = {}) {
  const key = crypto.randomUUID();
  await script(steps);
  const send = (input: ResponseInputItem[], extra: Record<string, unknown> = {}) =>
    runClaude({ model: "sonnet", input, prompt_cache_key: key, tools, ...base, ...extra } as never) as Promise<Answer>;
  const history: ResponseInputItem[] = [first];
  let last: Answer | undefined;
  for (let i = 1; i <= requests; i++) {
    last = await send(history);
    if (i < requests) history.push(...echo(last, `u${i + 1}`));
  }
  return { key, send, history, dropped: last! };
}

const lastLaunch = async () => (await read("launches.jsonl")).at(-1);
const checkpointOf = async (step: number) => (await read("checkpoints.jsonl")).filter((c) => c.step === step);
const resumedAt = (launch: { argv: string[] }) =>
  launch.argv.includes("--resume-session-at") ? launch.argv[launch.argv.indexOf("--resume-session-at") + 1] : undefined;
const flag = (launch: { argv: string[] }, name: string) => launch.argv[launch.argv.indexOf(name) + 1];
const events = async () => {
  await flushWorkerEvents();
  return read("state/worker-events.jsonl");
};
const droppedEvents = async () => (await events()).filter((e) => e.kind === "dropped-answer");
const parentSession = async () => (await read("launches.jsonl"))[0].session as string;
const transcript = (session: string) => join(root, "base", "projects", "probe", `${session}.jsonl`);
const count = (text: string, part: string) => text.split(part).length - 1;

/** The parked source worker was retired: closed as dropped-answer, never handed out again. */
async function expectRetired(session: string) {
  const closes = (await events()).filter((e) => e.kind === "close" && e.session === session);
  expect(closes.map((e) => e.reason)).toEqual(["dropped-answer"]);
}

async function expectFork(step: number) {
  const launch = await lastLaunch();
  const parent = await parentSession();
  expect(launch.argv).toContain("--fork-session");
  expect(flag(launch, "--resume")).toBe(parent);
  const [kept] = await checkpointOf(step);
  expect(resumedAt(launch)).toBe(kept.uuid);
  const event = (await droppedEvents()).at(-1);
  expect(event).toMatchObject({ outcome: "fork", session: parent, checkpoint: kept.uuid });
  expect(event.bytes).toBe(statSync(transcript(parent)).size);
  await expectRetired(parent);
  return { launch, parent };
}

/** Routing first (a fresh worker sent the whole chat), then the one fallback line. */
async function expectFullReplay(reason: string, result?: Answer, text = "after") {
  if (result) expect(result.text).toBe(text);
  const launch = await lastLaunch();
  expect(launch.argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("u1");
  const dropped = await droppedEvents();
  expect(dropped.map((e) => e.reason ?? e.outcome)).toEqual([reason]);
  const [event] = dropped;
  expect(event.outcome).toBe("fallback");
  const parent = await parentSession();
  expect(event.session).toBe(parent);
  expect(typeof event.bytes).toBe("number");
  if (existsSync(transcript(parent))) expect(event.bytes).toBeGreaterThan(0);
  await expectRetired(parent);
}

const steps3 = (): Step[] => [{ text: "one" }, { text: "two" }, { text: "three (dropped)" }, { text: "after" }];

test("T1: a steer that drops the answer forks at the kept answer's checkpoint", async () => {
  const { send, history } = await chat(steps3());
  const result = await send([...history, user("steer: look again")]);
  expect(result.text).toBe("after");
  const { launch } = await expectFork(1);
  const input = (await read("inputs.jsonl")).at(-1);
  expect(input.session).toBe(launch.session);
  expect(input.line).toContain("u3");
  expect(input.line).toContain("steer: look again");
  expect(input.line).not.toContain("u1");
  // The fork holds the kept answer already: no echo of it, and none of the dropped one.
  expect(input.line).not.toContain("two");
  expect(input.line).not.toContain("three (dropped)");
});

test("T1b: the forked worker continues the chat in place", async () => {
  const { send, history } = await chat([...steps3(), { text: "five" }]);
  const steered = [...history, user("steer")];
  const answer = await send(steered);
  const { launch } = await expectFork(1);
  const launches = (await read("launches.jsonl")).length;
  expect((await send([...steered, ...echo(answer, "u4")])).text).toBe("five");
  expect((await read("launches.jsonl")).length).toBe(launches);
  expect((await read("inputs.jsonl")).at(-1).session).toBe(launch.session);
  expect((await droppedEvents()).length).toBe(1);
});

test("T1c: an ordinary next turn with no steer still reuses its parked worker", async () => {
  const { send, history, dropped } = await chat([...steps3().slice(0, 3), { text: "four" }]);
  expect((await send([...history, ...echo(dropped, "u4")])).text).toBe("four");
  const launches = await read("launches.jsonl");
  expect(launches.length).toBe(1);
  const input = (await read("inputs.jsonl")).at(-1);
  expect(input.session).toBe(launches[0].session);
  expect(input.line).toContain("u4");
  expect(input.line).not.toContain("u3");
  expect(await droppedEvents()).toEqual([]);
  expect((await events()).filter((e) => e.kind === "close")).toEqual([]);
});

test("T1d: a retired park is never handed to a later request, live or stored", async () => {
  const { send, history } = await chat([...steps3(), { text: "late echo" }]);
  await send([...history, user("steer")]);
  const { parent } = await expectFork(1);
  // As if Codex had kept the dropped answer after all: it extends only the retired park.
  expect((await send([...history, assistant("three (dropped)"), user("u4")])).text).toBe("late echo");
  const launch = await lastLaunch();
  expect(launch.argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("u1");
  expect((await read("inputs.jsonl")).filter((i) => i.session === parent).length).toBe(3);
});

test("T1e: with two parks in one chat, only the newest decides; the older one never logs", async () => {
  const key = crypto.randomUUID();
  await script([{ text: "one" }, { text: "two" }, { text: "three (dropped)" }, { text: "after" }]);
  const send = (input: ResponseInputItem[]) =>
    runClaude({ model: "sonnet", input, prompt_cache_key: key, tools } as never) as Promise<Answer>;
  const opus = (input: ResponseInputItem[]) =>
    runClaude({ model: "opus", input, prompt_cache_key: key, tools } as never) as Promise<Answer>;
  const history: ResponseInputItem[] = [user("u1")];
  history.push(...echo(await send(history), "u2")); // the sonnet park stays idle
  history.push(...echo(await opus(history), "u3")); // a new opus worker, full replay
  await opus(history); // "three (dropped)"
  expect(await droppedEvents()).toEqual([]);
  await opus([...history, user("steer")]);
  const launches = await read("launches.jsonl");
  expect(launches.length).toBe(3);
  const launch = launches.at(-1);
  expect(flag(launch, "--resume")).toBe(launches[1].session);
  expect(resumedAt(launch)).toBe((await checkpointOf(1))[0].uuid);
  expect((await droppedEvents()).map((e) => [e.outcome, e.session])).toEqual([["fork", launches[1].session]]);
});

test("T2: a steer during a tool-call answer forks at the kept answer", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two" }, { text: "calling", tool_calls: valid }, { text: "after" }]);
  await send([...history, user("steer")]);
  await expectFork(1);
});

test("T2b: a tool output for a dropped call id does not match; full replay", async () => {
  const { send, history, dropped } = await chat([{ text: "one" }, { text: "two" }, { text: "calling", tool_calls: valid }, { text: "after" }]);
  const result = await send([...history, { type: "function_call_output", call_id: dropped.toolCalls[0].callId, output: "late" } as ResponseInputItem]);
  await expectFullReplay("not-steer-only", result);
});

test("T2c: after a tool-call fork, the exact delta: the kept output once, then the steer; the next turn sends only its own items", async () => {
  const { send, history } = await chat([
    { text: "one" },
    { text: "two", tool_calls: valid },
    { text: "calling", tool_calls: valid },
    { text: "after" },
    { text: "five" },
  ]);
  const steered = [...history, user("steer")];
  const answer = await send(steered);
  const { launch } = await expectFork(1);
  const forkInput = (await read("inputs.jsonl")).at(-1).line as string;
  expect(count(forkInput, "ok u3")).toBe(1);
  expect(forkInput.indexOf("ok u3")).toBeLessThan(forkInput.indexOf("steer"));
  for (const absent of ["u1", "u2", "two", "calling"]) expect(forkInput).not.toContain(absent);
  expect(await send([...steered, ...echo(answer, "u4")])).toMatchObject({ text: "five" });
  const next = (await read("inputs.jsonl")).at(-1);
  expect(next.session).toBe(launch.session);
  expect(next.line).toContain("u4");
  for (const absent of ["ok u3", "steer", "after"]) expect(next.line).not.toContain(absent);
});

test("T2d: after a tool-call fork, an output for a dropped call id never reaches the fork", async () => {
  const { send, history, dropped } = await chat([
    { text: "one" },
    { text: "two", tool_calls: valid },
    { text: "calling", tool_calls: valid },
    { text: "after" },
    { text: "replayed" },
  ]);
  const steered = [...history, user("steer")];
  const answer = await send(steered);
  const { launch } = await expectFork(1);
  const late = { type: "function_call_output", call_id: dropped.toolCalls[0].callId, output: "late" } as ResponseInputItem;
  expect((await send([...steered, ...echo(answer, "u4").slice(0, 1), late, user("u4")])).text).toBe("replayed");
  const next = (await read("inputs.jsonl")).at(-1);
  expect(next.session).not.toBe(launch.session);
  expect((await lastLaunch()).argv).not.toContain("--resume");
  expect(next.line).toContain("u1");
});

test("T3: an edited item between the kept and the dropped answer never forks", async () => {
  const { send, history } = await chat(steps3());
  // u3 sits after the kept answer's park and before the dropped answer's park.
  const edited = history.map((item) => ((item as { content?: unknown }).content === "u3" ? user("u3, edited") : item));
  expect(edited).not.toEqual(history);
  expect((await send([...edited, user("steer")])).text).toBe("after");
  expect((await lastLaunch()).argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("u3, edited");
  expect(await droppedEvents()).toEqual([]);
});

test("T4: a different echo of the dropped answer falls back", async () => {
  const { send, history } = await chat(steps3());
  await expectFullReplay("not-steer-only", await send([...history, assistant("three, but different"), user("steer")]));
});

test("T5: the kept answer's checkpoint with other text falls back", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two", transcriptText: "two, rewritten" }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("checkpoint-text", await send([...history, user("steer")]));
});

test("T6: a steer mid tool loop with empty answers forks at the kept id", async () => {
  const { send, history } = await chat([{ text: "", tool_calls: valid }, { text: "", tool_calls: valid }, { text: "", tool_calls: valid }, { text: "after" }]);
  await send([...history, user("steer")]);
  await expectFork(1);
});

test("T6b: the same text at two earlier answers still forks at the kept id", async () => {
  const { send, history } = await chat([{ text: "same" }, { text: "same" }, { text: "three (dropped)" }, { text: "after" }]);
  await send([...history, user("steer")]);
  await expectFork(1);
});

test("T7: the kept checkpoint is the latest one (the dropped answer wrote none); full replay", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two" }, { text: "three (dropped)", noCheckpoint: true }, { text: "after" }]);
  await expectFullReplay("checkpoint-not-earlier", await send([...history, user("steer")]));
});

test("T8: no checkpoint for the kept id never forks at an older one", async () => {
  const { send, history } = await chat([{ text: "same" }, { text: "same", noCheckpoint: true }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("checkpoint-missing", await send([...history, user("steer")]));
});

test("T9: a worker's first answer dropped: full replay", async () => {
  const { send, history } = await chat([{ text: "one (dropped)" }, { text: "after" }], 1);
  await expectFullReplay("first-turn", await send([...history, user("steer")]));
});

test("T10: a worker launched with --fork-session is unchanged", async () => {
  const key = crypto.randomUUID();
  await script([{ text: "one" }, { text: "two" }, { text: "three (dropped)" }, { text: "after" }]);
  const send = (input: ResponseInputItem[]) => runClaude({ model: "sonnet", input, prompt_cache_key: key, tools } as never) as Promise<Answer>;
  const history = [user("u1")];
  history.push(...echo(await send(history), "u2"));
  // The process goes away; its stored session resumes with --fork-session.
  closeIdleWorkers();
  history.push(...echo(await send(history), "u3"));
  const resumed = await lastLaunch();
  expect(resumed.argv).toContain("--fork-session");
  await send(history);
  expect((await send([...history, user("steer")])).text).toBe("after");
  expect((await lastLaunch()).argv).not.toContain("--resume");
  const dropped = await droppedEvents();
  expect(dropped).toMatchObject([{ outcome: "fallback", reason: "fork-session-worker", session: resumed.session }]);
});

for (const change of ["model", "effort", "account", "instructions", "agent-identity", "tools"] as const) {
  test(`T11: a different ${change} never forks across it`, async () => {
    // An identity line needs a model it can name.
    const base = change === "agent-identity" ? { model: "claude-opus-5-5" } : {};
    const { key, send, history } = await chat(steps3(), 3, user("u1"), base);
    if (change === "account") pinThreadAccount(key, "spare");
    if (change === "agent-identity") setThreadAgentName(key, "Pebble");
    const extra =
      change === "model" ? { model: "opus" }
      : change === "effort" ? { reasoning: { effort: "high" } }
      : change === "instructions" ? { instructions: "different instructions" }
      : change === "tools" ? { tools: [...tools, { type: "function", name: "other", parameters: { type: "object", properties: {} } }] }
      : {};
    await expectFullReplay(change, await send([...history, user("steer")], extra));
    if (change === "account") expect((await lastLaunch()).spare).toBe(true);
  });
}

test("T12: a failover during the fork replays in full on the next account and logs it with bytes", async () => {
  const { send, history } = await chat(steps3().slice(0, 3));
  await script([{ text: "x", expire: true }, { text: "spare answer" }]);
  expect((await send([...history, user("steer")])).text).toBe("spare answer");
  const launches = await read("launches.jsonl");
  expect(launches.at(-2).argv).toContain("--fork-session");
  expect(launches.at(-1).spare).toBe(true);
  expect(launches.at(-1).argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("u1");
  const dropped = await droppedEvents();
  expect(dropped.map((e) => e.reason ?? e.outcome)).toEqual(["fork", "fork-failed-failover"]);
  expect(dropped[1].checkpoint).toBe(dropped[0].checkpoint);
  expect(dropped[1].bytes).toBe(dropped[0].bytes);
});

test("T13: an unreadable transcript falls back", async () => {
  const { send, history } = await chat(steps3());
  await rm(transcript(await parentSession()));
  await expectFullReplay("transcript-unreadable", await send([...history, user("steer")]));
});

test("T14: the same history in another chat is not this worker's dropped answer", async () => {
  const { history } = await chat(steps3());
  await runClaude({ model: "sonnet", input: [...history, user("steer")], prompt_cache_key: crypto.randomUUID(), tools } as never);
  expect((await lastLaunch()).argv).not.toContain("--resume");
  expect(await droppedEvents()).toEqual([]);
});

test("T15: a rejected correction repeating the accepted text, then a late flush: forks at the accepted id", async () => {
  const { send, history } = await chat([
    { text: "one" },
    { text: "two", tool_calls: [{ name: "missing", arguments: "{}" }] }, // the proxy rejects it
    { text: "two", tool_calls: valid, lateCheckpoint: true }, // the accepted answer, flushed late
    { text: "three (dropped)" },
    { text: "after" },
  ]);
  // The accepted answer's checkpoint really is out of order: after the dropped answer's call.
  const lines = (await readFile(transcript(await parentSession()), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const [accepted] = await checkpointOf(2);
  const at = lines.findIndex((l) => l.uuid === accepted.uuid);
  const droppedCall = lines.findIndex((l) => l.type === "assistant" && l.message.content[0].input?.text === "three (dropped)");
  expect(droppedCall).toBeGreaterThan(0);
  expect(at).toBeGreaterThan(droppedCall);
  await send([...history, user("steer")]);
  await expectFork(2);
  const [rejected] = await checkpointOf(1);
  expect(resumedAt(await lastLaunch())).not.toBe(rejected.uuid);
});

test("T16: a StructuredOutput call Claude Code rejected never becomes the anchor", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two", cliRetry: true }, { text: "three (dropped)" }, { text: "after" }]);
  await send([...history, user("steer")]);
  await expectFork(1);
});

test("T16b: a run whose only streamed StructuredOutput result was an error has no anchor", async () => {
  // The accepted call reaches the transcript but not the stream; the errored one is streamed.
  const { send, history } = await chat([{ text: "one" }, { text: "two", cliRetry: true, noStreamId: true }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("no-answer-id", await send([...history, user("steer")]));
});

test("T16c: a rejected call streamed after the accepted one never becomes the anchor", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two", rejectAfter: true }, { text: "three (dropped)" }, { text: "after" }]);
  await send([...history, user("steer")]);
  await expectFork(1);
});

test("T17: the kept id at two checkpoints falls back", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two", dupCheckpoint: true }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("checkpoint-duplicate", await send([...history, user("steer")]));
});

test("T18: no accepted id in the stream falls back", async () => {
  const { send, history } = await chat([{ text: "one" }, { text: "two", noStreamId: true }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("no-answer-id", await send([...history, user("steer")]));
});

test("T18b: no accepted id this run never reuses an older run's id, even with the same text", async () => {
  const { send, history } = await chat([{ text: "same" }, { text: "same", noStreamId: true }, { text: "three (dropped)" }, { text: "after" }]);
  await expectFullReplay("no-answer-id", await send([...history, user("steer")]));
});

test("T19: a kept park from another chat (a cross-chat live claim) never forks", async () => {
  await script([{ text: "one" }, { text: "two (dropped)" }, { text: "after" }]);
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const send = (key: string, input: ResponseInputItem[]) =>
    runClaude({ model: "sonnet", input, prompt_cache_key: key, tools } as never) as Promise<Answer>;
  const history: ResponseInputItem[] = [user("u1")];
  history.push(...echo(await send(a, history), "u2"));
  // Chat B carries the same history: it claims A's parked worker, whose kept answer is A's.
  await send(b, history);
  expect((await read("launches.jsonl")).length).toBe(1);
  await expectFullReplay("thread", await send(b, [...history, user("steer")]));
});

test("T19b: a kept park with no chat never forks", async () => {
  await script([{ text: "one" }, { text: "two (dropped)" }, { text: "after" }]);
  const b = crypto.randomUUID();
  const send = (key: string | undefined, input: ResponseInputItem[]) =>
    runClaude({ model: "sonnet", input, prompt_cache_key: key, tools } as never) as Promise<Answer>;
  const history: ResponseInputItem[] = [user("u1")];
  history.push(...echo(await send(undefined, history), "u2"));
  await send(b, history);
  expect((await read("launches.jsonl")).length).toBe(1);
  await expectFullReplay("thread", await send(b, [...history, user("steer")]));
});

test("T20: two simultaneous steers never fork the same park: one forks, the other replays in full", async () => {
  const { send, history } = await chat([...steps3().slice(0, 3), { text: "after" }, { text: "after" }]);
  const answers = await Promise.all([send([...history, user("steer A")]), send([...history, user("steer B")])]);
  expect(answers.map((a) => a.text)).toEqual(["after", "after"]);
  const parent = await parentSession();
  const launches = (await read("launches.jsonl")).slice(1);
  expect(launches.length).toBe(2);
  expect(launches.filter((l) => l.argv.includes("--resume")).map((l) => flag(l, "--resume"))).toEqual([parent]);
  expect((await droppedEvents()).map((e) => e.outcome)).toEqual(["fork"]);
  await expectRetired(parent);
});

for (const fail of ["error", "invalid"] as const) {
  test(`T21 (${fail}): a fork whose run fails on a healthy account replays in full once, never a 502`, async () => {
    const { send, history } = await chat([...steps3().slice(0, 3), { text: "x", fail }, { text: "replayed" }]);
    expect((await send([...history, user("steer")])).text).toBe("replayed");
    const launches = await read("launches.jsonl");
    expect(launches.length).toBe(3);
    expect(launches[1].argv).toContain("--fork-session");
    expect(launches[2].argv).not.toContain("--resume");
    expect(launches.every((l) => !l.spare)).toBe(true);
    expect((await read("inputs.jsonl")).at(-1).line).toContain("u1");
    const dropped = await droppedEvents();
    expect(dropped.map((e) => e.reason ?? e.outcome)).toEqual(["fork", "fork-failed-error"]);
    expect(dropped[1].bytes).toBe(dropped[0].bytes);
  });
}

test("T21c: when the one full replay also fails, its error is returned: no second replay", async () => {
  const { send, history } = await chat([...steps3().slice(0, 3), { text: "x", fail: "error" }, { text: "y", fail: "error" }, { text: "never" }]);
  await expect(send([...history, user("steer")])).rejects.toThrow();
  expect((await read("launches.jsonl")).length).toBe(3);
  expect((await droppedEvents()).map((e) => e.reason ?? e.outcome)).toEqual(["fork", "fork-failed-error"]);
});

test("T22: a fork whose prompt is too long replays in full and logs it with bytes", async () => {
  const { send, history } = await chat([...steps3().slice(0, 3), { text: "x", fail: "too-long" }, { text: "replayed" }]);
  expect((await send([...history, user("steer")])).text).toBe("replayed");
  expect((await lastLaunch()).argv).not.toContain("--resume");
  const dropped = await droppedEvents();
  expect(dropped.map((e) => e.reason ?? e.outcome)).toEqual(["fork", "fork-failed-too-long"]);
  expect(dropped[1].bytes).toBe(dropped[0].bytes);
});

test("T23: a fork that fails in its correction is logged once, and the account retry replays in full", async () => {
  const { send, history } = await chat([
    ...steps3().slice(0, 3),
    { text: "bad", tool_calls: [{ name: "missing", arguments: "{}" }] },
    { text: "x", expire: true },
    { text: "spare answer" },
  ]);
  expect((await send([...history, user("steer")])).text).toBe("spare answer");
  const launches = await read("launches.jsonl");
  expect(launches.at(-1).spare).toBe(true);
  expect(launches.at(-1).argv).not.toContain("--resume");
  const dropped = await droppedEvents();
  expect(dropped.map((e) => e.reason ?? e.outcome)).toEqual(["fork", "fork-failed-late"]);
  expect(new Set(dropped.map((e) => e.request)).size).toBe(1);
  expect(dropped[1].bytes).toBe(dropped[0].bytes);
});

/** Damage the parked session's transcript after its last park, then steer. */
async function damaged(edit: (lines: string[], path: string) => Promise<void> | void, steps = steps3()) {
  const { send, history } = await chat(steps);
  const path = transcript(await parentSession());
  const lines = (await readFile(path, "utf8")).split("\n").slice(0, -1);
  await edit(lines, path);
  return send([...history, user("steer")]);
}

test("T24a: a malformed transcript line falls back", async () => {
  const result = await damaged((lines, path) => writeFile(path, [lines[0], "{not json", ...lines.slice(1)].join("\n") + "\n"));
  await expectFullReplay("transcript-malformed", result);
});

test("T24b: an unterminated last line falls back, even one that parses", async () => {
  // The dropped answer's checkpoint, still being written: without it the kept one is the latest.
  const steps: Step[] = [{ text: "one" }, { text: "two" }, { text: "three (dropped)", noCheckpoint: true }, { text: "after" }];
  const result = await damaged(async (lines, path) => {
    const call = lines.map((l) => JSON.parse(l)).filter((l) => l.type === "assistant").at(-1);
    const id = call.message.content[0].id;
    const checkpoint = { type: "user", uuid: crypto.randomUUID(), parentUuid: call.uuid, message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } };
    await appendFile(path, JSON.stringify(checkpoint));
  }, steps);
  await expectFullReplay("transcript-partial", result);
});

test("T24c: a StructuredOutput call without input.text never matches an empty answer", async () => {
  const steps: Step[] = [{ text: "", tool_calls: valid }, { text: "", tool_calls: valid }, { text: "", tool_calls: valid }, { text: "after" }];
  const result = await damaged(async (lines, path) => {
    const [cp] = await checkpointOf(1);
    const edited = lines.map((l) => {
      const entry = JSON.parse(l);
      const block = entry.message?.content?.[0];
      if (entry.type === "assistant" && block?.id === cp.id) delete block.input.text;
      return JSON.stringify(entry);
    });
    await writeFile(path, edited.join("\n") + "\n");
  }, steps);
  await expectFullReplay("transcript-malformed", result);
});

test("T24f: a repeated entry uuid falls back", async () => {
  const result = await damaged((lines, path) => writeFile(path, [lines[0], lines[0], ...lines.slice(1)].join("\n") + "\n"));
  await expectFullReplay("transcript-malformed", result);
});

test("T24d: a kept checkpoint whose ancestry is broken falls back", async () => {
  // The chat's first message is gone: the kept checkpoint's chain no longer reaches its root.
  const result = await damaged((lines, path) => writeFile(path, lines.slice(1).join("\n") + "\n"));
  await expectFullReplay("checkpoint-ancestry", result);
});

test("T24e: a transcript over the byte cap falls back without reading it", async () => {
  process.env.PROXY_DROPPED_ANSWER_MAX_BYTES = "200";
  await expectFullReplay("transcript-too-large", await damaged(() => {}));
  expect((await droppedEvents())[0].bytes).toBe(statSync(transcript(await parentSession())).size);
});

test("T25a: the source closed while its transcript was read: full replay", async () => {
  droppedAnswerTestHooks.afterRead = (worker) => worker.close("shutdown");
  const { send, history } = await chat(steps3());
  const result = await send([...history, user("steer")]);
  expect(result.text).toBe("after");
  expect((await lastLaunch()).argv).not.toContain("--resume");
  expect((await droppedEvents()).map((e) => e.reason)).toEqual(["source-closed"]);
});

test("T25b: the chat moved to another account while the transcript was read: full replay", async () => {
  let key = "";
  droppedAnswerTestHooks.afterRead = () => void pinThreadAccount(key, "spare");
  const { send, history, key: chatKey } = await chat(steps3());
  key = chatKey;
  await expectFullReplay("account", await send([...history, user("steer")]));
});

test("T26: the fork launches with the source's own system prompt (an environment_context-only first input)", async () => {
  const context = user("<environment_context>\n  <cwd>/work</cwd>\n</environment_context>");
  const { send, history } = await chat(steps3(), 3, context);
  await send([...history, user("steer")]);
  const { launch } = await expectFork(1);
  const source = (await read("launches.jsonl"))[0];
  expect(flag(launch, "--system-prompt-file")).toBe(flag(source, "--system-prompt-file"));
  // The source's prompt has no context item: its first message carried it.
  expect(await readFile(flag(source, "--system-prompt-file"), "utf8")).not.toContain("<cwd>/work</cwd>");
});
