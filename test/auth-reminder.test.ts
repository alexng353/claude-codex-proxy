import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as health from "../src/auth-health";
import { listAccounts, markAuthFailed, markAuthSucceeded, resetAccountState, type Account } from "../src/accounts";

// Brief p75 (2026-12-25): an open auth incident was told to Bubble once and then
// never again for 42 h. These pin the daily reminder, the all-accounts-down ledger
// row, and the recovery line. No test reaches a real Today daemon or ledger.
const HOUR = 3600_000;
const env = { ...process.env };
let root = "";
const modulePath = join(import.meta.dir, "../src/auth-health.ts");

function setup(names: string[] = ["work"]) {
  root = mkdtempSync(join(tmpdir(), "auth-reminder-"));
  process.env.PROXY_STATE_DIR = join(root, "state");
  process.env.CLAUDE_CONFIG_DIR = join(root, "base");
  delete process.env.CLAUDE_ACCOUNT_ORDER;
  delete process.env.TODAY_WARNING_SSH;
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
  for (const name of names) {
    const dir = join(root, "state", "accounts", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.json"), "{}");
  }
  resetAccountState();
  const accounts = listAccounts();
  return (name: string) => accounts.find((a) => a.name === name)!;
}
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  resetAccountState();
  if (root) rmSync(root, { recursive: true, force: true });
});

function recorder() {
  const sent: { text: string; key: string }[] = [];
  return { sent, send: async (text: string, key: string) => { sent.push({ text, key }); return true; } };
}
function fakeLedger(options: { loseFirstReceipt?: boolean } = {}) {
  const rows = new Map<string, { question: string; open: boolean }>();
  const calls = { find: [] as string[], open: [] as string[][], close: [] as string[] };
  let lose = options.loseFirstReceipt ?? false;
  return {
    calls, rows,
    async find(question: string) {
      calls.find.push(question);
      for (const [id, row] of rows) if (row.open && row.question === question) return id;
      return undefined;
    },
    async open(question: string, recommendation: string) {
      calls.open.push([question, recommendation]);
      const id = `T${rows.size + 1}`;
      rows.set(id, { question, open: true });
      if (lose) { lose = false; throw new Error("receipt lost"); }
      return id;
    },
    async close(id: string) { calls.close.push(id); const row = rows.get(id); if (row) row.open = false; return true; },
  };
}
const flush = (send: (t: string, k: string) => Promise<boolean>, now: number, ledger: ReturnType<typeof fakeLedger>) =>
  (health.flushAuthWarnings as any)(send, "arch", { now, ledger });
const outagePath = () => join(root, "state", "auth-outage.json");
function fail(account: Account) { markAuthFailed(account); return Date.now(); }

test("an incident open for 13 h sends one reminder; one failing account opens no ledger row", async () => {
  const work = setup()("work");
  const t0 = fail(work);
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  expect(sent).toHaveLength(1);
  await flush(send, t0 + 13 * HOUR, ledger);
  await flush(send, t0 + 13 * HOUR + 60_000, ledger);
  expect(sent).toHaveLength(2);
  const id = health.authIncidentId(work)!;
  expect(sent[1].key).toBe(`claude-codex-proxy-auth-${id}-r1`);
  expect(sent[1].text).toContain("Reminder");
  expect(sent[1].text).toContain("account work");
  expect(sent[1].text).toContain("for 13 h");
  expect(sent[1].text).toContain("Other accounts on arch still work");
  expect(sent[1].text).toContain("/login");
  expect(ledger.calls.open).toHaveLength(0);
});

test("25 h sends a third warning, then nothing more that day", async () => {
  const work = setup()("work");
  const t0 = fail(work);
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  await flush(send, t0 + 13 * HOUR, ledger);
  await flush(send, t0 + 25 * HOUR, ledger);
  await flush(send, t0 + 26 * HOUR, ledger);
  expect(sent).toHaveLength(3);
  expect(sent[2].key).toBe(`claude-codex-proxy-auth-${health.authIncidentId(work)}-r2`);
  expect(sent[2].text).toContain("for 25 h");
});

test("every account failing opens one ledger decision and says the machine has no working account", async () => {
  const account = setup();
  const t0 = Math.max(fail(account("default")), fail(account("work")));
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  await flush(send, t0 + 60_000, ledger);
  expect(sent).toHaveLength(2);
  expect(sent.some((m) => m.text.includes("arch has no working Claude account"))).toBe(true);
  expect(ledger.calls.open).toHaveLength(1);
  const [question, recommendation] = ledger.calls.open[0];
  expect(question).toContain("Sign in to Claude on arch");
  expect(question).toContain("`claude`");
  expect(question).toContain("/login");
  expect(recommendation).toContain("work");
  expect(recommendation).toContain("default");
  await flush(send, t0 + 13 * HOUR, ledger);
  expect(ledger.calls.open).toHaveLength(1);
  const reminders = sent.slice(2);
  expect(reminders).toHaveLength(2);
  for (const reminder of reminders) expect(reminder.text).toContain("arch has no working Claude account (ledger T1)");
  expect(JSON.parse(readFileSync(outagePath(), "utf8")).taskId).toBe("T1");
});

