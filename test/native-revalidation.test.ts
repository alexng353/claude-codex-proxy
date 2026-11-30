import { beforeEach, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { emptyState } from "../src/hygiene";
import { reapply } from "../src/hygiene-gate";
import { wasDelivered } from "../src/hygiene-remote";
import { claimThreadAccount, threadPin, writeThreadAccounts } from "../src/sessions";
import { listAccounts, markLimited, resetAccountState } from "../src/accounts";
import type { ResponsesRequest } from "../src/types";

let dir: string, thread: string, dispatch: string;
let saved: Record<string, string | undefined>;
let server: ReturnType<typeof Bun.serve> | undefined;
let answer: () => Response;
const profile = (path: string) => {
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "fixture-only" } }),
  );
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "native-revalidate-"));
  const vars = {
    PROXY_API_KEY: "fixture-key",
    PROXY_NATIVE_ENGINE: "1",
    PROXY_STATE_DIR: join(dir, "state"),
    CLAUDE_CONFIG_DIR: join(dir, "default"),
    HYGIENE_GATE_DISABLED_FILE: join(dir, "absent"),
    HYGIENE_GATE_REMOTE: "",
    CLAUDE_ACCOUNT_ORDER: "default,spare",
    PORT: "3456",
  };
  saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  profile(process.env.CLAUDE_CONFIG_DIR!);
  profile(join(dir, "state/accounts/spare"));
  answer = () => Response.json({ action: "forward" });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname.endsWith("/state")
        ? Response.json(emptyState(new Date().toISOString()))
        : answer(),
  });
  process.env.HYGIENE_GATE_REMOTE = String(server.url);
  thread = crypto.randomUUID();
  dispatch = crypto.randomUUID();
  resetAccountState();
  claimThreadAccount(thread, "default");
});
afterEach(() => {
  server?.stop(true);
  resetAccountState();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});
const input = (text: string): ResponsesRequest => ({
  model: "sonnet",
  prompt_cache_key: thread,
  input: [{ role: "user", content: [{ type: "input_text", text }] }],
});
const photo = (label: string) => "data:image/png;base64," + Buffer.from(label).toString("base64");
const withPhoto = (image_url: string): ResponsesRequest => ({
  model: "sonnet",
  prompt_cache_key: thread,
  input: [{ role: "user", content: [{ type: "input_image", image_url }] }],
});
async function post(route: string, body: unknown) {
  const res = await handleRequest(
    new Request("http://127.0.0.1:3456/native/v1/turns/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fixture-key" },
      body: JSON.stringify(body),
    }),
    "127.0.0.1",
  );
  expect(res.status).toBe(200);
  return await res.json();
}
const prepare = (request = input("fixture")) => post("prepare", { thread, dispatch, request });
const finish = (lease: string, outcome: string) => post("finish", { thread, dispatch, lease, outcome });
test("a signed-out pinned login holds its chat", async () => {
  unlinkSync(join(dir, "default/.credentials.json"));
  expect((await prepare()).action).toBe("held");
  expect(threadPin(thread)?.account).toBe("default");
});
test("a signed-out default cannot replace a limited login", async () => {
  const spare = listAccounts().find((a) => a.name === "spare")!;
  writeThreadAccounts(
    () => [{ threadId: thread, account: "spare" }],
    () => "fixture",
  );
  markLimited(spare);
  unlinkSync(join(dir, "default/.credentials.json"));
  expect((await prepare()).action).toBe("held");
  expect(threadPin(thread)?.account).toBe("spare");
});
test("each repeat asks for a fresh gate decision", async () => {
  let count = 0;
  answer = () => {
    count++;
    return Response.json({ action: "forward" });
  };
  await prepare();
  await prepare();
  expect(count).toBe(2);
  answer = () => Response.json({ action: "respond", text: "fixture waiting" });
  expect(await prepare()).toMatchObject({ action: "held", text: "fixture waiting", retryable: true });
  answer = () => Response.json({ action: "forward" });
  expect((await prepare()).action).toBe("forward");
});
test("a retry revalidates the pinned generation", async () => {
  const first = await prepare();
  writeThreadAccounts(
    () => [{ threadId: thread, account: "spare" }],
    () => "fixture",
  );
  const second = await prepare();
  expect(second.accountName).toBe("spare");
  expect(second.lease).not.toBe(first.lease);
});
test("expired preparation ownership can be reclaimed without waiting for receipt expiry", async () => {
  const req = input("pending fixture");
  const ready = await prepare(req);
  const db = new Database(join(dir, "state/native-turns.sqlite"));
  try {
    db.query("UPDATE turns SET decision=NULL WHERE lease=?").run(ready.lease);
    const cols = db.query("PRAGMA table_info(turns)").all() as { name: string }[];
    if (cols.some((c) => c.name === "owner_until"))
      db.query("UPDATE turns SET owner='old-worker',owner_until=1 WHERE lease=?").run(ready.lease);
    expect((await prepare(req)).action).toBe("forward");
  } finally {
    db.close();
  }
});
test("only a dispatched native endpoint receipt records an outage photo", async () => {
  answer = () => new Response(null, { status: 503 });
  const first = photo("abandoned fixture"),
    second = photo("dispatched fixture");
  const abandon = await prepare(withPhoto(first));
  expect(wasDelivered(first)).toBe(false);
  await finish(abandon.lease, "abandoned");
  expect(wasDelivered(first)).toBe(false);
  dispatch = crypto.randomUUID();
  const send = await prepare(withPhoto(second));
  expect(wasDelivered(second)).toBe(false);
  await finish(send.lease, "dispatched");
  expect(wasDelivered(second)).toBe(true);
  const at = new Date().toISOString(),
    state = emptyState(at);
  state.images.push({
    at,
    sha256: createHash("sha256").update("abandoned fixture").digest("hex"),
    dhash: null,
    source: { thread, key: "fixture" },
    kind: "teeth",
    verdict: "duplicate",
  });
  expect(JSON.stringify(reapply(withPhoto(first), state))).not.toContain(first);
});
test("a deferred follower request identifies the delivery mode on its authenticated hop", async () => {
  let deferred: string | null = null,
    authorized = false;
  server?.stop(true);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      deferred = req.headers.get("x-hygiene-defer-delivery");
      authorized = req.headers.get("authorization") === "Bearer fixture-key";
      return Response.json({ action: "forward" });
    },
  });
  process.env.HYGIENE_GATE_REMOTE = String(server.url);
  await prepare();
  expect(authorized).toBe(true);
  expect(String(deferred)).toBe("1");
});

