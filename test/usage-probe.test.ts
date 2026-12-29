import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountStatus, listAccounts, observeRateLimit, resetAccountState } from "../src/accounts";
import {
  applyProbe,
  parseUsageReport,
  probeAllAccounts,
  probeAccount,
  resetUsageProbe,
  startUsageProbe,
  toRateLimitInfo,
} from "../src/usage-probe";

const KEYS = ["CLAUDE_BIN", "CLAUDE_CONFIG_DIR", "PROXY_STATE_DIR", "CLAUDE_ACCOUNT_ORDER"];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
let root = "";

const HOUR = 3_600_000;
/**
 * For tests that run the fake CLI. Starts of sh are cheap, but a starved test
 * runner still takes its time between them (Forge runs the suite at load 20-35).
 * Above the probe's own timeouts in src (5 s version check, 15 s per probe), so a
 * probe that times out fails its assertion as "unavailable" instead of hiding
 * behind a test timeout.
 */
const SPAWNS_TIMEOUT_MS = 60_000;
/**
 * How long a test polls for a timer's probe. Below SPAWNS_TIMEOUT_MS on purpose:
 * bun fails a timed-out test but keeps running its body, so a poll bounded only
 * by the test timeout would outlive its test (review r1 M1).
 */
const OBSERVE_DEADLINE_MS = 45_000;
const report = (limits: unknown[]) =>
  JSON.stringify({
    type: "assistant",
    local_command_run: { command: "usage", args: "" },
    usage_report: { rate_limits: { limits } },
  });

const sh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A fake `claude` that is a /bin/sh script printing a report rendered here.
 * It used to be a Bun script, and each Bun start costs ~30 ms of CPU; at Forge
 * load 20-35 the three starts of one batch outran the 5 s test timeout and
 * blocked a proxy handoff. sh and cat start in a few ms however busy the box is.
 * The report is the recorded CLI 2.1.302 one; the weekly meter tells which
 * config dir the CLI ran under (95 for the base dir, 100 for `.../second`).
 * With `usageFails` it records the call and exits 1, so the probe is unavailable.
 */
async function fakeCli(version = "2.1.285", { usageFails = false } = {}) {
  const fixture = await readFile(join(import.meta.dir, "fixtures/cli-2.1.302/m-fresh200b.jsonl"), "utf8");
  const resetsAt = new Date(Date.now() + 48 * HOUR).toISOString();
  const render = (weekly: number) =>
    fixture.trim().split("\n").map((line) => {
      const event = JSON.parse(line);
      for (const window of event.usage_report?.rate_limits?.limits ?? []) {
        window.percent = window.kind === "session" ? 7 : weekly;
        window.resets_at = resetsAt;
      }
      return JSON.stringify(event);
    }).join("\n") + "\n";
  await writeFile(join(root, "usage-95.jsonl"), render(95));
  await writeFile(join(root, "usage-100.jsonl"), render(100));
  const cli = join(root, "claude");
  // Each /usage call appends "dir=..." ("nodir" when unset), one "arg=..." per
  // argument, then "end" to the calls file; readCalls() parses that.
  await writeFile(
    cli,
    `#!/bin/sh
for arg in "$@"; do [ "$arg" = --version ] && { echo ${sh(`${version} (Claude Code)`)}; exit 0; }; done
{
  if [ -n "\${CLAUDE_CONFIG_DIR+set}" ]; then printf 'dir=%s\\n' "$CLAUDE_CONFIG_DIR"; else echo nodir; fi
  for arg in "$@"; do printf 'arg=%s\\n' "$arg"; done
  echo end
} >> ${sh(join(root, "calls"))}
${usageFails ? "exit 1\n" : ""}case "\${CLAUDE_CONFIG_DIR-}" in
  */second) exec cat ${sh(join(root, "usage-100.jsonl"))} ;;
  *) exec cat ${sh(join(root, "usage-95.jsonl"))} ;;
esac
`,
  );
  await chmod(cli, 0o755);
  process.env.CLAUDE_BIN = cli;
}

