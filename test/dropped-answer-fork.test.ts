// q proxy-steer-fork-resume. A Codex steer that lands while a request runs makes
// Codex drop the answer the proxy returned and ask again with the steer appended.
// The worker already parked that answer, so before this change nothing matched and
// the proxy replayed the whole chat into a fresh worker (a full cache rewrite).
// Now it forks the worker's session at the checkpoint of the answer before the
// dropped one and sends only the new items; any doubt still falls back to a replay.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIdleWorkers, runClaude } from "../src/claude";
import { resetAccountState } from "../src/accounts";
import { pinThreadAccount } from "../src/sessions";
import { forkPoint } from "../src/dropped-answer";
import { flushWorkerEvents } from "../src/worker-events";
import type { ResponseInputItem } from "../src/types";

import { afterEach, beforeEach, expect, test } from "bun:test";

/** What the fake CLI answers next: one entry per answer, in order. */
type Step = {
  text: string;
  tool_calls?: Array<{ name: string; arguments: string }>;
  /** Write no checkpoint for this answer (a transcript that missed it). */
  noCheckpoint?: boolean;
  /** The text the transcript records, when it differs from the answer. */
  transcriptText?: string;
  /** Fail this answer with an expired token (forces an account failover). */
  expire?: boolean;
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
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const root = ${JSON.stringify(root)};
const argv = process.argv.slice(2);
const id = argv[argv.indexOf("--session-id") + 1];
const spare = (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith("/spare");
// Transcripts live in the base dir, as the shared projects link makes them in production.
const file = join(root, "base", "projects", "probe", id + ".jsonl");
appendFileSync(join(root, "launches.jsonl"), JSON.stringify({ spare, session: id, argv }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const steps = JSON.parse(readFileSync(join(root, "script.json"), "utf8"));
  const cursor = Number(readFileSync(join(root, "cursor"), "utf8"));
  writeFileSync(join(root, "cursor"), String(cursor + 1));
  const step = steps[cursor] ?? { text: "extra" };
  appendFileSync(join(root, "inputs.jsonl"), JSON.stringify({ spare, session: id, line }) + "\\n");
  if (step.expire && !spare) {
    console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 401, result: "OAuth access token has expired" }));
    continue;
  }
  const output = { text: step.text, tool_calls: step.tool_calls ?? [] };
  const use = "use" + crypto.randomUUID();
  appendFileSync(file, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), message: { content: [{ type: "text", text: line }] } }) + "\\n");
  appendFileSync(file, JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_use", name: "StructuredOutput", id: use, input: { ...output, text: step.transcriptText ?? step.text } }] } }) + "\\n");
  if (!step.noCheckpoint) {
    const uuid = crypto.randomUUID();
    appendFileSync(file, JSON.stringify({ type: "user", uuid, message: { content: [{ type: "tool_result", tool_use_id: use }] } }) + "\\n");
    appendFileSync(join(root, "checkpoints.jsonl"), JSON.stringify({ session: id, uuid, text: step.text }) + "\\n");
  }
  console.log(JSON.stringify({ type: "result", is_error: false, structured_output: output }));
}
`);
  await chmod(fake, 0o755);
  saved = Object.fromEntries(["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR"].map((k) => [k, process.env[k]]));
  process.env.CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.PROXY_STATE_DIR = state;
});

afterEach(async () => {
  closeIdleWorkers();
  resetAccountState();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(root, { recursive: true, force: true });
});

const tools = [{ type: "function", name: "valid", parameters: { type: "object", properties: {} } }];
const user = (content: string): ResponseInputItem => ({ role: "user", content }) as ResponseInputItem;
const assistant = (content: string): ResponseInputItem => ({ role: "assistant", content }) as ResponseInputItem;

/** Two answered turns on one worker; the third answer is the one Codex drops. */
async function twoTurnsThenDropped(dropped: Step, opts: { first?: Step; second?: Step } = {}) {
  const key = crypto.randomUUID();
  const first = opts.first ?? { text: "one" };
  const second = opts.second ?? { text: "two" };
  await script([first, second, dropped, { text: "after steer" }]);
  const send = (input: ResponseInputItem[], extra: Record<string, unknown> = {}) =>
    runClaude({ model: "sonnet", input, prompt_cache_key: key, tools, ...extra } as never);
  const history = [user("first")];
  const a1 = await send(history);
  history.push(assistant(a1.text), user("second"));
  const a2 = await send(history);
  history.push(assistant(a2.text), user("third"));
  const a3 = await send(history);
  return { key, send, history, a3 };
}

const lastLaunch = async () => (await read("launches.jsonl")).at(-1);
const checkpointOf = async (text: string) => (await read("checkpoints.jsonl")).filter((c) => c.text === text);
const resumedAt = (launch: { argv: string[] }) =>
  launch.argv.includes("--resume-session-at") ? launch.argv[launch.argv.indexOf("--resume-session-at") + 1] : undefined;
const droppedEvents = async () => {
  await flushWorkerEvents();
  const path = join(root, "state", "worker-events.jsonl");
  if (!existsSync(path)) return [];
  return (await readFile(path, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.kind === "dropped-answer");
};

async function expectFullReplay(reason: string) {
  const launch = await lastLaunch();
  expect(launch.argv).not.toContain("--resume");
  const input = (await read("inputs.jsonl")).at(-1);
  expect(input.line).toContain("first");
  const events = await droppedEvents();
  expect(events.at(-1)).toMatchObject({ outcome: "fallback", reason });
}

test("T1: a steer that drops the answer forks at the previous answer's checkpoint", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  const launchesBefore = (await read("launches.jsonl")).length;
  // Codex dropped "three (dropped)" and appended the steer.
  const result = await send([...history, user("steer: look again")]);
  expect(result.text).toBe("after steer");
  const launches = await read("launches.jsonl");
  expect(launches.length).toBe(launchesBefore + 1);
  const fork = launches.at(-1);
  const parent = launches[0].session;
  expect(fork.argv).toContain("--fork-session");
  expect(fork.argv[fork.argv.indexOf("--resume") + 1]).toBe(parent);
  // The checkpoint of "two" (the last answer Codex kept), never the dropped one's.
  const [two] = await checkpointOf("two");
  expect(resumedAt(fork)).toBe(two.uuid);
  const input = (await read("inputs.jsonl")).at(-1);
  expect(input.session).toBe(fork.session);
  expect(input.line).toContain("third");
  expect(input.line).toContain("steer: look again");
  expect(input.line).not.toContain("first");
  expect(input.line).not.toContain("three (dropped)");
  const events = await droppedEvents();
  expect(events.at(-1)).toMatchObject({ outcome: "fork", session: parent, checkpoint: two.uuid });
  expect(typeof events.at(-1).bytes).toBe("number");
});

test("T1b: the forked worker continues the chat in place", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  const steered = [...history, user("steer")];
  const answer = await send(steered);
  const launches = (await read("launches.jsonl")).length;
  await script([{ text: "five" }]);
  const next = await send([...steered, assistant(answer.text), user("fourth")]);
  expect(next.text).toBe("five");
  expect((await read("launches.jsonl")).length).toBe(launches);
});

test("T2: a steer during a tool-call answer forks without the dropped calls", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "calling", tool_calls: [{ name: "valid", arguments: "{}" }] });
  await send([...history, user("steer")]);
  const fork = await lastLaunch();
  const [two] = await checkpointOf("two");
  expect(resumedAt(fork)).toBe(two.uuid);
  const input = (await read("inputs.jsonl")).at(-1);
  expect(input.line).not.toContain("calling");
  expect(input.line).not.toMatch(/call_[0-9a-f]{32}/);
});

test("T2b: a tool output for a dropped call id does not match; full replay", async () => {
  const { send, history, a3 } = await twoTurnsThenDropped({ text: "calling", tool_calls: [{ name: "valid", arguments: "{}" }] });
  const dropped = a3.toolCalls[0].callId;
  await send([...history, { type: "function_call_output", call_id: dropped, output: "late" } as ResponseInputItem]);
  await expectFullReplay("not-steer-only");
});

test("T3: an edited earlier item never forks", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  const edited = [user("first, edited"), ...history.slice(1)];
  await send([...edited, user("steer")]);
  const launch = await lastLaunch();
  expect(launch.argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("first, edited");
});

test("T4: a partial or different echo of the dropped answer falls back", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  await send([...history, assistant("three, but different"), user("steer")]);
  await expectFullReplay("not-steer-only");
});

test("T5: a checkpoint whose answer text differs from the kept answer falls back", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" }, { second: { text: "two", transcriptText: "two, rewritten" } });
  await send([...history, user("steer")]);
  await expectFullReplay("checkpoint-text");
});

test("T6: the same answer text at two earlier checkpoints is ambiguous; full replay", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" }, { first: { text: "same" }, second: { text: "same" } });
  await send([...history, user("steer")]);
  await expectFullReplay("checkpoint-ambiguous");
});

test("T7: no checkpoint for the dropped answer means none is strictly earlier; full replay", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)", noCheckpoint: true });
  await send([...history, user("steer")]);
  await expectFullReplay("checkpoint-not-earlier");
});

test("T8: a kept answer whose checkpoint is missing never forks at an older one", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" }, { first: { text: "same" }, second: { text: "same", noCheckpoint: true } });
  await send([...history, user("steer")]);
  await expectFullReplay("checkpoint-not-in-turn");
});

test("T9: a worker's first answer dropped: full replay (no change for first turns)", async () => {
  const key = crypto.randomUUID();
  await script([{ text: "one (dropped)" }, { text: "after steer" }]);
  await runClaude({ model: "sonnet", input: [user("first")], prompt_cache_key: key, tools } as never);
  await runClaude({ model: "sonnet", input: [user("first"), user("steer")], prompt_cache_key: key, tools } as never);
  await expectFullReplay("first-turn");
});

test("T10: a worker launched with --fork-session is unchanged", async () => {
  const key = crypto.randomUUID();
  await script([{ text: "one" }, { text: "two" }, { text: "three (dropped)" }, { text: "after steer" }]);
  const send = (input: ResponseInputItem[]) => runClaude({ model: "sonnet", input, prompt_cache_key: key, tools } as never);
  const history = [user("first")];
  history.push(assistant((await send(history)).text), user("second"));
  // The process goes away; its stored session resumes with --fork-session.
  closeIdleWorkers();
  history.push(assistant((await send(history)).text), user("third"));
  expect((await lastLaunch()).argv).toContain("--fork-session");
  await send(history);
  await send([...history, user("steer")]);
  await expectFullReplay("fork-session-worker");
});

for (const change of ["model", "effort", "account", "key"] as const) {
  test(`T11: a different ${change} never forks across it`, async () => {
    const { key, send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
    if (change === "account") pinThreadAccount(key, "spare");
    const extra =
      change === "model" ? { model: "opus" }
      : change === "effort" ? { reasoning: { effort: "high" } }
      : change === "key" ? { instructions: "different instructions" }
      : {};
    await send([...history, user("steer")], extra);
    await expectFullReplay(change);
    if (change === "account") expect((await lastLaunch()).spare).toBe(true);
  });
}

test("T13: an unreadable transcript falls back", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  const parent = (await read("launches.jsonl"))[0].session;
  await rm(join(root, "base", "projects", "probe", `${parent}.jsonl`));
  await send([...history, user("steer")]);
  await expectFullReplay("transcript-unreadable");
});

test("T14: the same history in another chat is not this worker's dropped answer", async () => {
  const { history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  await runClaude({ model: "sonnet", input: [...history, user("steer")], prompt_cache_key: crypto.randomUUID(), tools } as never);
  expect((await lastLaunch()).argv).not.toContain("--resume");
  expect(await droppedEvents()).toEqual([]);
});

test("forkPoint: each check on its own", () => {
  const cp = (uuid: string, text: string, end: number) => ({ uuid, text, end });
  const one = cp("a", "one", 10), two = cp("b", "two", 20), dropped = cp("c", "three", 30);
  expect(forkPoint([one, two, dropped], "two", 10, 20)).toEqual({ checkpoint: "b" });
  expect(forkPoint([one, two, dropped], undefined, 10, 20)).toEqual({ reason: "no-raw-answer" });
  expect(forkPoint([], "two", 10, 20)).toEqual({ reason: "checkpoint-none" });
  expect(forkPoint([one, two, dropped], "two", 20, 30)).toMatchObject({ reason: "checkpoint-not-earlier" });
  expect(forkPoint([one, dropped], "two", 10, 20)).toEqual({ reason: "checkpoint-not-in-turn" });
  expect(forkPoint([one, two, dropped], "other", 10, 20)).toMatchObject({ reason: "checkpoint-text" });
  expect(forkPoint([cp("a", "two", 10), two, dropped], "two", 10, 20)).toMatchObject({ reason: "checkpoint-ambiguous" });
  // The text matches an older checkpoint only: never fork there instead of this turn's.
  expect(forkPoint([cp("a", "two", 10), cp("b", "two, edited", 20), dropped], "two", 10, 20)).toMatchObject({ reason: "checkpoint-not-in-turn" });
  // A correction's rejected answer earlier in the same request: the last one is the answer.
  expect(forkPoint([one, cp("r", "rejected", 15), two, dropped], "two", 10, 20)).toEqual({ checkpoint: "b" });
});

test("T12: a failover during the forked turn replays in full on the next account", async () => {
  const { send, history } = await twoTurnsThenDropped({ text: "three (dropped)" });
  await script([{ text: "x", expire: true }, { text: "spare answer" }]);
  const result = await send([...history, user("steer")]);
  expect(result.text).toBe("spare answer");
  const launches = await read("launches.jsonl");
  expect(launches.at(-2).argv).toContain("--fork-session");
  const last = launches.at(-1);
  expect(last.spare).toBe(true);
  expect(last.argv).not.toContain("--resume");
  expect((await read("inputs.jsonl")).at(-1).line).toContain("first");
});