test("recovery sends one restored line, stops that account's reminders and closes the ledger row", async () => {
  const account = setup();
  const work = account("work");
  const t0 = Math.max(fail(account("default")), fail(work));
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  await flush(send, t0 + 13 * HOUR, ledger);
  expect(sent).toHaveLength(4);
  const id = health.authIncidentId(work)!;
  markAuthSucceeded(work, id);
  await flush(send, t0 + 14 * HOUR, ledger);
  await flush(send, t0 + 14 * HOUR + 60_000, ledger);
  const restored = sent.slice(4);
  expect(restored).toHaveLength(1);
  expect(restored[0].key).toBe(`claude-codex-proxy-auth-${id}-restored`);
  expect(restored[0].text).toContain("account work authentication restored");
  expect(ledger.calls.close).toEqual(["T1"]);
  expect(existsSync(outagePath())).toBe(false);
  await flush(send, t0 + 49 * HOUR, ledger);
  await flush(send, t0 + 73 * HOUR, ledger);
  const later = sent.slice(5);
  expect(later.length).toBeGreaterThan(0); // default is still failing and keeps its reminders
  for (const message of later) expect(message.text).not.toContain("account work");
  for (const message of later) expect(message.text).toContain("Other accounts on arch still work");
  expect(ledger.calls.open).toHaveLength(1);
});

