import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { flushUsage } from "../src/usage";
import { BUBBLE } from "../src/hygiene-bubble";

const MIN = 60_000;

/**
 * A fake Claude CLI. Records argv and the env keepwarm sets, keeps a transcript for
 * workers, and answers a fork with the usage in fork-usage.json (default: a cache hit).
 * A `hang` file makes a fork hang so shutdown can be tested.
 */
async function fakeCli(root: string) {
  const fake = join(root, "fake.mjs");
  await writeFile(fake, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
const fork = argv.includes("--no-session-persistence");
const env = { maxOutput: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null, disableThinking: process.env.CLAUDE_CODE_DISABLE_THINKING ?? null, maxThinking: process.env.MAX_THINKING_TOKENS ?? null };
appendFileSync(${JSON.stringify(join(root, "launches.jsonl"))}, JSON.stringify({ argv, fork, env, pid: process.pid }) + "\\n");
if (fork && existsSync(${JSON.stringify(join(root, "hang"))})) {
  appendFileSync(${JSON.stringify(join(root, "hang.pid"))}, String(process.pid));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
const id = argv[argv.indexOf("--session-id") + 1];
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  count++;
  appendFileSync(${JSON.stringify(join(root, "inputs.jsonl"))}, JSON.stringify({ fork, line }) + "\\n");
  if (fork) {
    const usagePath = ${JSON.stringify(join(root, "fork-usage.json"))};
    const usage = existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, "utf8"))
      : { input_tokens: 3, cache_read_input_tokens: 5000, cache_creation_input_tokens: 10, output_tokens: 1 };
    console.log(JSON.stringify({ type: "result", subtype: "error_max_tokens", is_error: true, usage, total_cost_usd: 0.01 }));
    continue;
  }
  const file = join(process.env.CLAUDE_CONFIG_DIR, "projects", "probe", id + ".jsonl");
  const output = { text: "done for now", tool_calls: [] };
  appendFileSync(file, JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_use", name: "StructuredOutput", id: "answer" + count, input: output }] } }) + "\\n");
  appendFileSync(file, JSON.stringify({ type: "user", uuid: "00000000-0000-4000-8000-00000000000" + count, message: { content: [{ type: "tool_result", tool_use_id: "answer" + count }] } }) + "\\n");
  console.log(JSON.stringify({ type: "result", is_error: false, structured_output: output,
    usage: { input_tokens: 15, cache_read_input_tokens: 5000, cache_creation_input_tokens: 1000, output_tokens: 40 } }));
}
`);
  await chmod(fake, 0o755);
  return fake;
}

const ENV_KEYS = [
  "CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "TODAY_DB_PATH", "KEEPWARM_IDLE_MS", "KEEPWARM_DAILY_USD",
  "CLAUDE_SESSION_IDLE_MS", "CLAUDE_MAX_IDLE_WORKERS", "KEEPWARM",
];

type Env = { root: string; state: string; engine: string; setEngine(engine: string | null): void };

async function withKeepwarm<T>(body: (env: Env) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "keepwarm-"));
  const base = join(root, "base");
  const state = join(root, "state");
  await mkdir(join(base, "projects", "probe"), { recursive: true });
  await mkdir(state, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.CLAUDE_BIN = await fakeCli(root);
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.PROXY_STATE_DIR = state;
  process.env.TODAY_DB_PATH = join(root, "today.sqlite");
  delete process.env.KEEPWARM;
  const engine = crypto.randomUUID();
  const today = new Database(process.env.TODAY_DB_PATH);
  today.exec("CREATE TABLE threads (thread_id TEXT PRIMARY KEY, engine_thread_id TEXT, title TEXT, archived INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER)");
  today.exec("CREATE TABLE engine_bindings (engine_thread_id TEXT, thread_id TEXT, bound_at_ms INTEGER)");
  today.query("INSERT INTO threads (thread_id, engine_thread_id, title) VALUES (?, ?, 'Bubble')").run(BUBBLE, engine);
  today.close();
  const setEngine = (next: string | null) => {
    const db = new Database(process.env.TODAY_DB_PATH!);
    db.query("UPDATE threads SET engine_thread_id = ? WHERE thread_id = ?").run(next, BUBBLE);
    db.close();
  };
  const { closeIdleWorkers } = await import("../src/claude");
  const { resetAccountState } = await import("../src/accounts");
  const { resetKeepwarm } = await import("../src/keepwarm");
  resetKeepwarm();
  try {
    return await body({ root, state, engine, setEngine });
  } finally {
    resetKeepwarm();
    closeIdleWorkers();
    resetAccountState();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

const lines = async (path: string) =>
  existsSync(path) ? (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const launches = (root: string) => lines(join(root, "launches.jsonl"));
const forks = async (root: string) => (await launches(root)).filter((launch) => launch.fork);
const workers = async (root: string) => (await launches(root)).filter((launch) => !launch.fork);
const log = (state: string) => lines(join(state, "keepwarm.jsonl"));

const tools = [{ type: "function", name: "valid", parameters: { type: "object", properties: {} } }];
async function firstTurn(thread: string) {
  const { runClaude } = await import("../src/claude");
  return runClaude({ model: "sonnet", input: "do the thing", prompt_cache_key: thread, tools, reasoning: { effort: "high" } });
}
async function nextTurn(thread: string) {
  const { runClaude } = await import("../src/claude");
  return runClaude({
    model: "sonnet",
    input: [{ role: "user", content: "do the thing" }, { role: "assistant", content: "done for now" }, { role: "user", content: "next" }],
    prompt_cache_key: thread,
    tools,
    reasoning: { effort: "high" },
  });
}
const tick = async (at: number) => (await import("../src/keepwarm")).tickKeepwarm(at);

afterEach(async () => {
  (await import("../src/keepwarm")).resetKeepwarm();
});

test("keepwarm pings Bubble's engine at 50 min idle with the worker's own prefix and output capped at 1", async () => {
  await withKeepwarm(async ({ root, engine }) => {
    const parked = Date.now();
    await firstTurn(engine);
    expect(await tick(parked + 49 * MIN)).toBe("none");
    expect(await forks(root)).toHaveLength(0);
    expect(await tick(parked + 51 * MIN)).toBe("pinged");

    const [worker] = await workers(root);
    const [fork] = await forks(root);
    const session = worker.argv[worker.argv.indexOf("--session-id") + 1];
    expect(fork.argv[fork.argv.indexOf("--resume") + 1]).toBe(session);
    expect(fork.argv[fork.argv.indexOf("--resume-session-at") + 1]).toBe("00000000-0000-4000-8000-000000000001");
    expect(fork.argv).toContain("--fork-session");
    expect(fork.argv).toContain("--no-session-persistence");
    expect(fork.argv).not.toContain("--session-id");
    // Everything that shapes the prefix is the worker's own, effort included.
    for (const flag of ["--system-prompt-file", "--json-schema", "--model", "--effort"])
      expect(fork.argv[fork.argv.indexOf(flag) + 1]).toBe(worker.argv[worker.argv.indexOf(flag) + 1]);
    expect(fork.env.maxOutput).toBe("1");
    expect(fork.env.disableThinking).toBe(worker.env.disableThinking);
    expect(fork.env.maxThinking).toBe(worker.env.maxThinking);
    const inputs = await lines(join(root, "inputs.jsonl"));
    expect(inputs.filter((input) => input.fork).map((input) => input.line).join()).toContain("<keepwarm/>");

    // The next ping is 50 min after this one, not after the park.
    expect(await tick(parked + 60 * MIN)).toBe("none");
    expect(await tick(parked + 102 * MIN)).toBe("pinged");
    expect(await forks(root)).toHaveLength(2);
  });
});

test("a ping leaves no trace: no usage row, no stored session, no transcript change", async () => {
  await withKeepwarm(async ({ root, state, engine }) => {
    const parked = Date.now();
    await firstTurn(engine);
    expect(await flushUsage(10_000)).toBe(true);
    const usageBefore = await lines(join(state, "usage.jsonl"));
    const sessions = () => {
      const db = new Database(join(state, "sessions.sqlite"), { readonly: true });
      try {
        return (db.query("SELECT session_id FROM sessions").all() as unknown[]).length;
      } finally {
        db.close();
      }
    };
    const sessionsBefore = sessions();
    const probe = join(process.env.CLAUDE_CONFIG_DIR!, "projects", "probe");
    const [transcript] = await readdir(probe);
    const sizeBefore = (await stat(join(probe, transcript!))).size;

    expect(await tick(parked + 51 * MIN)).toBe("pinged");
    expect(await flushUsage(10_000)).toBe(true);
    expect(await lines(join(state, "usage.jsonl"))).toEqual(usageBefore);
    expect(sessions()).toBe(sessionsBefore);
    expect(await readdir(probe)).toEqual([transcript!]);
    expect((await stat(join(probe, transcript!))).size).toBe(sizeBefore);
    const [ping] = (await log(state)).filter((entry) => entry.kind === "ping");
    expect(ping).toMatchObject({ engine, outcome: "ok", cache_read: 5000, cache_write: 10, output: 1, cost_usd: 0.01 });
  });
});

test("Bubble's parked worker outlives idle expiry and eviction, and the next turn reuses it", async () => {
  await withKeepwarm(async ({ root, state, engine }) => {
    process.env.CLAUDE_SESSION_IDLE_MS = "50";
    process.env.CLAUDE_MAX_IDLE_WORKERS = "0";
    process.env.KEEPWARM_IDLE_MS = "100";
    await firstTurn(engine);
    await Bun.sleep(150);
    expect(await tick(Date.now())).toBe("pinged");
    expect((await nextTurn(engine)).text).toBe("done for now");
    expect(await workers(root)).toHaveLength(1);
    const turn = (await log(state)).find((entry) => entry.kind === "turn");
    expect(turn).toMatchObject({ engine, pings: 1, worker_reused: true, would_have_been_cold: false });

    // Any other chat's worker still closes as before.
    const other = crypto.randomUUID();
    await firstTurn(other);
    await Bun.sleep(150);
    await nextTurn(other);
    expect(await workers(root)).toHaveLength(3);
  });
});

test("no ping when Bubble's engine changed since the last real turn", async () => {
  await withKeepwarm(async ({ root, engine, setEngine }) => {
    const parked = Date.now();
    await firstTurn(engine);
    setEngine(crypto.randomUUID());
    expect(await tick(parked + 51 * MIN)).toBe("stopped:engine-changed");
    expect(await tick(parked + 102 * MIN)).toBe("none");
    expect(await forks(root)).toHaveLength(0);
  });
});

test("no ping 12 h after the last real turn", async () => {
  await withKeepwarm(async ({ root, engine }) => {
    const parked = Date.now();
    await firstTurn(engine);
    expect(await tick(parked + 12 * 60 * MIN + MIN)).toBe("stopped:12h");
    expect(await forks(root)).toHaveLength(0);
  });
});

test("no ping for any other chat", async () => {
  await withKeepwarm(async ({ root }) => {
    const parked = Date.now();
    await firstTurn(crypto.randomUUID());
    expect(await tick(parked + 51 * MIN)).toBe("none");
    expect(await forks(root)).toHaveLength(0);
  });
});

test("no ping when Today's database can't be read; it retries on the next check", async () => {
  await withKeepwarm(async ({ root, engine }) => {
    const parked = Date.now();
    await firstTurn(engine);
    const path = process.env.TODAY_DB_PATH!;
    await rename(path, `${path}.away`);
    expect(await tick(parked + 51 * MIN)).toBe("skipped:today-unreadable");
    expect(await forks(root)).toHaveLength(0);
    await rename(`${path}.away`, path);
    expect(await tick(parked + 52 * MIN)).toBe("pinged");
  });
});

test("a limited account ends the streak and closes the held worker, as claimWorker would", async () => {
  await withKeepwarm(async ({ root, engine }) => {
    const { listAccounts, markLimited } = await import("../src/accounts");
    const parked = Date.now();
    await firstTurn(engine);
    for (const account of listAccounts()) markLimited(account, Date.now() + 120 * MIN);
    expect(await tick(parked + 51 * MIN)).toBe("stopped:account-unavailable");
    expect(await forks(root)).toHaveLength(0);
    const { resetAccountState } = await import("../src/accounts");
    resetAccountState();
    await nextTurn(engine);
    expect(await workers(root)).toHaveLength(2);
  });
});

test("a prefix miss stops the streak; two failures in a row turn keepwarm off", async () => {
  await withKeepwarm(async ({ root, state, engine }) => {
    await writeFile(join(root, "fork-usage.json"), JSON.stringify({ input_tokens: 3, cache_read_input_tokens: 600, cache_creation_input_tokens: 5000, output_tokens: 1 }));
    let parked = Date.now();
    await firstTurn(engine);
    expect(await tick(parked + 51 * MIN)).toBe("miss");
    expect(await tick(parked + 102 * MIN)).toBe("none");
    expect(existsSync(join(state, "keepwarm-off"))).toBe(false);

    parked = Date.now();
    await nextTurn(engine);
    expect(await tick(parked + 51 * MIN)).toBe("miss");
    expect(existsSync(join(state, "keepwarm-off"))).toBe(true);
    expect((await log(state)).filter((entry) => entry.kind === "disabled")).toHaveLength(1);

    // Off: a new park starts no streak.
    const { runClaude } = await import("../src/claude");
    parked = Date.now();
    await runClaude({
      model: "sonnet",
      input: [
        { role: "user", content: "do the thing" }, { role: "assistant", content: "done for now" },
        { role: "user", content: "next" }, { role: "assistant", content: "done for now" }, { role: "user", content: "again" },
      ],
      prompt_cache_key: engine,
      tools,
      reasoning: { effort: "high" },
    });
    expect(await tick(parked + 51 * MIN)).toBe("none");
    expect(await forks(root)).toHaveLength(2);
  });
});

test("the daily list-cost cap skips pings", async () => {
  await withKeepwarm(async ({ root, state, engine }) => {
    process.env.KEEPWARM_DAILY_USD = "0.01";
    // Real milliseconds, so both checks fall on the same calendar day.
    process.env.KEEPWARM_IDLE_MS = "50";
    await firstTurn(engine);
    await Bun.sleep(80);
    expect(await tick(Date.now())).toBe("pinged");
    await Bun.sleep(80);
    expect(await tick(Date.now())).toBe("skipped:daily-cap");
    expect(await forks(root)).toHaveLength(1);
    expect((await log(state)).filter((entry) => entry.kind === "skip").map((entry) => entry.reason)).toEqual(["daily-cap"]);
  });
});

test("shutdown kills a running ping and a drain still closes the held worker", async () => {
  await withKeepwarm(async ({ root, engine }) => {
    const { stopKeepwarm, keepwarmPingPid } = await import("../src/keepwarm");
    const { closeIdleWorkers } = await import("../src/claude");
    const parked = Date.now();
    await firstTurn(engine);
    await writeFile(join(root, "hang"), "");
    const ticking = tick(parked + 51 * MIN);
    for (let i = 0; i < 100 && !existsSync(join(root, "hang.pid")); i++) await Bun.sleep(20);
    const pid = keepwarmPingPid();
    expect(pid).toBeDefined();
    stopKeepwarm();
    // A ping cut by shutdown is no failure: it never counts toward the breaker.
    expect(await ticking).toBe("cancelled");
    const alive = (p: number) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive(pid!)).toBe(false);
    // The drain's closeIdleWorkers closes Bubble's worker like any other.
    closeIdleWorkers();
    await nextTurn(engine);
    expect(await workers(root)).toHaveLength(2);
  });
});