test("authority defers its own outage delivery until the follower finishes dispatch", async () => {
  const home = join(dir, "authority");
  mkdirSync(home);
  const state = join(home, "gate-state");
  // Storage failure during the real authority decision, independent of follower storage.
  mkdirSync(state);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {handleRequest} from "./src/app";
    const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:(req,s)=>handleRequest(req,s.requestIP(req)?.address)});
    process.env.PORT=String(server.port); console.log(server.port);
  `,
    ],
    {
      env: {
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: home,
        PROXY_STATE_DIR: home,
        HYGIENE_GATE_STATE: state,
        HYGIENE_GATE_DISABLED_FILE: join(home, "absent"),
        PROXY_API_KEY: "fixture-key",
        PROXY_NATIVE_ENGINE: "1",
        SECRET_SCRUB_FILES: "",
        CLAUDE_CONFIG_DIR: home,
        CLAUDE_BIN: "/bin/false",
      },
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  try {
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    const port = Number(new TextDecoder().decode(value).trim());
    expect(port).toBeGreaterThan(0);
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:" + port;
    const keys = () => JSON.parse(readFileSync(join(home, "hygiene-unchecked.json"), "utf8")).keys;
    const first = await prepare(withPhoto(photo("authority abandon")));
    expect(first.gateUnavailable).toBe(true);
    expect(keys()).toEqual([]);
    await finish(first.lease, "abandoned");
    expect(keys()).toEqual([]);
    dispatch = crypto.randomUUID();
    const second = await prepare(withPhoto(photo("authority dispatch")));
    expect(second.gateUnavailable).toBe(true);
    expect(keys()).toEqual([]);
    await finish(second.lease, "dispatched");
    expect(keys()).toHaveLength(1);
    await finish(second.lease, "dispatched");
    expect(keys()).toHaveLength(1);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a token-backed pin holds even with a spare login", async () => {
  const file = join(dir, "default/oauth-token");
  writeFileSync(file, "synthetic-fixture-only", { mode: 0o600 });
  expect((await prepare()).action).toBe("held");
  expect(threadPin(thread)?.account).toBe("default");
});
test("the ledger and response omit original images", async () => {
  const url = photo("private fixture");
  const prepared = await prepare(withPhoto(url));
  expect(prepared.action).toBe("forward");
  expect(prepared.original).toBeUndefined();
  const db = new Database(join(dir, "state/native-turns.sqlite"));
  try {
    expect(JSON.stringify(db.query("SELECT * FROM turns").all())).not.toContain(url);
  } finally {
    db.close();
  }
});