async function readCalls(): Promise<{ dir: string | null; args: string[] }[]> {
  const calls: { dir: string | null; args: string[] }[] = [];
  let call: { dir: string | null; args: string[] } | undefined;
  for (const line of (await readFile(join(root, "calls"), "utf8")).split("\n")) {
    if (line === "nodir" || line.startsWith("dir=")) call = { dir: line === "nodir" ? null : line.slice(4), args: [] };
    else if (line.startsWith("arg=")) call!.args.push(line.slice(4));
    else if (line === "end") calls.push(call!);
  }
  return calls;
}

/** stop() of every usage timer a test started; afterEach runs them all. */
const timers: (() => Promise<unknown>)[] = [];
function startTimer(env: Record<string, string | undefined>): () => Promise<unknown> {
  const stop = startUsageProbe(env);
  timers.push(stop);
  return stop;
}

/** Poll until `done()` or `ms` pass, whichever is first; true when `done()` held. */
async function waitFor(done: () => boolean, ms = OBSERVE_DEADLINE_MS): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "usage-probe-"));
});
afterAll(async () => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await rm(join(root, "state"), { recursive: true, force: true });
  await rm(join(root, "calls"), { force: true });
  await mkdir(join(root, "base"), { recursive: true });
  await writeFile(join(root, "base/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "FAKE", refreshToken: "FAKE-R", expiresAt: Date.now() + HOUR } }));
  await mkdir(join(root, "state"), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  process.env.PROXY_STATE_DIR = join(root, "state");
  delete process.env.CLAUDE_ACCOUNT_ORDER;
  resetAccountState();
  resetUsageProbe();
});
afterEach(async () => {
  // A test that failed before its own stop() must not leave a timer (or the
  // batch it started) running into the next test.
  await Promise.all(timers.splice(0).map((stop) => stop()));
  resetAccountState();
  resetUsageProbe();
}, SPAWNS_TIMEOUT_MS);

test("parses /usage into rate_limit_event window names", () => {
  const resets = new Date(Date.now() + HOUR).toISOString();
  const text = [
    "not json",
    JSON.stringify({ type: "assistant", message: {} }),
    report([
      { kind: "session", percent: 42, resets_at: resets },
      { kind: "weekly_all", percent: 95.5, resets_at: null },
      { kind: "weekly_scoped", percent: 3, resets_at: "garbage", scope: { model: { display_name: "Fable" } } },
      { kind: "broken", percent: -1 },
      { percent: 5 },
    ]),
  ].join("\n");
  expect(parseUsageReport(text)).toEqual({
    five_hour: { usedPercent: 42, resetsAt: resets },
    seven_day: { usedPercent: 95.5, resetsAt: null },
    "weekly_scoped (Fable)": { usedPercent: 3, resetsAt: null },
  });
  expect(parseUsageReport(JSON.stringify({ type: "result", is_error: true }))).toBeUndefined();
});

test("converts to utilization and drops windows that already reset", () => {
  const now = Date.parse("2026-10-26T12:00:00Z");
  expect(
    toRateLimitInfo(
      {
        five_hour: { usedPercent: 50, resetsAt: "2026-10-26T11:00:00Z" },
        seven_day: { usedPercent: 95, resetsAt: "2026-10-28T12:00:00Z" },
        other: { usedPercent: 10, resetsAt: null },
      },
      now,
    ),
  ).toEqual({
    unifiedWindows: {
      seven_day: { utilization: 0.95, resetsAt: Date.parse("2026-10-28T12:00:00Z") / 1000 },
      other: { utilization: 0.1 },
    },
  });
  expect(toRateLimitInfo({ five_hour: { usedPercent: 1, resetsAt: "2026-10-26T11:00:00Z" } }, now)).toBeUndefined();
});

test("a probe fills an unknown account; a turn reported during the probe wins", () => {
  const [account] = listAccounts();
  // Whole seconds: the proxy stores resets as epoch seconds.
  const resetsAt = new Date(Math.floor((Date.now() + 48 * HOUR) / 1000) * 1000).toISOString();
  const startedAt = Date.now() - 1000;
  expect(applyProbe(account, { seven_day: { usedPercent: 95, resetsAt } }, startedAt)).toBe(true);
  let status = accountStatus().find((row) => row.name === account.name)!;
  expect(status.windows.seven_day).toEqual({ usedPercent: 95, resetsAt });
  expect(status.limitedUntil).toBeNull();

  // A real turn lands after this second probe started, so the probe is older.
  const probeStart = Date.now() - 1;
  observeRateLimit(account, { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.97 } } });
  expect(applyProbe(account, { seven_day: { usedPercent: 50, resetsAt } }, probeStart - 1000)).toBe(false);
  status = accountStatus().find((row) => row.name === account.name)!;
  expect(status.windows.seven_day.usedPercent).toBe(97);

  // A probe that started after the turn replaces it.
  expect(applyProbe(account, { seven_day: { usedPercent: 98, resetsAt } }, Date.now() + 1)).toBe(true);
  expect(accountStatus().find((row) => row.name === account.name)!.windows.seven_day.usedPercent).toBe(98);
});

