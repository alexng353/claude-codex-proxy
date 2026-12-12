/**
 * agy-gym-attribution: under Antigravity (--antigravity), gym-mcp never trusts
 * host-supplied _meta.threadId. Attribution comes solely from Today's daemon
 * BindGymMcp over --socket, re-verified on every hygiene call and permanently
 * revoked on refusal, mismatch, or unreachability. Codex (no --antigravity) is
 * unchanged.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { handleRequest } from "../src/app";
import { createGymHandler } from "../src/gym-mcp";
import { emptyState } from "../src/hygiene";
import { setAuthenticator } from "../src/hygiene-api";
import { flushWakes, loadState, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import {
  BUBBLE, BUBBLE_AGY_ENGINE, BUBBLE_ENGINE, OTHER_AGY_ENGINE, UNBOUND_AGY_ENGINE, bindEngine, fakeTodayDb,
} from "./today-db";

const START = Date.parse("2026-12-06T17:40:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const GYM_MCP = resolve(import.meta.dir, "../src/gym-mcp.ts");
const BUN = process.execPath;

let dir: string;
let todayDb: string;
let gateServer: ReturnType<typeof Bun.serve>;
let saved: Record<string, string | undefined>;
let activeServers: Server[] = [];
let activeProcs: Array<ReturnType<typeof Bun.spawn>> = [];

beforeEach(() => {
  saved = Object.fromEntries(
    ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "PROXY_STATE_DIR", "PROXY_API_KEY", "TODAY_DB_PATH", "GYM_PROXY_URL", "GYM_BY"]
      .map(k => [k, process.env[k]]),
  );
  dir = mkdtempSync(join(tmpdir(), "gym-agy-attr-"));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = "local-test-key";
  process.env.GYM_BY = "today-chat";
  delete process.env.HYGIENE_GATE_REMOTE;
  todayDb = fakeTodayDb(dir);
  bindEngine(todayDb, BUBBLE, BUBBLE_AGY_ENGINE);
  bindEngine(todayDb, "today-other", OTHER_AGY_ENGINE);
  resetGateCache();
  setGateDeps({ now: () => START, bypassWords: () => "apple birch cloud", wake: async () => "sent" });
  writeFileSync(process.env.HYGIENE_GATE_STATE, JSON.stringify(emptyState(iso(START + 86_400_000))));
  setAuthenticator(async token => token === "phone" ? { id: "phone", name: "phone", role: "phone" } : null);
  gateServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => handleRequest(req, "127.0.0.1") });
  process.env.GYM_PROXY_URL = `http://127.0.0.1:${gateServer.port}`;
  activeServers = [];
  activeProcs = [];
});

afterEach(async () => {
  for (const proc of activeProcs) {
    try { proc.kill(); } catch {}
  }
  await Promise.all(activeProcs.map(p => p.exited.catch(() => {})));
  await Promise.all(activeServers.map(s => new Promise<void>(r => s.close(() => r()))));
  gateServer.stop(true);
  await flushWakes();
  setAuthenticator();
  setGateDeps({});
  resetGateCache();
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v;
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, body: unknown) {
  const r = await handleRequest(new Request(`http://localhost/hygiene/api/v1${path}`, {
    method: "POST",
    headers: { authorization: "Bearer phone", "content-type": "application/json", "x-forwarded-for": "100.64.1.1" },
    body: JSON.stringify(body),
  }), "127.0.0.1");
  return { code: r.status, body: await r.json() as any };
}

const touched = () => {
  const s = loadState();
  return JSON.stringify([s.screenTimePause, s.settingsLock?.requests, s.settingsLock?.resetGeneration, s.bedtime?.requests, s.bypass, s.debts, s.moves]);
};

type FakeDaemonReply =
  | { ok: string; pushBefore?: boolean }
  | { error: string; code?: string }
  | "close"
  | "hang";

/** Minimal fake Today daemon speaking newline-delimited JSON on a Unix socket. */
async function startFakeTodaySocket(
  name: string,
  handler: (callIndex: number, hello: any, req: any) => FakeDaemonReply,
): Promise<{ path: string; calls: Array<{ hello: any; req: any }> }> {
  const path = join(dir, `${name}.sock`);
  const calls: Array<{ hello: any; req: any }> = [];
  const server = createServer((socket: Socket) => {
    let buf = "";
    let hello: any = null;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "hello") {
          hello = msg;
          socket.write(`${JSON.stringify({ type: "response", id: msg.id, ok: { kind: "hello", protocol_version: 3 } })}\n`);
          continue;
        }
        const idx = calls.length;
        calls.push({ hello, req: msg });
        const reply = handler(idx, hello, msg);
        if (reply === "hang") return;
        if (reply === "close") {
          socket.end();
          return;
        }
        if ("ok" in reply) {
          if (reply.pushBefore) {
            socket.write(`${JSON.stringify({ type: "pins_changed", pinned: [], revision: 1 })}\n`);
          }
          socket.write(`${JSON.stringify({ type: "response", id: msg.id, ok: { kind: "mcp_bound", engine_thread_id: reply.ok } })}\n`);
        } else {
          socket.write(`${JSON.stringify({ type: "response", id: msg.id, error: { code: reply.code ?? "bad_request", message: reply.error } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(path, () => res());
  });
  activeServers.push(server);
  return { path, calls };
}

/** Spawns real src/gym-mcp.ts as a stdio MCP subprocess and speaks JSON-RPC lines. */
function spawnGymMcp(args: string[]) {
  const proc = Bun.spawn([BUN, GYM_MCP, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  activeProcs.push(proc);
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let nextId = 1;

  async function nextLine(timeoutMs = 10_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        return JSON.parse(line);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("timed out waiting for gym-mcp stdout line");
      const res = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for gym-mcp stdout")), remaining)),
      ]);
      if (res.done) throw new Error("gym-mcp exited before replying");
      buf += decoder.decode(res.value, { stream: true });
    }
  }

  async function rpc(method: string, params?: Record<string, unknown>) {
    const id = nextId++;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    await proc.stdin.flush();
    return nextLine();
  }

  async function initialize() {
    return rpc("initialize", { protocolVersion: "2025-06-18" });
  }

  async function callTool(name: string, argsObj: Record<string, unknown>, meta?: unknown) {
    const params: Record<string, unknown> = { name, arguments: argsObj };
    if (meta !== undefined) params._meta = meta;
    return (await rpc("tools/call", params)).result;
  }

  async function close() {
    try { proc.stdin.end(); } catch {}
    await proc.exited;
  }

  return { proc, rpc, initialize, callTool, close };
}

const BUBBLE_TOOLS: Array<[string, Record<string, unknown>]> = [
  ["screen_time_pause", { paused: true, reason: "Alex asked" }],
  ["screen_time_set", { field: "gate_enabled", value: false, reason: "Alex asked" }],
  ["bedtime_unlock_approve", { id: "bed-1", reason: "Emergency" }],
  ["bedtime_unlock_deny", { id: "bed-1", reason: "No" }],
  ["screen_time_change_approve", { id: "chg-1", reason: "Travel" }],
  ["screen_time_change_deny", { id: "chg-1", reason: "No" }],
  ["screen_time_passcode_reset", { reason: "Mistyped" }],
  ["hygiene_move", { item: "teeth", to: "18:30", reason: "Later" }],
];

test("forged/host-supplied _meta is refused under --antigravity when unbound (no --socket)", async () => {
  expect((await api("/bedtime/request", { id: "bed-1", reason: "taxi" })).code).toBe(200);
  expect((await api("/screen-time/change", { id: "chg-1", reason: "flight", change: { field: "bedtime_enabled", before: true, after: false } })).code).toBe(200);
  const before = touched();

  const mcp = spawnGymMcp(["--antigravity"]);
  const init = await mcp.initialize();
  expect(init.result.serverInfo.name).toBe("gym");

  for (const forgedMeta of [{ threadId: BUBBLE_ENGINE }, { threadId: BUBBLE_AGY_ENGINE }]) {
    for (const [name, args] of BUBBLE_TOOLS) {
      const r = await mcp.callTool(name, args, forgedMeta);
      expect({ forgedMeta, name, isError: r.isError, text: r.content[0].text }).toMatchObject({
        isError: true,
        text: expect.stringMatching(/only Bubble may/),
      });
    }
  }
  expect(touched()).toBe(before);
  await mcp.close();
});

test("forged/host-supplied _meta is refused under --antigravity when BindGymMcp fails or daemon is refused", async () => {
  const before = touched();
  const daemon = await startFakeTodaySocket("refused", () => ({ error: "not a direct child of agy" }));

  const mcp = spawnGymMcp(["--antigravity", "--socket", daemon.path]);
  const init = await mcp.initialize();
  expect(init.result.serverInfo.name).toBe("gym");
  expect(daemon.calls.length).toBe(1);
  expect(daemon.calls[0].hello.params.client_name).toBe("gym-mcp");
  expect(daemon.calls[0].req.method).toBe("bind_gym_mcp");

  const r = await mcp.callTool("screen_time_pause", { paused: true, reason: "forged" }, { threadId: BUBBLE_ENGINE });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("only Bubble may");
  expect(touched()).toBe(before);
  await mcp.close();
});

test("bound Bubble Neon chat is attributed to its daemon-bound engine id, passes Bubble-only tools, and ignores forged _meta", async () => {
  expect((await api("/bedtime/request", { id: "bed-1", reason: "taxi" })).code).toBe(200);
  expect((await api("/screen-time/change", { id: "chg-1", reason: "flight", change: { field: "bedtime_enabled", before: true, after: false } })).code).toBe(200);

  const daemon = await startFakeTodaySocket("bubble", () => ({ ok: BUBBLE_AGY_ENGINE, pushBefore: true }));
  const mcp = spawnGymMcp(["--antigravity", "--socket", daemon.path]);
  const init = await mcp.initialize();
  expect(init.result.gym?.boundEngineThread).toBe(BUBBLE_AGY_ENGINE);

  // Even if host/model supplies forged _meta claiming another chat, daemon binding wins.
  const pause = await mcp.callTool("screen_time_pause", { paused: true, reason: "Alex asked" }, { threadId: OTHER_AGY_ENGINE });
  expect(pause.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: true, by: `chat:${BUBBLE_AGY_ENGINE}` });

  const resume = await mcp.callTool("screen_time_pause", { paused: false, reason: "Resume" });
  expect(resume.isError).toBe(false);

  const set = await mcp.callTool("screen_time_set", { field: "gate_enabled", value: false, reason: "Alex asked" });
  expect(set.isError).toBe(false);
  expect(loadState().settingsLock?.requests.find(r => r.source === "bubble")?.by).toBe(`chat:${BUBBLE_AGY_ENGINE}`);

  const approveBed = await mcp.callTool("bedtime_unlock_approve", { id: "bed-1", reason: "Emergency" });
  expect(approveBed.isError).toBe(false);
  expect(loadState().bedtime?.requests.find(r => r.id === "bed-1")?.decidedBy).toBe(`chat:${BUBBLE_AGY_ENGINE}`);

  const approveChg = await mcp.callTool("screen_time_change_approve", { id: "chg-1", reason: "Travel" });
  expect(approveChg.isError).toBe(false);
  expect(loadState().settingsLock?.requests.find(r => r.id === "chg-1")?.decidedBy).toBe(`chat:${BUBBLE_AGY_ENGINE}`);

  const reset = await mcp.callTool("screen_time_passcode_reset", { reason: "Mistyped" });
  expect(reset.isError).toBe(false);
  expect(loadState().settingsLock?.resets?.at(-1)?.by).toBe(`chat:${BUBBLE_AGY_ENGINE}`);

  // Each tool call re-verified binding with BindGymMcp.
  expect(daemon.calls.length).toBeGreaterThanOrEqual(7);
  await mcp.close();
});

test("non-Bubble Neon chat is attributed to itself and still refused for every Bubble-only tool even with forged Bubble _meta", async () => {
  expect((await api("/bedtime/request", { id: "bed-1", reason: "taxi" })).code).toBe(200);
  expect((await api("/screen-time/change", { id: "chg-1", reason: "flight", change: { field: "bedtime_enabled", before: true, after: false } })).code).toBe(200);
  const before = touched();

  const daemon = await startFakeTodaySocket("non-bubble", () => ({ ok: OTHER_AGY_ENGINE }));
  const mcp = spawnGymMcp(["--antigravity", "--socket", daemon.path]);
  const init = await mcp.initialize();
  expect(init.result.gym?.boundEngineThread).toBe(OTHER_AGY_ENGINE);

  for (const [name, args] of BUBBLE_TOOLS) {
    const r = await mcp.callTool(name, args, { threadId: BUBBLE_ENGINE });
    expect({ name, isError: r.isError, text: r.content[0].text }).toMatchObject({
      isError: true,
      text: expect.stringMatching(/only Bubble may/),
    });
  }
  expect(touched()).toBe(before);

  // Audit log records the non-Bubble chat's real bound engine id, never the forged Bubble id.
  const logFile = join(dir, "hygiene-mcp.jsonl");
  expect(existsSync(logFile)).toBe(true);
  const entries = readFileSync(logFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  expect(entries.length).toBe(BUBBLE_TOOLS.length);
  for (const e of entries) {
    expect(e.chat).toBe(OTHER_AGY_ENGINE);
    expect(e.by).toBe(`chat:${OTHER_AGY_ENGINE}`);
    expect(e.ok).toBe(false);
  }
  await mcp.close();
});

test("binding is permanently revoked if recheck fails or returns a different thread", async () => {
  let step = 0;
  const daemon = await startFakeTodaySocket("revoke", () => {
    step++;
    if (step <= 2) return { ok: BUBBLE_AGY_ENGINE }; // initialize + first tool call
    if (step === 3) return { error: "turn ended" }; // second tool call -> revoked!
    return { ok: BUBBLE_AGY_ENGINE }; // later success must NOT undo revocation
  });

  const mcp = spawnGymMcp(["--antigravity", "--socket", daemon.path]);
  await mcp.initialize();
  const ok1 = await mcp.callTool("screen_time_pause", { paused: true, reason: "first" });
  expect(ok1.isError).toBe(false);

  const fail1 = await mcp.callTool("screen_time_pause", { paused: false, reason: "after turn end" }, { threadId: BUBBLE_ENGINE });
  expect(fail1.isError).toBe(true);
  expect(fail1.content[0].text).toContain("only Bubble may");

  // Even though daemon would answer ok again on call 4, permanent revocation keeps refusing.
  const fail2 = await mcp.callTool("screen_time_pause", { paused: false, reason: "retry" }, { threadId: BUBBLE_ENGINE });
  expect(fail2.isError).toBe(true);
  expect(fail2.content[0].text).toContain("only Bubble may");
  expect(loadState().screenTimePause?.paused).toBe(true);
  await mcp.close();
});

test("duplicate --socket flag fails closed under --antigravity", async () => {
  const daemon = await startFakeTodaySocket("dup", () => ({ ok: BUBBLE_AGY_ENGINE }));
  const mcp = spawnGymMcp(["--antigravity", "--socket", daemon.path, "--socket", daemon.path]);
  await mcp.initialize();
  const r = await mcp.callTool("screen_time_pause", { paused: true, reason: "dup" }, { threadId: BUBBLE_ENGINE });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain("only Bubble may");
  expect(daemon.calls.length).toBe(0);
  await mcp.close();
});

test("Codex path (no --antigravity) stays unchanged and still uses _meta.threadId", async () => {
  const mcp = spawnGymMcp([]);
  await mcp.initialize();
  const ok = await mcp.callTool("screen_time_pause", { paused: true, reason: "codex bubble" }, { threadId: BUBBLE_ENGINE });
  expect(ok.isError).toBe(false);
  expect(loadState().screenTimePause).toMatchObject({ paused: true, by: `chat:${BUBBLE_ENGINE}` });

  const refused = await mcp.callTool("screen_time_pause", { paused: false, reason: "codex unbound" }, { threadId: UNBOUND_AGY_ENGINE });
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("only Bubble may");
  await mcp.close();
});

test("bind timeout, thread mismatch, and malformed _meta fail closed under --antigravity", async () => {
  const hang = await startFakeTodaySocket("hang", () => "hang");
  const timedOut = createGymHandler({ mode: "antigravity", socketPath: hang.path, timeoutMs: 60 });
  const initTimeout = (await timedOut({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as any;
  expect(initTimeout.result.gym?.refused).toContain("did not answer BindGymMcp");
  const callTimeout = (await timedOut({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "screen_time_pause", arguments: { paused: true, reason: "x" }, _meta: { threadId: BUBBLE_ENGINE } },
  })) as any;
  expect(callTimeout.result.isError).toBe(true);
  expect(callTimeout.result.content[0].text).toContain("only Bubble may");

  let step = 0;
  const switcher = await startFakeTodaySocket("switch", () => {
    step++;
    return { ok: step === 1 ? BUBBLE_AGY_ENGINE : OTHER_AGY_ENGINE };
  });
  const mismatch = createGymHandler({ mode: "antigravity", socketPath: switcher.path });
  const initMismatch = (await mismatch({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as any;
  expect(initMismatch.result.gym?.boundEngineThread).toBe(BUBBLE_AGY_ENGINE);
  const callMismatch = (await mismatch({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "screen_time_pause", arguments: { paused: true, reason: "x" }, _meta: { threadId: BUBBLE_ENGINE } },
  })) as any;
  expect(callMismatch.result.isError).toBe(true);
  expect(callMismatch.result.content[0].text).toContain("only Bubble may");

  const badMeta = (await mismatch({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "screen_time_pause", arguments: { paused: true, reason: "x" }, _meta: "not-an-object" },
  })) as any;
  expect(badMeta.error?.code).toBe(-32602);
});

test("Codex mode does not serialize separate stdin chunks: a fast second call finishes while the first is slow", async () => {
  let markFirstStarted!: () => void;
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>(r => { markFirstStarted = r; });
  const firstHold = new Promise<void>(r => { releaseFirst = r; });
  const slowServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/hygiene/status") {
        markFirstStarted();
        await firstHold;
        return Response.json({ state: "clear", now: iso(START), zone: "America/Vancouver", outstanding: [], dueToday: [], skips: [], lastProofs: [], cancellations: {}, suspensions: [], bypass: { count: 0 }, openDebts: [] });
      }
      if (path === "/hygiene/screen-time/lock") {
        return Response.json({ paused: false, requests: [], passcode: { set: false, failedTries: 0 }, resets: [], uses: [] });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    },
  });
  const prevUrl = process.env.GYM_PROXY_URL;
  process.env.GYM_PROXY_URL = `http://127.0.0.1:${slowServer.port}`;
  try {
    const proc = Bun.spawn([BUN, GYM_MCP], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });
    activeProcs.push(proc);
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const readReply = async (timeoutMs = 2_000): Promise<any> => {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          return JSON.parse(line);
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("timed out waiting for Codex-mode gym-mcp reply (serialized?)");
        const res = await Promise.race([
          reader.read(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for Codex-mode gym-mcp reply (serialized?)")), left)),
        ]);
        if (res.done) throw new Error("gym-mcp exited unexpectedly");
        buf += decoder.decode(res.value, { stream: true });
      }
    };
    const send = async (msg: object) => {
      proc.stdin.write(`${JSON.stringify(msg)}\n`);
      await proc.stdin.flush();
    };

    await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((await readReply()).id).toBe(1);

    // Chunk 1: slow hygiene_status call (held until call 2 completes).
    await send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "hygiene_status", arguments: {} } });
    await firstStarted;

    // Chunk 2: fast screen_time_lock_status call must finish without waiting for call 10.
    await send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "screen_time_lock_status", arguments: {} } });
    const firstOut = await readReply(2_000);
    expect(firstOut.id).toBe(11);
    expect(firstOut.result.isError).toBe(false);

    releaseFirst();
    const secondOut = await readReply(2_000);
    expect(secondOut.id).toBe(10);
    expect(secondOut.result.isError).toBe(false);

    proc.stdin.end();
    await proc.exited;
  } finally {
    releaseFirst();
    process.env.GYM_PROXY_URL = prevUrl;
    slowServer.stop(true);
  }
});

