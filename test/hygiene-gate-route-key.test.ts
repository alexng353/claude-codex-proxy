/**
 * agy-gate-route-key: dedicated HYGIENE_GATE_KEY for /native/v1/capabilities and /native/v1/admit* only.
 *
 * Proves:
 * - Ordinary model requests (/v1/responses, /v1/models) behave the same with HYGIENE_GATE_KEY set and unset.
 * - Gate routes refuse missing, wrong, empty, and whitespace keys, and accept the right HYGIENE_GATE_KEY.
 * - Both-variables-set precedence: HYGIENE_GATE_KEY takes precedence for gate routes; empty fails closed;
 *   unset HYGIENE_GATE_KEY falls back to PROXY_API_KEY.
 * - The right HYGIENE_GATE_KEY opens no other protected route, and when presented to passThrough or
 *   the Cairn hygiene API it is refused locally (401) without leaving the machine (F3).
 * - Arch follower hop to Forge works with matching keys, fails closed on missing/different keys,
 *   refuses non-loopback/non-plain-http origins when HYGIENE_GATE_KEY is in use (F4),
 *   returns the real Capabilities JSON shape Today expects (F13c), and non-admit hops do not send it.
 * - Proxy child processes (Claude workers AND codexRunner) do not inherit HYGIENE_GATE_KEY (F13b, F13e).
 * - Proxy scrubber includes ~/.config/hygiene-gate/key.env and redacts the key (F9).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";
import { STRIPPED_ENV } from "../src/claude-env";
import { relayAuthenticator, setAuthenticator } from "../src/hygiene-api";
import { resetGateCache } from "../src/hygiene-gate";
import { admitHop, fetchRemoteState, hopFailure, passThrough, remoteGateRequest } from "../src/hygiene-remote";
import { codexRunner } from "../src/perpetual/summarizer";
import { closePlateActivityDb } from "../src/plate-activity";
import { createScrubber, defaultSecretFiles } from "../src/scrub.mjs";
import { flushUsage } from "../src/usage";

const GATE_KEY = "gate-route-fixture-key-0123456789abcdef0123456789abcdef";
const OTHER_GATE_KEY = "different-gate-fixture-key-fedcba9876543210fedcba9876543210";
const PROXY_KEY = "proxy-api-fixture-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const T = "01a10494-b499-7af3-986b-3c30d8c94b91";
const ENGINE = "0c0ffee0-0000-7000-8000-000000000001";
const RELAY_THREAD = "01a0fa23-38a5-7ae3-8afa-ff89f646b836";

const ENV_KEYS = [
  "HYGIENE_GATE_KEY",
  "NATIVE_ENGINE_KEY",
  "PROXY_API_KEY",
  "PROXY_NATIVE_ENGINE",
  "HYGIENE_GATE_REMOTE",
  "HYGIENE_GATE_MACHINE",
  "HYGIENE_GATE_STATE",
  "HYGIENE_GATE_DISABLED_FILE",
  "HYGIENE_CAIRN_RELAYS",
  "PROXY_STATE_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_BIN",
  "CODEX_BIN",
  "PLATE_ACTIVITY_CONFIG",
  "PORT",
] as const;

const saved: Record<string, string | undefined> = {};
let root = "";
let run = 0;
let mockClaude = "";
let envCaptureFile = "";
let mockCodex = "";
let codexCaptureFile = "";

const jpegBytes = Buffer.from("\xff\xd8\xffgate-key-image", "latin1");
const jpegSha = createHash("sha256").update(jpegBytes).digest("hex");

function admitBody(dispatch = "d1") {
  return {
    thread: T,
    engineThread: ENGINE,
    dispatch,
    generation: 0,
    epoch: 1,
    origin: { client: "window", kind: "typed" },
    human: { text: "hello", images: [] },
    reconcile: [],
  };
}

function localReq(
  path: string,
  init: { method?: string; bearer?: string | null; rawAuth?: string; body?: BodyInit; contentType?: string; extraHeaders?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(init.extraHeaders ?? {}) };
  if (init.rawAuth !== undefined) headers.authorization = init.rawAuth;
  else if (init.bearer !== undefined && init.bearer !== null) headers.authorization = `Bearer ${init.bearer}`;
  const method = init.method ?? "POST";
  if (method !== "GET" && init.contentType !== "") headers["content-type"] = init.contentType ?? "application/json";
  return handleRequest(
    new Request(`http://127.0.0.1:3456${path}`, { method, headers, body: init.body }),
    "127.0.0.1",
  );
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hygiene-gate-route-key-"));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  envCaptureFile = join(root, "claude-child-env.txt");
  mockClaude = join(root, "mock-claude");
  writeFileSync(
    mockClaude,
    `#!/bin/sh
if [ "\${HYGIENE_GATE_KEY+set}" = "set" ] || [ "\${NATIVE_ENGINE_KEY+set}" = "set" ]; then
  printf 'LEAKED\\n' >> '${envCaptureFile}'
else
  printf 'CLEAN\\n' >> '${envCaptureFile}'
fi
while IFS= read -r _line; do
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"mock-claude-ok","tool_calls":[]}}'
done
`,
  );
  chmodSync(mockClaude, 0o755);

  codexCaptureFile = join(root, "codex-child-env.txt");
  mockCodex = join(root, "mock-codex");
  writeFileSync(
    mockCodex,
    `#!/bin/sh
if [ "\${HYGIENE_GATE_KEY+set}" = "set" ] || [ "\${NATIVE_ENGINE_KEY+set}" = "set" ]; then
  printf 'LEAKED\\n' >> '${codexCaptureFile}'
else
  printf 'CLEAN\\n' >> '${codexCaptureFile}'
fi
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
cat >/dev/null
if [ -n "$out" ]; then printf 'summary-ok\\n' > "$out"; fi
`,
  );
  chmodSync(mockCodex, 0o755);
  setAuthenticator(async () => null);
});

afterAll(() => {
  closeIdleWorkers();
  flushUsage();
  closePlateActivityDb();
  setAuthenticator();
  resetGateCache();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  const dir = join(root, `case-${run++}`);
  mkdirSync(dir, { recursive: true });
  delete process.env.HYGIENE_GATE_KEY;
  delete process.env.PROXY_API_KEY;
  delete process.env.PROXY_NATIVE_ENGINE;
  delete process.env.HYGIENE_GATE_REMOTE;
  delete process.env.HYGIENE_CAIRN_RELAYS;
  process.env.HYGIENE_GATE_MACHINE = "forge";
  process.env.PROXY_STATE_DIR = dir;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-config");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  process.env.CLAUDE_BIN = mockClaude;
  process.env.CODEX_BIN = mockCodex;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE, "1");
  process.env.PLATE_ACTIVITY_CONFIG = join(dir, "no-plate.json");
  delete process.env.PORT;
  setAuthenticator(async () => null);
  closeIdleWorkers();
  closePlateActivityDb();
  resetGateCache();
});

afterEach(() => {
  setAuthenticator(async () => null);
  closeIdleWorkers();
  closePlateActivityDb();
  resetGateCache();
});

describe("ordinary model requests with HYGIENE_GATE_KEY", () => {
  test("/v1/models and /v1/responses behave identically with HYGIENE_GATE_KEY set and unset (PROXY_API_KEY unset)", async () => {
    const modelsUnset = await localReq("/v1/models", { method: "GET" });
    expect(modelsUnset.status).toBe(200);
    const modelsUnsetJson = await modelsUnset.json();

    const respUnset = await localReq("/v1/responses", {
      body: JSON.stringify({ model: "sonnet", instructions: "ordinary-unset", input: "hi" }),
    });
    expect(respUnset.status).toBe(200);
    const respUnsetJson = (await respUnset.json()) as any;
    expect(respUnsetJson.output_text ?? respUnsetJson.output?.[0]?.content?.[0]?.text).toBe("mock-claude-ok");

    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    for (const bearer of [null, OTHER_GATE_KEY, GATE_KEY] as const) {
      const modelsSet = await localReq("/v1/models", { method: "GET", bearer });
      expect(modelsSet.status).toBe(200);
      expect(await modelsSet.json()).toEqual(modelsUnsetJson);

      const respSet = await localReq("/v1/responses", {
        bearer,
        body: JSON.stringify({ model: "sonnet", instructions: `ordinary-set-${bearer ?? "none"}`, input: "hi" }),
      });
      expect(respSet.status).toBe(200);
      const respSetJson = (await respSet.json()) as any;
      expect(respSetJson.output_text ?? respSetJson.output?.[0]?.content?.[0]?.text).toBe("mock-claude-ok");
    }
  });

  test("when PROXY_API_KEY is set, HYGIENE_GATE_KEY does not authorize /v1/models or /v1/responses", async () => {
    process.env.PROXY_API_KEY = PROXY_KEY;
    process.env.HYGIENE_GATE_KEY = GATE_KEY;

    expect((await localReq("/v1/models", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
    expect(
      (
        await localReq("/v1/responses", {
          bearer: GATE_KEY,
          body: JSON.stringify({ model: "sonnet", input: "hi" }),
        })
      ).status,
    ).toBe(401);
    expect((await localReq("/v1/models", { method: "GET", bearer: PROXY_KEY })).status).toBe(200);
  });
});

describe("gate routes require HYGIENE_GATE_KEY and refuse missing, wrong, or empty keys", () => {
  const gateRoutes: Array<{ name: string; call: (auth: { bearer?: string | null; rawAuth?: string }) => Promise<Response> }> = [
    { name: "GET /native/v1/capabilities", call: (a) => localReq("/native/v1/capabilities", { method: "GET", ...a }) },
    { name: "POST /native/v1/admit", call: (a) => localReq("/native/v1/admit", { body: JSON.stringify(admitBody()), ...a }) },
    {
      name: "PUT /native/v1/admit/image/<sha>",
      call: (a) => localReq(`/native/v1/admit/image/${jpegSha}`, { method: "PUT", body: jpegBytes, contentType: "application/octet-stream", ...a }),
    },
    {
      name: "POST /native/v1/admit/notes/release",
      call: (a) => localReq("/native/v1/admit/notes/release", { body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }), ...a }),
    },
    {
      name: "POST /native/v1/admit/delivered",
      call: (a) => localReq("/native/v1/admit/delivered", { body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }), ...a }),
    },
    {
      name: "POST /native/v1/admit/plate/commit",
      call: (a) => localReq("/native/v1/admit/plate/commit", { body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }), ...a }),
    },
    {
      name: "POST /native/v1/admit/plate/release",
      call: (a) => localReq("/native/v1/admit/plate/release", { body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }), ...a }),
    },
    {
      name: "POST /native/v1/admit/permit",
      call: (a) =>
        localReq("/native/v1/admit/permit", {
          body: JSON.stringify({ kind: "lookup", thread: T, epoch: 1, members: [{ evalId: `${T}/d1/0` }], shas: [] }),
          ...a,
        }),
    },
    {
      name: "POST /native/v1/admit/permit/commit",
      call: (a) => localReq("/native/v1/admit/permit/commit", { body: JSON.stringify({ permit: "nonexistent" }), ...a }),
    },
    {
      name: "POST /native/v1/admit/permit/abort",
      call: (a) => localReq("/native/v1/admit/permit/abort", { body: JSON.stringify({ permit: "nonexistent" }), ...a }),
    },
    { name: "POST /native/v1/admit/probe", call: (a) => localReq("/native/v1/admit/probe", { body: JSON.stringify({}), ...a }) },
  ];

  test("every gate route refuses missing, empty, and wrong key, and accepts right HYGIENE_GATE_KEY", async () => {
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    for (const route of gateRoutes) {
      expect((await route.call({})).status, `${route.name} missing`).toBe(401);
      expect((await route.call({ rawAuth: "Bearer " })).status, `${route.name} empty bearer`).toBe(401);
      expect((await route.call({ rawAuth: "Bearer" })).status, `${route.name} bare Bearer`).toBe(401);
      expect((await route.call({ bearer: OTHER_GATE_KEY })).status, `${route.name} wrong key`).toBe(401);
      const ok = await route.call({ bearer: GATE_KEY });
      expect(ok.status, `${route.name} right key`).toBe(200);
    }
  });

  test("unset, empty, or whitespace HYGIENE_GATE_KEY fails closed on gate routes", async () => {
    for (const value of [undefined, "", "   "]) {
      if (value === undefined) delete process.env.HYGIENE_GATE_KEY;
      else process.env.HYGIENE_GATE_KEY = value;
      expect((await localReq("/native/v1/capabilities", { method: "GET" })).status).toBe(401);
      expect((await localReq("/native/v1/capabilities", { method: "GET", rawAuth: "Bearer " })).status).toBe(401);
      expect((await localReq("/native/v1/capabilities", { method: "GET", rawAuth: `Bearer ${value ?? ""}` })).status).toBe(401);
      expect((await localReq("/native/v1/admit", { body: JSON.stringify(admitBody()), rawAuth: "Bearer " })).status).toBe(401);
    }
  });

  test("precedence when both HYGIENE_GATE_KEY and PROXY_API_KEY are set", async () => {
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.PROXY_API_KEY = PROXY_KEY;
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).status).toBe(200);
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(401);
    expect((await localReq("/native/v1/admit", { body: JSON.stringify(admitBody()), bearer: PROXY_KEY })).status).toBe(401);

    process.env.HYGIENE_GATE_KEY = "";
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(401);
    expect((await localReq("/native/v1/capabilities", { method: "GET", rawAuth: "Bearer " })).status).toBe(401);

    delete process.env.HYGIENE_GATE_KEY;
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(200);
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
  });
});

describe("HYGIENE_GATE_KEY opens no other protected route and never leaves the machine on wrong routes (F3)", () => {
  test("refused on native engine turns, pins, agent-names, ASK, native-gate/delivery, Cairn API, and other hygiene routes", async () => {
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.PROXY_NATIVE_ENGINE = "1";

    for (const [path, body] of [
      ["/native/v1/chats/select", { thread: T, model: "claude-sonnet-5-5", optIn: false }],
      ["/native/v1/scrub", { result: "ok" }],
      ["/native/v1/turns/prepare", { thread: T, dispatch: "d1", request: {} }],
      ["/native/v1/turns/finish", { thread: T, dispatch: "d1" }],
    ] as const) {
      expect((await localReq(path, { bearer: GATE_KEY, body: JSON.stringify(body) })).status, `${path} unset PROXY_API_KEY`).toBe(401);
    }

    expect((await localReq("/pins", { bearer: GATE_KEY, body: JSON.stringify({ pins: [] }) })).status).toBe(401);
    expect((await localReq("/agent-names", { bearer: GATE_KEY, body: JSON.stringify({ threadId: T, name: "Foo" }) })).status).toBe(401);

    expect((await localReq("/hygiene/asks/v1/pending", { method: "GET", bearer: GATE_KEY })).status).toBe(403);
    expect(
      (
        await localReq("/hygiene/native-gate", {
          bearer: GATE_KEY,
          extraHeaders: { "x-hygiene-gate-hop": "1", "x-hygiene-gate-only": "1", "x-hygiene-defer-delivery": "1" },
          body: JSON.stringify({ model: "sonnet", input: "hi" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await localReq("/hygiene/native-delivery", {
          bearer: GATE_KEY,
          extraHeaders: { "x-hygiene-gate-hop": "1" },
          body: JSON.stringify({ ticket: "00000000-0000-0000-0000-000000000000", keys: [] }),
        })
      ).status,
    ).toBe(403);

    expect((await localReq("/hygiene/api/v1/status", { method: "GET", bearer: GATE_KEY })).status).toBe(401);

    process.env.PROXY_API_KEY = PROXY_KEY;
    expect((await localReq("/native/v1/chats/select", { bearer: GATE_KEY, body: JSON.stringify({ thread: T, model: "claude-sonnet-5-5", optIn: false }) })).status).toBe(401);
    expect((await localReq("/hygiene/asks/v1/pending", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
    expect((await localReq("/hygiene/state", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
    expect((await localReq("/hygiene/gate", { bearer: GATE_KEY, body: JSON.stringify({ model: "sonnet", input: "hi" }) })).status).toBe(401);
    expect((await localReq("/accounts", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
  });

  test("F3: passThrough refuses HYGIENE_GATE_KEY locally (401) before contacting upstream, while forwarding normal tokens", async () => {
    const upstreamSeen: Array<{ path: string; auth: string | null }> = [];
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        upstreamSeen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
        return Response.json({ ok: true });
      },
    });
    try {
      const base = upstream.url.href.replace(/\/+$/, "");
      process.env.HYGIENE_GATE_KEY = GATE_KEY;

      // Exact Bearer and case-insensitive bearer on both /hygiene/api/* and /hygiene/*
      for (const [path, auth] of [
        ["/hygiene/api/v1/status", `Bearer ${GATE_KEY}`],
        ["/hygiene/api/v1/status", `bearer ${GATE_KEY}`],
        ["/hygiene/state", `Bearer ${GATE_KEY}`],
      ] as const) {
        const res = await passThrough(
          base,
          new Request(`http://127.0.0.1:3456${path}`, { method: "GET", headers: { authorization: auth } }),
          new URL(`http://127.0.0.1:3456${path}`),
        );
        expect(res.status, `passThrough ${path} with gate key`).toBe(401);
      }
      expect(upstreamSeen).toHaveLength(0);

      // Ordinary Cairn token still passes through unchanged
      const normal = await passThrough(
        base,
        new Request("http://127.0.0.1:3456/hygiene/api/v1/status", {
          method: "GET",
          headers: { authorization: "Bearer ordinary-cairn-token" },
        }),
        new URL("http://127.0.0.1:3456/hygiene/api/v1/status"),
      );
      expect(normal.status).toBe(200);
      expect(upstreamSeen).toEqual([{ path: "/hygiene/api/v1/status", auth: "Bearer ordinary-cairn-token" }]);

      // Legacy PROXY_API_KEY behavior unchanged when HYGIENE_GATE_KEY is unset
      upstreamSeen.length = 0;
      delete process.env.HYGIENE_GATE_KEY;
      process.env.PROXY_API_KEY = PROXY_KEY;
      const legacy = await passThrough(
        base,
        new Request("http://127.0.0.1:3456/hygiene/state", {
          method: "GET",
          headers: { authorization: `Bearer ${PROXY_KEY}` },
        }),
        new URL("http://127.0.0.1:3456/hygiene/state"),
      );
      expect(legacy.status).toBe(200);
      expect(upstreamSeen).toEqual([{ path: "/hygiene/state", auth: `Bearer ${PROXY_KEY}` }]);
    } finally {
      upstream.stop(true);
    }
  });

  test("F3: Cairn hygiene API device() refuses HYGIENE_GATE_KEY locally (401) before contacting relay /v1/whoami", async () => {
    const relaySeen: Array<{ path: string; auth: string | null }> = [];
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        relaySeen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
        return Response.json({ error: "unauthorized" }, { status: 401 });
      },
    });
    try {
      setAuthenticator(relayAuthenticator);
      process.env.HYGIENE_CAIRN_RELAYS = relay.url.href.replace(/\/+$/, "");
      process.env.HYGIENE_GATE_KEY = GATE_KEY;

      const blocked = await localReq("/hygiene/api/v1/status", { method: "GET", bearer: GATE_KEY });
      expect(blocked.status).toBe(401);
      const blockedLower = await localReq("/hygiene/api/v1/status", { method: "GET", rawAuth: `bearer ${GATE_KEY}` });
      expect(blockedLower.status).toBe(401);
      expect(relaySeen).toHaveLength(0);

      // Control: an ordinary unknown token still queries the relay
      const other = await localReq("/hygiene/api/v1/status", { method: "GET", bearer: "unknown-cairn-token" });
      expect(other.status).toBe(401);
      expect(relaySeen).toEqual([{ path: "/v1/whoami", auth: "Bearer unknown-cairn-token" }]);
    } finally {
      relay.stop(true);
    }
  });
});

describe("Arch follower hop to Forge with HYGIENE_GATE_KEY", () => {
  test("works with matching keys, returns Today-compatible capabilities (F13c), and fails closed on missing/different keys", async () => {
    let authorityExpectedKey: string | undefined = GATE_KEY;
    const seen: Array<{ path: string; auth: string | null }> = [];
    const authority = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const auth = request.headers.get("authorization");
        seen.push({ path: url.pathname, auth });
        if (url.pathname === "/native/v1/capabilities" || url.pathname === "/native/v1/admit" || url.pathname.startsWith("/native/v1/admit/")) {
          if (!authorityExpectedKey || auth !== `Bearer ${authorityExpectedKey}`) {
            return Response.json({ error: "Native engine daemon authentication required" }, { status: 401 });
          }
          if (url.pathname === "/native/v1/capabilities") {
            return Response.json({ admit: 4, permit: 3, probe: 1, journal: 3, notes: 4, plate: 3, dthreadRelayThread: RELAY_THREAD });
          }
          if (url.pathname === "/native/v1/admit") {
            return Response.json({
              outcome: "decision",
              action: "forward",
              held: false,
              gate: { armed: false, clearUntilMs: null, authorityNowMs: 1 },
              parts: [],
              notes: [],
            });
          }
          return Response.json({ ok: true });
        }
        return Response.json({ action: "forward", version: 1, images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, delay: { count: 0, until: null, day: null, history: [] }, debts: [], notes: [] });
      },
    });

    try {
      rmSync(process.env.HYGIENE_GATE_DISABLED_FILE!, { force: true });
      process.env.HYGIENE_GATE_MACHINE = "arch";
      process.env.HYGIENE_GATE_REMOTE = authority.url.href;
      process.env.HYGIENE_GATE_KEY = GATE_KEY;
      delete process.env.PROXY_API_KEY;

      const capsOk = await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY });
      expect(capsOk.status).toBe(200);
      const capsBody = (await capsOk.json()) as Record<string, unknown>;
      // F13c: exact shape Today's Capabilities struct deserializes (dthreadRelayThread is a String, not null).
      expect(capsBody).toEqual({
        admit: 4,
        permit: 3,
        probe: 1,
        journal: 3,
        notes: 4,
        dthreadRelayThread: RELAY_THREAD,
        plate: 3,
      });
      expect(typeof capsBody.dthreadRelayThread).toBe("string");

      const admitOk = await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) });
      expect(admitOk.status).toBe(200);
      expect(await admitOk.json()).toMatchObject({ outcome: "decision", action: "forward" });

      const imgOk = await localReq(`/native/v1/admit/image/${jpegSha}`, {
        method: "PUT",
        bearer: GATE_KEY,
        body: jpegBytes,
        contentType: "application/octet-stream",
      });
      expect(imgOk.status).toBe(200);

      const notesOk = await localReq("/native/v1/admit/notes/release", {
        bearer: GATE_KEY,
        body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }),
      });
      expect(notesOk.status).toBe(200);

      const permitOk = await localReq("/native/v1/admit/permit", {
        bearer: GATE_KEY,
        body: JSON.stringify({ kind: "lookup", thread: T, epoch: 1, members: [{ evalId: `${T}/d1/0` }], shas: [] }),
      });
      expect(permitOk.status).toBe(200);

      const probeOk = await localReq("/native/v1/admit/probe", { bearer: GATE_KEY, body: JSON.stringify({}) });
      expect(probeOk.status).toBe(200);

      expect(seen.every((s) => s.auth === `Bearer ${GATE_KEY}`)).toBe(true);

      // Non-admit follower hops must NOT send HYGIENE_GATE_KEY
      seen.length = 0;
      await fetchRemoteState(authority.url.href.replace(/\/+$/, ""), 3000);
      await remoteGateRequest(authority.url.href.replace(/\/+$/, ""), { model: "sonnet", input: "hi" });
      await passThrough(
        authority.url.href.replace(/\/+$/, ""),
        new Request("http://127.0.0.1:3456/hygiene/state", { method: "GET" }),
        new URL("http://127.0.0.1:3456/hygiene/state"),
      );
      expect(seen.length).toBe(3);
      for (const s of seen) {
        expect(s.auth, `non-admit hop ${s.path} must not send HYGIENE_GATE_KEY`).toBeNull();
      }

      // Different key on authority: fail closed
      authorityExpectedKey = OTHER_GATE_KEY;
      const capsDiff = await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY });
      expect(capsDiff.status).toBe(200);
      expect(await capsDiff.json()).toEqual({ plate: 3 });
      expect((await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) })).status).toBe(401);
      expect(
        (
          await localReq(`/native/v1/admit/image/${jpegSha}`, {
            method: "PUT",
            bearer: GATE_KEY,
            body: jpegBytes,
            contentType: "application/octet-stream",
          })
        ).status,
      ).toBe(401);
      expect((await localReq("/native/v1/admit/probe", { bearer: GATE_KEY, body: JSON.stringify({}) })).status).toBe(401);

      // Missing key on authority: fail closed
      authorityExpectedKey = undefined;
      expect(await (await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).json()).toEqual({ plate: 3 });
      expect((await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) })).status).toBe(401);

      // Missing key on follower: refuses locally with 401 without hopping
      authorityExpectedKey = GATE_KEY;
      delete process.env.HYGIENE_GATE_KEY;
      seen.length = 0;
      expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
      expect((await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) })).status).toBe(401);
      expect(seen).toHaveLength(0);
    } finally {
      authority.stop(true);
    }
  });

  test("item 2: admitHop returns authority_misconfigured (403 on admit and permit) for bad remotes under any key, ENOTFOUND is authority_unknown, and genuine loopback ECONNREFUSED stays authority_unreachable", async () => {
    const origFetch = globalThis.fetch;
    let calls = 0;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls++;
      fetchedUrls.push(String(input));
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    try {
      const badBases = [
        "http://example.com:3456",
        "https://127.0.0.1:3466",
        "http://user:pass@127.0.0.1:3466",
        "http://127.0.0.1:3466/prefix",
        "http://127.0.0.1:3466?q=1",
        "http://127.0.0.1:3466/?",
        "http://127.0.0.1:3466#frag",
        "http://127.0.0.1:3466/#",
        "not-a-url",
      ];
      // Check under HYGIENE_GATE_KEY AND under legacy PROXY_API_KEY (whichever key is in use).
      for (const mode of ["gate", "legacy"] as const) {
        if (mode === "gate") {
          process.env.HYGIENE_GATE_KEY = GATE_KEY;
          delete process.env.PROXY_API_KEY;
        } else {
          delete process.env.HYGIENE_GATE_KEY;
          process.env.PROXY_API_KEY = PROXY_KEY;
        }
        for (const bad of badBases) {
          const res = await admitHop(bad, "/native/v1/capabilities", { method: "GET" });
          expect(res, `${mode}: admitHop must return authority_misconfigured for ${bad}`).toBe("authority_misconfigured");
        }
      }
      expect(calls).toBe(0);

      // Control: valid Arch remote http://127.0.0.1:3466 with and without a trailing slash passes.
      process.env.HYGIENE_GATE_KEY = GATE_KEY;
      delete process.env.PROXY_API_KEY;
      const okNoSlash = await admitHop("http://127.0.0.1:3466", "/native/v1/capabilities", { method: "GET" });
      const okWithSlash = await admitHop("http://127.0.0.1:3466/", "/native/v1/capabilities", { method: "GET" });
      expect(typeof okNoSlash).toBe("object");
      expect(typeof okWithSlash).toBe("object");
      expect(calls).toBe(2);
      expect(fetchedUrls).toEqual([
        "http://127.0.0.1:3466/native/v1/capabilities",
        "http://127.0.0.1:3466/native/v1/capabilities",
      ]);

      // Follower routes: bad HYGIENE_GATE_REMOTE answers 403 on admit AND permit (never authority_unreachable),
      // while capabilities, image, notes, commit, abort, and probe keep their existing unreachable shapes.
      rmSync(process.env.HYGIENE_GATE_DISABLED_FILE!, { force: true });
      process.env.HYGIENE_GATE_MACHINE = "arch";
      process.env.HYGIENE_GATE_REMOTE = "https://127.0.0.1:3466";
      calls = 0;

      const admitRes = await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) });
      expect(admitRes.status).toBe(403);
      const permitRes = await localReq("/native/v1/admit/permit", {
        bearer: GATE_KEY,
        body: JSON.stringify({ kind: "release", thread: T, epoch: 1, members: [{ evalId: `${T}/d1/0` }], shas: [] }),
      });
      expect(permitRes.status).toBe(403);
      const capsRes = await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY });
      expect(capsRes.status).toBe(200);
      expect(await capsRes.json()).toEqual({ plate: 3 });
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      const jpegSha = createHash("sha256").update(jpegBytes).digest("hex");
      const imgRes = await localReq(`/native/v1/admit/image/${jpegSha}`, {
        method: "PUT",
        bearer: GATE_KEY,
        body: jpegBytes,
        contentType: "application/octet-stream",
      });
      expect(imgRes.status).toBe(503);
      const notesRes = await localReq("/native/v1/admit/notes/release", {
        bearer: GATE_KEY,
        body: JSON.stringify({ thread: T, evalId: `${T}/d1/0` }),
      });
      expect(notesRes.status).toBe(503);
      const commitRes = await localReq("/native/v1/admit/permit/commit", {
        bearer: GATE_KEY,
        body: JSON.stringify({ permit: "p-1" }),
      });
      expect(commitRes.status).toBe(503);
      const abortRes = await localReq("/native/v1/admit/permit/abort", {
        bearer: GATE_KEY,
        body: JSON.stringify({ permit: "p-1" }),
      });
      expect(abortRes.status).toBe(503);
      const probeRes = await localReq("/native/v1/admit/probe", { bearer: GATE_KEY, body: JSON.stringify({}) });
      expect(probeRes.status).toBe(200);
      expect(await probeRes.json()).toEqual({ ok: false, reason: "authority_misconfigured" });
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }

    // ENOTFOUND is NOT authority_unreachable (never triggers outage fail-open).
    expect(hopFailure({ code: "ENOTFOUND" })).toBe("authority_unknown");
    expect(hopFailure({ code: "ConnectionRefused" })).toBe("authority_unreachable");
    expect(hopFailure({ code: "ECONNREFUSED" })).toBe("authority_unreachable");

    // Genuine refused connection on a valid local loopback address still returns authority_unreachable
    // at BOTH admit and permit (keeping today's outage rule).
    const probeSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const deadPort = probeSrv.port;
    probeSrv.stop(true);
    process.env.HYGIENE_GATE_REMOTE = `http://127.0.0.1:${deadPort}`;
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    delete process.env.PROXY_API_KEY;
    const outageAdmit = await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) });
    expect(outageAdmit.status).toBe(200);
    expect(await outageAdmit.json()).toEqual({ outcome: "authority_unreachable" });
    const outagePermit = await localReq("/native/v1/admit/permit", {
      bearer: GATE_KEY,
      body: JSON.stringify({ kind: "release", thread: T, epoch: 1, members: [{ evalId: `${T}/d1/0` }], shas: [] }),
    });
    expect(outagePermit.status).toBe(200);
    expect(await outagePermit.json()).toEqual({ ok: false, reason: "authority_unreachable" });
  });
});

describe("proxy child environment isolation and scrubber (F9, F13b, F13e)", () => {
  test("STRIPPED_ENV includes HYGIENE_GATE_KEY", () => {
    expect(STRIPPED_ENV).toContain("HYGIENE_GATE_KEY");
    expect(STRIPPED_ENV).toContain("NATIVE_ENGINE_KEY");
  });

  test("F13e: Claude worker child launched by /v1/responses does not inherit HYGIENE_GATE_KEY", async () => {
    if (existsSync(envCaptureFile)) rmSync(envCaptureFile);
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.NATIVE_ENGINE_KEY = "fixture-native-engine-key";
    const res = await localReq("/v1/responses", {
      body: JSON.stringify({ model: "sonnet", instructions: "env-isolation-check", input: "hello" }),
    });
    expect(res.status).toBe(200);
    const lines = readFileSync(envCaptureFile, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.every((l) => l === "CLEAN")).toBe(true);
  });

  test("F13b: codexRunner does not pass HYGIENE_GATE_KEY to CODEX_BIN", async () => {
    if (existsSync(codexCaptureFile)) rmSync(codexCaptureFile);
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.NATIVE_ENGINE_KEY = "fixture-native-engine-key";
    const session = codexRunner("gpt-6.2")("test-thread");
    const result = await session.ask([{ type: "text", text: "summarize this" }]);
    expect(result.trim()).toBe("summary-ok");
    const lines = readFileSync(codexCaptureFile, "utf8").trim().split("\n");
    expect(lines).toEqual(["CLEAN"]);
  });

  test("F9: defaultSecretFiles includes ~/.config/hygiene-gate/key.env and scrubber redacts bare 64-hex and HYGIENE_GATE_KEY= across transcript, command output, logs, and errors", () => {
    const defaults = defaultSecretFiles({ ...process.env, SECRET_SCRUB_FILES: undefined } as any);
    expect(defaults).toContain(join(homedir(), ".config/hygiene-gate/key.env"));

    const keyDir = join(root, "scrub-key-dir");
    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const keyFile = join(keyDir, "key.env");
    const fakeHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const envLine = `HYGIENE_GATE_KEY=${fakeHex}`;
    writeFileSync(keyFile, `${envLine}\n`, { mode: 0o600 });
    const scrubber = createScrubber({ files: [keyFile] });

    // 1. Transcript text, command output, log lines, and error text (bare 64-hex and HYGIENE_GATE_KEY=<value>)
    for (const [label, sample] of [
      ["transcript bare", `User pasted key ${fakeHex} in chat`],
      ["transcript env line", `User pasted ${envLine} in chat`],
      ["command output bare", `$ cat key.env\n${fakeHex}\n`],
      ["command output env line", `$ env\n${envLine}\n`],
      ["log line bare", `2026-12-11T09:00:00Z WARN bearer ${fakeHex}`],
      ["log line env line", `2026-12-11T09:00:00Z WARN ${envLine}`],
      ["error text bare", `Error: auth failed with token ${fakeHex}`],
      ["error text env line", `Error: bad env ${envLine}`],
    ] as const) {
      const redacted = scrubber.scrub(sample);
      expect(redacted, label).not.toContain(fakeHex);
      expect(redacted, label).toContain("[REDACTED:");
    }

    // 2. Model-bound Responses request (transcript + function_call_output + instructions)
    const scrubbedReq = scrubber.scrubRequest({
      model: "sonnet",
      instructions: `sys log ${envLine}`,
      input: [
        { role: "user", content: `transcript ${fakeHex}` },
        { type: "function_call_output", call_id: "c1", output: `stdout: ${envLine}\nstderr: Error ${fakeHex}` },
      ],
    });
    const serialized = JSON.stringify(scrubbedReq);
    expect(serialized).not.toContain(fakeHex);
    expect(serialized).toContain("[REDACTED:");

    // 3. Ordinary text containing *gate_key* substrings must remain byte-identical to 570bf294
    //    (both via scrub() and scrubRequest(), whether key.env is loaded or not).
    const ordinaryLines = [
      "surrogate_key = md5(concat_ws('|', a, b))",
      'feature_gate_key: "new_checkout_v2"',
      "aggregate_key=user_id_2024_q1",
      "aggregate_keyboard_layout: international-v2",
    ];
    for (const active of [scrubber, createScrubber({ files: [] })]) {
      for (const line of ordinaryLines) {
        expect(active.scrub(line), line).toBe(line);
      }
      const req = {
        model: "sonnet",
        instructions: ordinaryLines.join("\n"),
        input: [
          { role: "user", content: ordinaryLines[0] },
          { type: "function_call_output", call_id: "c2", output: ordinaryLines.join("\n") },
        ],
      };
      expect(active.scrubRequest(req)).toEqual(req);
    }
  });
});