test("probes every account in order through its own config dir", async () => {
  await fakeCli();
  const second = join(root, "state", "accounts", "second");
  await mkdir(second, { recursive: true });
  await writeFile(join(second, ".credentials.json"), "{}");
  const outcomes = await probeAllAccounts();
  expect(outcomes).toEqual([
    { account: "default", result: "applied" },
    { account: "second", result: "applied" },
  ]);
  const calls = await readCalls();
  expect(calls.map((call) => call.dir)).toEqual([join(root, "base"), second]);
  for (const call of calls) {
    expect(call.args).toContain("/usage");
    expect(call.args).toContain("--no-session-persistence");
    expect(call.args).not.toContain("--model");
  }
  const weekly = Object.fromEntries(accountStatus().map((row) => [row.name, row.windows.seven_day?.usedPercent]));
  expect(weekly).toEqual({ default: 95, second: 100 });
  expect(accountStatus().every((row) => row.windows.five_hour?.usedPercent === 7)).toBe(true);
}, SPAWNS_TIMEOUT_MS);

test("an old CLI is never sent /usage", async () => {
  await fakeCli("2.1.100");
  expect(await probeAllAccounts()).toEqual([{ account: "default", result: "unavailable" }]);
  expect(existsSync(join(root, "calls"))).toBe(false);
  expect(accountStatus()[0].windows).toEqual({});
}, SPAWNS_TIMEOUT_MS);

test("the timer probes once at start and can be disabled", async () => {
  await fakeCli();
  await startTimer({ USAGE_PROBE_DISABLE: "1", USAGE_PROBE_INITIAL_DELAY_MS: "0" })();
  await Bun.sleep(300);
  expect(existsSync(join(root, "calls"))).toBe(false);
  const stop = startTimer({ USAGE_PROBE_INITIAL_DELAY_MS: "0" });
  let observed = false;
  try {
    observed = await waitFor(() => !!accountStatus()[0].observedAt);
  } finally {
    await stop();
  }
  if (!observed) throw new Error(`the timer's probe installed no usage within ${OBSERVE_DEADLINE_MS} ms`);
  expect(accountStatus()[0].windows.seven_day?.usedPercent).toBe(95);
}, SPAWNS_TIMEOUT_MS);

test("a timer probe that comes back unavailable installs nothing", async () => {
  await fakeCli("2.1.285", { usageFails: true });
  const stop = startTimer({ USAGE_PROBE_INITIAL_DELAY_MS: "0" });
  let called = false;
  try {
    called = await waitFor(() => existsSync(join(root, "calls")));
  } finally {
    await stop(); // Also waits for the batch that made the call to finish.
  }
  if (!called) throw new Error(`the timer sent no /usage within ${OBSERVE_DEADLINE_MS} ms`);
  expect((await readCalls()).map((call) => call.dir)).toEqual([join(root, "base")]);
  expect(accountStatus()[0].observedAt).toBeNull();
}, SPAWNS_TIMEOUT_MS);

