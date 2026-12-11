/**
 * agy-gate-route-key: dedicated HYGIENE_GATE_KEY for /native/v1/capabilities and /native/v1/admit* only.
 *
 * Proves:
 * - Ordinary model requests (/v1/responses, /v1/models) behave the same with HYGIENE_GATE_KEY set and unset.
 * - Gate routes refuse missing, wrong, empty, and whitespace keys, and accept the right HYGIENE_GATE_KEY.
 * - Both-variables-set precedence: HYGIENE_GATE_KEY takes precedence for gate routes; empty fails closed;
 *   unset HYGIENE_GATE_KEY falls back to PROXY_API_KEY.
 * - The right HYGIENE_GATE_KEY opens no other protected route.
 * - Arch follower hop to Forge works with matching keys, fails closed on missing/different keys,
 *   and non-admit follower hops do not send HYGIENE_GATE_KEY.
 * - Proxy child processes (Claude workers, etc.) do not inherit HYGIENE_GATE_KEY.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";
import { STRIPPED_ENV } from "../src/claude-env";
import { setAuthenticator } from "../src/hygiene-api";
import { resetGateCache } from "../src/hygiene-gate";
import { fetchRemoteState, passThrough, remoteGateRequest } from "../src/hygiene-remote";
import { closePlateActivityDb } from "../src/plate-activity";
import { flushUsage } from "../src/usage";

const GATE_KEY = "gate-route-fixture-key-0123456789abcdef0123456789abcdef";
const OTHER_GATE_KEY = "different-gate-fixture-key-fedcba9876543210fedcba9876543210";
const PROXY_KEY = "proxy-api-fixture-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const T = "01a10494-b499-7af3-986b-3c30d8c94b91";
const ENGINE = "0c0ffee0-0000-7000-8000-000000000001";

const ENV_KEYS = [
  "HYGIENE_GATE_KEY",
  "PROXY_API_KEY",
  "PROXY_NATIVE_ENGINE",
  "HYGIENE_GATE_REMOTE",
  "HYGIENE_GATE_MACHINE",
  "HYGIENE_GATE_STATE",
  "HYGIENE_GATE_DISABLED_FILE",
  "PROXY_STATE_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_BIN",
  "PLATE_ACTIVITY_CONFIG",
  "PORT",
] as const;

const saved: Record<string, string | undefined> = {};
let root = "";
let run = 0;
let mockClaude = "";
let envCaptureFile = "";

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
if [ "\${HYGIENE_GATE_KEY+set}" = "set" ]; then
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
  process.env.HYGIENE_GATE_MACHINE = "forge";
  process.env.PROXY_STATE_DIR = dir;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude-config");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  process.env.CLAUDE_BIN = mockClaude;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE, "1");
  process.env.PLATE_ACTIVITY_CONFIG = join(dir, "no-plate.json");
  delete process.env.PORT;
  closeIdleWorkers();
  closePlateActivityDb();
  resetGateCache();
});

afterEach(() => {
  closeIdleWorkers();
  closePlateActivityDb();
  resetGateCache();
});

describe("ordinary model requests with HYGIENE_GATE_KEY", () => {
  test("/v1/models and /v1/responses behave identically with HYGIENE_GATE_KEY set and unset (PROXY_API_KEY unset)", async () => {
    // 1. Unset
    const modelsUnset = await localReq("/v1/models", { method: "GET" });
    expect(modelsUnset.status).toBe(200);
    const modelsUnsetJson = await modelsUnset.json();

    const respUnset = await localReq("/v1/responses", {
      body: JSON.stringify({ model: "sonnet", instructions: "ordinary-unset", input: "hi" }),
    });
    expect(respUnset.status).toBe(200);
    const respUnsetJson = (await respUnset.json()) as any;
    expect(respUnsetJson.output_text ?? respUnsetJson.output?.[0]?.content?.[0]?.text).toBe("mock-claude-ok");

    // 2. HYGIENE_GATE_KEY set, PROXY_API_KEY still unset: no auth header still works identically
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    const modelsSet = await localReq("/v1/models", { method: "GET" });
    expect(modelsSet.status).toBe(200);
    expect(await modelsSet.json()).toEqual(modelsUnsetJson);

    const respSet = await localReq("/v1/responses", {
      body: JSON.stringify({ model: "sonnet", instructions: "ordinary-set", input: "hi" }),
    });
    expect(respSet.status).toBe(200);
    const respSetJson = (await respSet.json()) as any;
    expect(respSetJson.output_text ?? respSetJson.output?.[0]?.content?.[0]?.text).toBe("mock-claude-ok");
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
    // 1. Both non-empty: HYGIENE_GATE_KEY wins exclusively on gate routes
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.PROXY_API_KEY = PROXY_KEY;
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).status).toBe(200);
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(401);
    expect((await localReq("/native/v1/admit", { body: JSON.stringify(admitBody()), bearer: PROXY_KEY })).status).toBe(401);

    // 2. HYGIENE_GATE_KEY present but empty/whitespace: fails closed, never falls back to PROXY_API_KEY
    process.env.HYGIENE_GATE_KEY = "";
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(401);
    expect((await localReq("/native/v1/capabilities", { method: "GET", rawAuth: "Bearer " })).status).toBe(401);

    // 3. HYGIENE_GATE_KEY unset: falls back to PROXY_API_KEY (existing behavior unchanged)
    delete process.env.HYGIENE_GATE_KEY;
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: PROXY_KEY })).status).toBe(200);
    expect((await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
  });
});

describe("HYGIENE_GATE_KEY opens no other protected route", () => {
  test("refused on native engine turns, pins, agent-names, ASK, native-gate/delivery, Cairn API, and other hygiene routes", async () => {
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    process.env.PROXY_NATIVE_ENGINE = "1";

    // Native engine routes (PROXY_API_KEY unset)
    for (const [path, body] of [
      ["/native/v1/chats/select", { thread: T, model: "claude-sonnet-5-5", optIn: false }],
      ["/native/v1/scrub", { result: "ok" }],
      ["/native/v1/turns/prepare", { thread: T, dispatch: "d1", request: {} }],
      ["/native/v1/turns/finish", { thread: T, dispatch: "d1" }],
    ] as const) {
      expect((await localReq(path, { bearer: GATE_KEY, body: JSON.stringify(body) })).status, `${path} unset PROXY_API_KEY`).toBe(401);
    }

    // Pins and agent-names writes
    expect((await localReq("/pins", { bearer: GATE_KEY, body: JSON.stringify({ pins: [] }) })).status).toBe(401);
    expect((await localReq("/agent-names", { bearer: GATE_KEY, body: JSON.stringify({ threadId: T, name: "Foo" }) })).status).toBe(401);

    // ASK admin and native hygiene authority routes require PROXY_API_KEY (403 when unset)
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

    // Cairn hygiene API
    expect((await localReq("/hygiene/api/v1/status", { method: "GET", bearer: GATE_KEY })).status).toBe(401);

    // With PROXY_API_KEY set to a different key, HYGIENE_GATE_KEY still opens none of the protected routes
    process.env.PROXY_API_KEY = PROXY_KEY;
    expect((await localReq("/native/v1/chats/select", { bearer: GATE_KEY, body: JSON.stringify({ thread: T, model: "claude-sonnet-5-5", optIn: false }) })).status).toBe(401);
    expect((await localReq("/hygiene/asks/v1/pending", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
    expect((await localReq("/hygiene/state", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
    expect((await localReq("/hygiene/gate", { bearer: GATE_KEY, body: JSON.stringify({ model: "sonnet", input: "hi" }) })).status).toBe(401);
    expect((await localReq("/accounts", { method: "GET", bearer: GATE_KEY })).status).toBe(401);
  });
});

describe("Arch follower hop to Forge with HYGIENE_GATE_KEY", () => {
  test("works with matching keys and fails closed with missing or different authority/follower keys", async () => {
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
            return Response.json({ admit: 4, permit: 3, probe: 1, journal: 3, notes: 4, plate: 3, dthreadRelayThread: null });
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
        // Non-admit routes: record headers and answer 200
        return Response.json({ action: "forward", version: 1, images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, delay: { count: 0, until: null, day: null, history: [] }, debts: [], notes: [] });
      },
    });

    try {
      // Remove the local kill switch so the follower actually hops /native/v1/admit to the authority.
      rmSync(process.env.HYGIENE_GATE_DISABLED_FILE!, { force: true });
      process.env.HYGIENE_GATE_MACHINE = "arch";
      process.env.HYGIENE_GATE_REMOTE = authority.url.href;
      process.env.HYGIENE_GATE_KEY = GATE_KEY;
      delete process.env.PROXY_API_KEY;

      // 1. Matching keys: capabilities + admit + image + notes + permit + probe all succeed
      const capsOk = await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY });
      expect(capsOk.status).toBe(200);
      expect(await capsOk.json()).toMatchObject({ admit: 4, permit: 3, probe: 1, journal: 3, notes: 4, plate: 3 });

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

      // 2. Non-admit follower hops must NOT send HYGIENE_GATE_KEY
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

      // 3. Different key on authority: fail closed
      authorityExpectedKey = OTHER_GATE_KEY;
      const capsDiff = await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY });
      expect(capsDiff.status).toBe(200);
      expect(await capsDiff.json()).toEqual({ plate: 3 }); // authority capabilities omitted -> daemon refuses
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

      // 4. Missing key on authority: fail closed
      authorityExpectedKey = undefined;
      expect(await (await localReq("/native/v1/capabilities", { method: "GET", bearer: GATE_KEY })).json()).toEqual({ plate: 3 });
      expect((await localReq("/native/v1/admit", { bearer: GATE_KEY, body: JSON.stringify(admitBody()) })).status).toBe(401);

      // 5. Missing key on follower: refuses locally with 401 without hopping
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
});

describe("proxy child environment isolation", () => {
  test("STRIPPED_ENV includes HYGIENE_GATE_KEY and Claude worker child does not inherit it", async () => {
    expect(STRIPPED_ENV).toContain("HYGIENE_GATE_KEY");
    if (existsSync(envCaptureFile)) rmSync(envCaptureFile);
    process.env.HYGIENE_GATE_KEY = GATE_KEY;
    const res = await localReq("/v1/responses", {
      body: JSON.stringify({ model: "sonnet", instructions: "env-isolation-check", input: "hello" }),
    });
    expect(res.status).toBe(200);
    const lines = readFileSync(envCaptureFile, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.every((l) => l === "CLEAN")).toBe(true);
  });
});
