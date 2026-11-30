import { afterEach, expect, test } from "bun:test";
import { handleRequest } from "../src/app";

const saved = { enabled: process.env.PROXY_NATIVE_ENGINE, key: process.env.PROXY_API_KEY };

afterEach(() => {
  for (const [name, value] of [
    ["PROXY_NATIVE_ENGINE", saved.enabled],
    ["PROXY_API_KEY", saved.key],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function select(optIn: boolean, key?: string) {
  return handleRequest(
    new Request("http://127.0.0.1:3456/native/v1/chats/select", {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) },
      body: JSON.stringify({ thread: "fixture", model: "claude-sonnet-5-5", optIn }),
    }),
    "127.0.0.1",
  );
}

test("native routes require the flag and a configured daemon bearer, even on loopback", async () => {
  delete process.env.PROXY_NATIVE_ENGINE;
  delete process.env.PROXY_API_KEY;
  expect((await select(true)).status).toBe(404);
  process.env.PROXY_NATIVE_ENGINE = "1";
  expect((await select(true)).status).toBe(401);
  process.env.PROXY_API_KEY = "fixture-daemon-key";
  expect((await select(true, "fixture-other")).status).toBe(401);
  const response = await select(false, "fixture-daemon-key");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ engine: "proxy", reason: "chat did not opt in" });
});

test("scrubs both copies of a Today MCP result", async () => {
  process.env.PROXY_NATIVE_ENGINE = "1";
  process.env.PROXY_API_KEY = "fixture-daemon-key";
  const marker = "ghp_" + "Ab3dE".repeat(8);
  const result = { content: [{ type: "text", text: marker }], structuredContent: { message: marker } };
  const response = await handleRequest(
    new Request("http://127.0.0.1:3456/native/v1/scrub", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fixture-daemon-key" },
      body: JSON.stringify({ result }),
    }),
    "127.0.0.1",
  );
  expect(response.status).toBe(200);
  const reply = await response.json();
  expect(reply.result.content[0].text).toContain("[REDACTED:");
  expect(reply.result.structuredContent.message).toEqual(reply.result.content[0].text);
});

test("prepare returns a stable lease and finish is idempotent", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "native-contract-"));
  const token = "fixture-control-key";
  const env: Record<string, string> = {
    PROXY_NATIVE_ENGINE: "1",
    PROXY_API_KEY: token,
    PROXY_STATE_DIR: join(dir, "state"),
    CLAUDE_CONFIG_DIR: join(dir, "login"),
    HYGIENE_GATE_DISABLED_FILE: join(dir, "gate-off"),
  };
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const call = async (route: string, data: unknown) => {
    const res = await handleRequest(
      new Request("http://127.0.0.1:3456/native/v1/" + route, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify(data),
      }),
      "127.0.0.1",
    );
    expect(res.status).toBe(200);
    return await res.json();
  };
  try {
    Object.assign(process.env, env);
    mkdirSync(env.CLAUDE_CONFIG_DIR);
    writeFileSync(
      join(env.CLAUDE_CONFIG_DIR, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fixture-only", refreshToken: "fixture-refresh" } }),
    );
    writeFileSync(env.HYGIENE_GATE_DISABLED_FILE, "1");
    const thread = crypto.randomUUID(),
      dispatch = crypto.randomUUID();
    expect((await call("chats/select", { thread, model: "claude-sonnet-5-5", optIn: true })).engine).toBe(
      "native",
    );
    const marker = "ghp_" + "Ab3dE".repeat(8);
    const input = {
      thread,
      dispatch,
      request: {
        model: "sonnet",
        prompt_cache_key: thread,
        instructions: "harness "+marker,
        native_memory:"memory "+marker,
        input: [{ role: "user", content: marker }],
      },
    };
    const prepared = await call("turns/prepare", input);
    expect(prepared.action).toBe("forward");
    expect(prepared.request.instructions).toContain("[REDACTED:");
    expect(prepared.request.native_memory).toContain("memory [REDACTED:");
    expect(JSON.stringify(prepared)).not.toContain(marker);
    expect(await call("turns/prepare", input)).toEqual(prepared);
    const receipt = { thread, dispatch, lease: prepared.lease, outcome: "dispatched" };
    expect(await call("turns/finish", receipt)).toEqual({ ok: true });
    expect(await call("turns/finish", receipt)).toEqual({ ok: true });
    expect(await call("turns/prepare", input)).toEqual({ action: "finished", outcome: "dispatched" });
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
