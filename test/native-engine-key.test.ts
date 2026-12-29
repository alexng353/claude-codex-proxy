/**
 * NATIVE_ENGINE_KEY: the daemon's native-engine control bearer, separate from PROXY_API_KEY.
 *
 * - With only NATIVE_ENGINE_KEY set, /native/v1/* and the authority hops
 *   (/hygiene/native-gate, /hygiene/native-delivery) accept it, and ordinary model
 *   routes still need no bearer.
 * - Present but empty or blank fails closed (no fallback to PROXY_API_KEY).
 * - A set, different PROXY_API_KEY changes no native-route result.
 * - Followers send only the purpose-separated hop bearer on deferred delivery.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { remoteGateRequest, sendOutageTicket } from "../src/hygiene-remote";
import { createScrubber, defaultSecretFiles } from "../src/scrub.mjs";
import { homedir } from "node:os";
import { writeFileSync } from "node:fs";

const ENV = [
  "NATIVE_ENGINE_KEY",
  "PROXY_API_KEY",
  "PROXY_NATIVE_ENGINE",
  "HYGIENE_GATE_KEY",
  "HYGIENE_GATE_REMOTE",
  "HYGIENE_GATE_STATE",
  "HYGIENE_GATE_DISABLED_FILE",
  "PROXY_STATE_DIR",
  "PORT",
];
const GATE = "fixture-hygiene-gate-key";
const HOP = createHmac("sha256", GATE).update("today-native-hop-v1").digest("hex");
const NATIVE = "fixture-native-engine-key";
const OTHER = "fixture-proxy-api-key";
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  const dir = mkdtempSync(join(tmpdir(), "native-engine-key-"));
  process.env.PROXY_STATE_DIR = join(dir, "state");
  process.env.HYGIENE_GATE_STATE = join(dir, "gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "gate-off");
  process.env.PROXY_NATIVE_ENGINE = "1";
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function local(path: string, init: { bearer?: string; rawAuth?: string; body?: unknown; method?: string; headers?: Record<string, string> } = {}) {
  const auth = init.rawAuth ?? (init.bearer !== undefined ? `Bearer ${init.bearer}` : undefined);
  const method = init.method ?? "POST";
  return handleRequest(
    new Request("http://127.0.0.1:3456" + path, {
      method,
      headers: {
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
        ...(auth ? { authorization: auth } : {}),
        ...init.headers,
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(init.body ?? {}) }),
    }),
    "127.0.0.1",
  );
}

const selectBody = { thread: "fixture-thread", model: "claude-sonnet-5-5", optIn: false };
const scrubBody = { result: { content: [{ type: "text", text: "hello" }] } };
const delivery = (bearer?: string) =>
  local("/hygiene/native-delivery", { bearer, headers: { "x-hygiene-gate-hop": "1" }, body: { ticket: "short", keys: [] } });

describe("native routes take NATIVE_ENGINE_KEY", () => {
  test("with only NATIVE_ENGINE_KEY set: native routes accept it; ordinary routes need no bearer", async () => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    const ok = await local("/native/v1/chats/select", { bearer: NATIVE, body: selectBody });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ engine: "proxy", reason: "chat did not opt in" });
    expect((await local("/native/v1/scrub", { bearer: NATIVE, body: scrubBody })).status).toBe(200);
    expect((await local("/native/v1/chats/select", { bearer: "wrong", body: selectBody })).status).toBe(401);
    expect((await local("/native/v1/chats/select", { body: selectBody })).status).toBe(401);
    expect((await local("/native/v1/chats/select", { rawAuth: "Bearer ", body: selectBody })).status).toBe(401);
    // PROXY_API_KEY is unset: the ordinary model routes stay open.
    expect((await local("/v1/models", { method: "GET" })).status).toBe(200);
    expect((await local("/v1/responses", { body: {} })).status).not.toBe(401);
  });

  test("present but empty or blank fails closed, with no fallback to PROXY_API_KEY", async () => {
    process.env.PROXY_API_KEY = OTHER;
    for (const blank of ["", "   "]) {
      process.env.NATIVE_ENGINE_KEY = blank;
      expect((await local("/native/v1/chats/select", { bearer: OTHER, body: selectBody })).status).toBe(401);
      expect((await local("/native/v1/chats/select", { rawAuth: "Bearer ", body: selectBody })).status).toBe(401);
      expect((await local("/native/v1/chats/select", { rawAuth: `Bearer ${blank}`, body: selectBody })).status).toBe(401);
      expect((await delivery(OTHER)).status).toBe(403);
    }
  });

  test("a set but different PROXY_API_KEY changes no native-route result", async () => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    const results = async () => {
      const out: unknown[] = [];
      for (const bearer of [NATIVE, OTHER, "wrong", undefined]) {
        for (const [path, body] of [
          ["/native/v1/chats/select", selectBody],
          ["/native/v1/scrub", scrubBody],
        ] as const) {
          const res = await local(path, { bearer, body });
          out.push([path, bearer, res.status, await res.json()]);
        }
        out.push(["/hygiene/native-delivery", bearer, (await delivery(bearer)).status]);
      }
      return out;
    };
    const without = await results();
    process.env.PROXY_API_KEY = OTHER;
    const withOther = await results();
    expect(withOther).toEqual(without);
    // And the native key is the one that passes.
    expect((without[0] as unknown[])[2]).toBe(200);
  });

  test("authority accepts the derived hop and legacy native bearer on both deferred routes", async () => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    // Past authentication, the malformed ticket answers 400.
    expect((await delivery(NATIVE)).status).toBe(400);
    expect((await delivery("wrong")).status).toBe(403);
    expect((await delivery(undefined)).status).toBe(403);
    const gate = (bearer: string) =>
      local("/hygiene/native-gate", {
        bearer,
        headers: { "x-hygiene-gate-hop": "1", "x-hygiene-gate-only": "1", "x-hygiene-defer-delivery": "1" },
        body: { model: "sonnet", input: "hi" },
      });
    expect((await gate(NATIVE)).status).toBe(200);
    expect((await gate("wrong")).status).toBe(403);
    // A PROXY_API_KEY set alongside must not turn the native key away.
    process.env.PROXY_API_KEY = OTHER;
    expect((await gate(NATIVE)).status).toBe(200);
    expect((await delivery(NATIVE)).status).toBe(400);
    expect((await gate(OTHER)).status).toBe(403);
    for (const blank of [undefined, "", "   "]) {
      if (blank === undefined) delete process.env.HYGIENE_GATE_KEY;
      else process.env.HYGIENE_GATE_KEY = blank;
      expect((await gate(HOP)).status).toBe(403);
      expect((await delivery(HOP)).status).toBe(403);
    }
    process.env.HYGIENE_GATE_KEY = GATE;
    expect((await gate(HOP)).status).toBe(200);
    expect((await delivery(HOP)).status).toBe(400);
    expect((await gate(NATIVE)).status).toBe(200);
    expect((await delivery(NATIVE)).status).toBe(400);
    expect((await gate(GATE)).status).toBe(403);
    expect((await delivery(GATE)).status).toBe(403);
    expect((await local("/hygiene/native-delivery", { bearer: HOP })).status).toBe(403);
    for (const bearer of [HOP, GATE]) {
      for (const path of ["chats/select", "turns/prepare", "turns/finish", "scrub"])
        expect((await local("/native/v1/" + path, { bearer })).status).toBe(401);
    }
    expect((await local("/native/v1/capabilities", { method: "GET", bearer: HOP })).status).toBe(401);
  });

  test("three-key matrix: only the native key opens native routes, and it opens nothing else", async () => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    process.env.HYGIENE_GATE_KEY = GATE;
    process.env.PROXY_API_KEY = OTHER;
    for (const [bearer, want] of [[NATIVE, 200], [GATE, 401], [OTHER, 401]] as const)
      expect((await local("/native/v1/chats/select", { bearer, body: selectBody })).status, bearer).toBe(want);
    // The native key is not a general credential or a gate-route key.
    expect((await local("/native/v1/capabilities", { method: "GET", bearer: NATIVE })).status).toBe(401);
    expect((await local("/hygiene/state", { method: "GET", bearer: NATIVE })).status).toBe(401);
    expect((await local("/hygiene/gate", { bearer: NATIVE, body: { model: "sonnet", input: "hi" } })).status).toBe(401);
    expect((await local("/accounts", { method: "GET", bearer: NATIVE })).status).toBe(401);
    expect((await local("/v1/models", { method: "GET", bearer: NATIVE })).status).toBe(401);
  });
});

describe("the scrubber knows the native key", () => {
  test("defaultSecretFiles lists ~/.config/native-engine/key.env and bare and assigned values are redacted", () => {
    const defaults = defaultSecretFiles({ ...process.env, SECRET_SCRUB_FILES: undefined } as never);
    expect(defaults).toContain(join(homedir(), ".config/native-engine/key.env"));
    const dir = mkdtempSync(join(tmpdir(), "native-key-scrub-"));
    const file = join(dir, "key.env");
    const hex = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    const line = `NATIVE_ENGINE_KEY=${hex}`;
    writeFileSync(file, `${line}\n`, { mode: 0o600 });
    const scrubber = createScrubber({ files: [file] });
    for (const sample of [`bare ${hex} here`, `env ${line}`, `$ cat key.env\n${line}\n`]) {
      const out = scrubber.scrub(sample);
      expect(out).not.toContain(hex);
      expect(out).toContain("[REDACTED:");
    }
    const request = scrubber.scrubRequest({
      model: "sonnet",
      instructions: `log ${line}`,
      input: [
        { role: "user", content: `pasted ${hex}` },
        { type: "function_call_output", call_id: "c1", output: `stdout: ${line}` },
      ],
    });
    expect(JSON.stringify(request)).not.toContain(hex);
  });
});

describe("followers send the derived credential on deferred-delivery hops", () => {
  async function withAuthority(run: (base: string, seen: (string | null)[]) => Promise<void>) {
    const seen: (string | null)[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        seen.push(request.headers.get("authorization"));
        return Response.json({ action: "forward", ok: true });
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    process.env.HYGIENE_GATE_REMOTE = base;
    try {
      await run(base, seen);
    } finally {
      server.stop(true);
    }
  }

  test("sendOutageTicket and deferred remoteGateRequest carry only the hop credential", async () => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    process.env.PROXY_API_KEY = OTHER;
    process.env.HYGIENE_GATE_KEY = GATE;
    await withAuthority(async (base, seen) => {
      expect(await sendOutageTicket(base, "00000000-0000-0000-0000-000000000000", ["k"])).toBe(true);
      const decision = await remoteGateRequest(base, { model: "sonnet", input: "hi" } as never, true);
      expect(decision?.action).toBe("forward");
      expect(seen).toEqual([`Bearer ${HOP}`, `Bearer ${HOP}`]);
    });
  });

  test.each([undefined, "", "   "])("missing or blank gate key (%p) sends neither hop", async (key) => {
    process.env.NATIVE_ENGINE_KEY = NATIVE;
    process.env.PROXY_API_KEY = OTHER;
    if (key !== undefined) process.env.HYGIENE_GATE_KEY = key;
    await withAuthority(async (base, seen) => {
      expect(await sendOutageTicket(base, "00000000-0000-0000-0000-000000000000", ["k"])).toBe(false);
      const decision = await remoteGateRequest(base, { model: "sonnet", input: "hi" } as never, true);
      expect(decision?.action).toBe("respond");
      expect(seen).toEqual([]);
    });
  });
});