// alex-0230: two proxy copies during a handoff share one probe lease.
test("a batch skipped for another copy's lease does not stop later probes", async () => {
  await fakeCli();
  await mkdir(join(root, "state"), { recursive: true });
  const lease = join(root, "state", "usage-probe.lock");
  // Wait for the other copy to say it holds the lease, not for a fixed time.
  const other = Bun.spawn(["flock", "-o", lease, "sh", "-c", "echo held; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
  const reader = other.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("held\n");
  reader.releaseLock();
  expect(await probeAllAccounts()).toEqual([]);
  other.kill("SIGKILL");
  await other.exited;
  expect(await probeAllAccounts()).toEqual([{ account: "default", result: "applied" }]);
}, SPAWNS_TIMEOUT_MS);

test("no probe runs while the old single copy (first move) is still draining", async () => {
  await fakeCli();
  const legacy = Bun.spawn(["sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] });
  const stop = startTimer({ USAGE_PROBE_INITIAL_DELAY_MS: "0", LEGACY_PID: String(legacy.pid) });
  await Bun.sleep(400);
  await stop();
  legacy.kill("SIGKILL");
  expect(accountStatus()[0].observedAt).toBeNull();
  expect(existsSync(join(root, "calls"))).toBe(false);
});

test('a cached usage report cannot end an authentication incident without validation', async () => {
  const { markAuthFailed } = await import('../src/accounts');
  await fakeCli();
  const account = listAccounts()[0];
  markAuthFailed(account);
  const since = accountStatus()[0].authFailedSince;
  expect((await probeAccount(account, async () => 'unknown')).result).toBe(`auth failed since ${since}`);
  expect(accountStatus()[0].authFailedSince).toBe(since);
  expect((await probeAccount(account, async () => 'failed')).result).toBe(`auth failed since ${since}`);
}, SPAWNS_TIMEOUT_MS);

test("only a complete probe can establish the absence of a session meter", () => {
  const [account] = listAccounts();
  const status = () => accountStatus().find(row => row.name === account.name)!;
  const now = Date.now();
  const meter = { usedPercent: 21, resetsAt: new Date(now + HOUR).toISOString() };
  const weekly = { seven_day: meter };
  applyProbe(account, weekly, now);
  expect(status().windowsFrom).toBe("probe");
  expect(status().windows.five_hour).toBeUndefined();
  observeRateLimit(account, { unifiedWindows: { seven_day: { utilization: 0.21 } } }, now + 1);
  expect(status().windowsFrom).toBeUndefined();
  applyProbe(account, { ...weekly, five_hour: meter }, now + 2);
  expect(status().windowsFrom).toBe("probe");
  expect(status().windows.five_hour.usedPercent).toBe(21);
  const expired = { ...meter, resetsAt: new Date(now - HOUR).toISOString() };
  applyProbe(account, { ...weekly, five_hour: expired }, now + 3);
  expect(status().windows.five_hour).toBeUndefined();
  expect(status().windowsFrom).toBeUndefined();
  // A live window at probe time can also expire before /accounts reads it.
  applyProbe(account, { ...weekly, five_hour: expired }, now + 4, now - 2 * HOUR);
  expect(status().windowsFrom).toBeUndefined();
});

test("a malformed session in a completed CLI report cannot prove absence", async () => {
  await fakeCli();
  const [account] = listAccounts();
  const weekly = { kind: "weekly_all", percent: 21, resets_at: new Date(Date.now() + HOUR).toISOString() };
  for (const broken of [false, true]) {
    const text = report(broken ? [weekly, { kind: "session", percent: null }] : [weekly]);
    await writeFile(join(root, "usage-95.jsonl"), text);
    await writeFile(join(root, "usage-100.jsonl"), text);
    await probeAccount(account, async () => "healthy");
    const row = accountStatus().find(row => row.name === account.name)!;
    expect(row.windows.seven_day.usedPercent).toBe(21);
    expect(row.windowsFrom).toBe(broken ? undefined : "probe");
  }
}, SPAWNS_TIMEOUT_MS);

test("failed probe refreshes cannot certify a weekly-only plan indefinitely", () => {
  const [account] = listAccounts();
  const now = Date.now();
  const weekly = { seven_day: { usedPercent: 21, resetsAt: new Date(now + HOUR).toISOString() } };
  applyProbe(account, weekly, now - HOUR);
  const row = accountStatus().find(row => row.name === account.name)!;
  expect(row.windows.seven_day.usedPercent).toBe(21);
  expect(row.windowsFrom).toBeUndefined();
});