test("a restart does not resend a reminder already delivered in the same day", async () => {
  const work = setup()("work");
  const t0 = fail(work);
  const { sent, send } = recorder();
  await flush(send, t0, fakeLedger());
  await flush(send, t0 + 13 * HOUR, fakeLedger());
  expect(sent).toHaveLength(2);
  const file = join(root, "restart.ts");
  writeFileSync(file, `import {flushAuthWarnings} from ${JSON.stringify(modulePath)};
const ledger = {find: async () => undefined, open: async () => undefined, close: async () => true};
await flushAuthWarnings(async (_t, key) => { console.log('SENT ' + key); return true; }, 'arch', {now: ${t0 + 14 * HOUR}, ledger});
console.log('DONE');`);
  const child = Bun.spawn([process.execPath, file], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(0);
  const out = await new Response(child.stdout).text();
  expect(out).toContain("DONE");
  expect(out).not.toContain("SENT");
});

test("a lost ledger receipt adopts the row it created instead of opening a second", async () => {
  const account = setup([]);
  const t0 = fail(account("default"));
  const { send } = recorder();
  const ledger = fakeLedger({ loseFirstReceipt: true });
  await flush(send, t0, ledger);
  await flush(send, t0 + 60_000, ledger);
  await flush(send, t0 + 120_000, ledger);
  expect(ledger.calls.open).toHaveLength(1);
  expect(JSON.parse(readFileSync(outagePath(), "utf8")).taskId).toBe("T1");
});

test("an incident already told once 42 h ago gets one reminder now, not every missed one", async () => {
  const work = setup()("work");
  const t0 = fail(work);
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  await flush(send, t0 + 42 * HOUR, ledger);
  await flush(send, t0 + 43 * HOUR, ledger);
  expect(sent).toHaveLength(2);
  expect(sent[1].key).toBe(`claude-codex-proxy-auth-${health.authIncidentId(work)}-r2`);
});

function stubToday() {
  const bin = join(root, "today-daemon");
  const calls = join(root, "today-calls");
  writeFileSync(bin, `#!${process.execPath}
import {appendFileSync, existsSync} from 'node:fs';
const args = process.argv.slice(2);
const input = args.includes('send') ? await Bun.stdin.text() : '';
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args, input, thread: process.env.CODEX_THREAD_ID}) + '\\n');
if (args.includes('send') && existsSync(${JSON.stringify(join(root, "no-thread"))})) { console.error('today-daemon send: this daemon has no Today thread'); process.exit(1); }
if (args.includes('recent')) console.log(JSON.stringify({machines: [{machine: 'arch', tasks: [
  {id: 'T4', title: 'Sign in?', status: 'done', source: 'decision', owner: 'cli'},
  {id: 'T5', title: 'Sign in?', status: 'blocked', source: 'decision', owner: 'someone'},
  {id: 'T6', title: 'Sign in?', status: 'blocked', source: 'decision', owner: 'cli'}]}], unreachable: []}));
if (args.includes('decide')) console.log('T9: ' + args[args.indexOf('--question') + 1]);
if (args.includes('set')) console.log('{}');
`, { mode: 0o700 });
  process.env.TODAY_DAEMON_BIN = bin;
  process.env.CODEX_THREAD_ID = "must-not-leak";
  return () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

test("the Today ledger adapter finds, opens and closes decisions with the tasks CLI", async () => {
  setup();
  const calls = stubToday();
  const ledger = (health as any).todayLedger;
  expect(await ledger.find("Sign in?")).toBe("T6");
  expect(await ledger.open("Sign in?", "run claude")).toBe("T9");
  expect(await ledger.close("T9")).toBe(true);
  const args = calls().map((c: any) => c.args);
  expect(args[0]).toEqual(["tasks", "--socket", `/run/user/${process.getuid!()}/today/daemon.sock`, "recent", "--json", "--local"]);
  expect(args[1].slice(3)).toEqual(["decide", "--question", "Sign in?", "--recommend", "run claude"]);
  expect(args[2].slice(3)).toEqual(["set", "T9", "--status", "done", "--clear-decisions"]);
  for (const call of calls()) expect(call.thread).toBeUndefined();
});

test("a reminder goes to Today keyed by incident and slot, locally and over the ssh fallback", async () => {
  const work = setup()("work");
  const calls = stubToday();
  const t0 = fail(work);
  const send = (health as any).sendTodayWarning;
  await flush(send, t0, fakeLedger());
  await flush(send, t0 + 13 * HOUR, fakeLedger());
  const id = health.authIncidentId(work)!;
  const sends = calls().filter((c: any) => c.args.includes("send"));
  expect(sends).toHaveLength(2);
  expect(sends[1].args).toContain(`claude-codex-proxy-auth-${id}-r1`);
  expect(sends[1].args[sends[1].args.indexOf("--client-message-id") + 1]).toBe(`claude-codex-proxy-auth-${id}-r1`);
  expect(sends[1].input).toContain("Reminder");
  // No Today thread here: the same key travels to the configured machine.
  writeFileSync(join(root, "no-thread"), "");
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' "$@" > '${root}/ssh-args'\nexit 0\n`, { mode: 0o700 });
  process.env.PATH = `${root}:${process.env.PATH}`;
  process.env.TODAY_WARNING_SSH = "forge";
  await flush(send, t0 + 25 * HOUR, fakeLedger());
  const remote = readFileSync(join(root, "ssh-args"), "utf8").trim().split("\n").pop()!;
  expect(remote).toContain(`--client-message-id claude-codex-proxy-auth-${id}-r2 today -`);
});

test("a flap keeps the restored line until the account really recovers, then sends it once", async () => {
  const account = setup([]);
  const base = account("default");
  const t0 = fail(base);
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await flush(send, t0, ledger);
  markAuthSucceeded(base, health.authIncidentId(base));
  fail(base);
  await flush(send, t0 + 60_000, ledger);
  expect(sent).toHaveLength(1);
  markAuthSucceeded(base, health.authIncidentId(base));
  await flush(send, t0 + 120_000, ledger);
  await flush(send, t0 + 180_000, ledger);
  expect(sent).toHaveLength(2);
  expect(sent[1].text).toContain("account default authentication restored");
});

test("a restored key built from a 36-character incident id passes the Today key check", async () => {
  setup();
  const calls = stubToday();
  const id = crypto.randomUUID();
  expect(id).toHaveLength(36);
  const key = `claude-codex-proxy-auth-${id}-restored`;
  expect(key.length).toBeLessThanOrEqual(128);
  expect(await health.sendTodayNotice("restored", key)).toBe(true);
  expect(calls()[0].args).toContain(key);
});

test("a failed auth-outage.json write still sends reminders and does not throw", async () => {
  const account = setup();
  const work = account("work");
  const t0 = Math.max(fail(account("default")), fail(work));
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(`${outagePath()}.${process.pid}.next`);
  const { sent, send } = recorder();
  const ledger = fakeLedger();
  await expect(flush(send, t0, ledger)).resolves.toBeUndefined();
  await expect(flush(send, t0 + 13 * HOUR, ledger)).resolves.toBeUndefined();
  expect(sent).toHaveLength(4);
  expect(sent.slice(2).every((m) => m.text.includes("Reminder"))).toBe(true);
  // The row it opened is found again, never opened twice.
  expect(ledger.calls.open).toHaveLength(1);
  // Nothing on disk, yet the row still closes when an account works again.
  expect(existsSync(outagePath())).toBe(false);
  markAuthSucceeded(work, health.authIncidentId(work));
  await expect(flush(send, t0 + 14 * HOUR, ledger)).resolves.toBeUndefined();
  expect(ledger.calls.close).toEqual(["T1"]);
});
