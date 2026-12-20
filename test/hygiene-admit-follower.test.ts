/**
 * dhg3 M3: the typed follower hop and the capabilities route (design-r5 §15.1, §15.2, §4.9).
 * Rows O-10 (proxy) and X-2, plus the hop's pass-through, loop and plate-locality checks.
 * This process is the follower (Arch); a Bun.serve fake is the authority (Forge).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAdmitRoute, imageDir } from "../src/hygiene-admit";
import { resetGateCache } from "../src/hygiene-gate";
import { closePlateActivityDb } from "../src/plate-activity";

const T = "01a10494-b499-7af3-986b-3c30d8c94b91";
const KEY = "follower-test-key";
const ENV = ["HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "PROXY_STATE_DIR", "PROXY_API_KEY", "HYGIENE_GATE_REMOTE", "HYGIENE_GATE_MACHINE", "PLATE_ACTIVITY_CONFIG", "PROXY_NATIVE_ENGINE"];
const saved: Record<string, string | undefined> = {};

type Seen = { method: string; path: string; headers: Headers; body: Uint8Array };
let seen: Seen[] = [];
let answer: (seen: Seen) => Response = () => Response.json({ error: "unset" }, { status: 599 });
let authority: ReturnType<typeof Bun.serve>;
let resetter: Bun.TCPSocketListener<undefined>;
let root = "";
let run = 0;

const decision = { outcome: "decision", action: "respond", held: false, text: "Shower first.", gate: { armed: true, clearUntilMs: null, authorityNowMs: 1 }, parts: [], notes: [] };
const body = (dispatch: string, over: Record<string, unknown> = {}) => ({
  thread: T,
  engineThread: "0c0ffee0-0000-7000-8000-000000000001",
  dispatch,
  generation: 0,
  epoch: 1,
  origin: { client: "window", kind: "typed" },
  human: { text: "hi", images: [] },
  reconcile: [],
  ...over,
});
const call = (path: string, init: { method?: string; body?: BodyInit; type?: string; hop?: boolean; auth?: boolean } = {}) =>
  handleAdmitRoute(
    new Request(`http://127.0.0.1:3456${path}`, {
      method: init.method ?? "POST",
      headers: {
        ...(init.method === "GET" ? {} : { "content-type": init.type ?? "application/json" }),
        ...(init.auth === false ? {} : { authorization: `Bearer ${KEY}` }),
        ...(init.hop ? { "x-hygiene-gate-hop": "1" } : {}),
      },
      body: init.body,
    }),
    new URL(`http://127.0.0.1:3456${path}`),
    "127.0.0.1",
  ) as Promise<Response>;
const json = (path: string, payload: unknown) => call(path, { body: JSON.stringify(payload) });
const permit = { kind: "release", thread: T, epoch: 1, members: [{ evalId: `${T}/d1/0` }], shas: [] };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "admit-follower-"));
  for (const key of ENV) saved[key] = process.env[key];
  authority = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const s = { method: request.method, path: new URL(request.url).pathname, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) };
      seen.push(s);
      return answer(s);
    },
  });
  // Accepts, reads the request, then drops the connection: a reset after sending.
  resetter = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.end(); } } });
});
afterAll(() => {
  authority.stop(true);
  resetter.stop(true);
  closePlateActivityDb();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  const dir = join(root, `case-${run++}`);
  mkdirSync(dir, { recursive: true });
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.PROXY_API_KEY = KEY;
  process.env.HYGIENE_GATE_MACHINE = "arch";
  process.env.HYGIENE_GATE_REMOTE = authority.url.href;
  process.env.PLATE_ACTIVITY_CONFIG = join(root, "no-plate.json");
  delete process.env.PROXY_NATIVE_ENGINE;
  closePlateActivityDb();
  resetGateCache();
  seen = [];
  answer = () => Response.json(decision);
});

describe("admit through the follower (§15.2)", () => {
  test("the body hops to the authority with the bearer and the hop mark; its answer passes through", async () => {
    const reply = await json("/native/v1/admit", body("d1"));
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual(decision);
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe("/native/v1/admit");
    expect(seen[0].headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(seen[0].headers.get("x-hygiene-gate-hop")).toBe("1");
    expect(seen[0].headers.get("x-hygiene-gate-machine")).toBe("arch");
    expect(JSON.parse(new TextDecoder().decode(seen[0].body))).toMatchObject({ thread: T, dispatch: "d1", human: { text: "hi" } });
  });
  test("the follower forwards a silent photo verdict without adding a card", async () => {
    const sha256 = "a".repeat(64);
    const parts = [{ part: 0, sha256, kind: "original", credit: { result: "rejected" } }];
    answer = () => Response.json({ ...decision, action: "forward", text: undefined, parts });
    const reply = await json("/native/v1/admit", body("d1", { human: { text: "", images: [{ part: 0, sha256 }] } }));
    expect((await reply.json()).parts).toEqual(parts);
  });

  test("a forwarded answer gets this machine's plate; plate never hops", async () => {
    const file = join(process.env.PROXY_STATE_DIR!, "plate.json");
    writeFileSync(file, JSON.stringify({ threads: [T], plateUrl: "http://127.0.0.1:9" }));
    process.env.PLATE_ACTIVITY_CONFIG = file;
    answer = () => Response.json({ ...decision, action: "forward", text: undefined });
    expect(await (await json("/native/v1/admit", body("d1"))).json()).toMatchObject({ action: "forward", plate: null });
    expect(seen.map((s) => s.path)).toEqual(["/native/v1/admit"]);
    const commit = await json("/native/v1/admit/plate/commit", { thread: T, evalId: `${T}/d1/0` });
    expect(await commit.json()).toEqual({ status: "committed" });
    expect(seen).toHaveLength(1);
  });
  test("A2 on the follower: its own kill switch forwards without a hop", async () => {
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    const sha = "a".repeat(64);
    const reply = await (await json("/native/v1/admit", body("d1", { human: { text: "", images: [{ part: 1, sha256: sha }] } }))).json();
    expect(reply).toMatchObject({ action: "forward", parts: [{ part: 1, sha256: sha, kind: "original" }] });
    expect(seen).toHaveLength(0);
  });
  test("a refused admission and an ambiguous 500 keep their status", async () => {
    answer = () => Response.json({ outcome: "admission_refused", reason: "image_missing" }, { status: 422 });
    const refused = await json("/native/v1/admit", body("d1"));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ outcome: "admission_refused", reason: "image_missing" });
    answer = () => Response.json({ error: "Admission outcome unknown" }, { status: 500 });
    expect((await json("/native/v1/admit", body("d2"))).status).toBe(500);
  });
  // M3 r2 (Copernicus M3): design A-4 classes by status (401/403/404/405 capability lost, 429 retry).
  for (const status of [401, 403, 404, 405, 429])
    test(`an authority ${status} keeps its status and body through the follower`, async () => {
      answer = () => Response.json({ error: `authority ${status}` }, { status, headers: status === 429 ? { "retry-after": "7" } : {} });
      const got = await json("/native/v1/admit", body(`s${status}`));
      expect({ status: got.status, body: await got.json(), retryAfter: got.headers.get("retry-after") }).toEqual({ status, body: { error: `authority ${status}` }, retryAfter: status === 429 ? "7" : null });
    });
  test("positive control: an authority 502 is still the follower's 503", async () => {
    answer = () => new Response("bad gateway", { status: 502 });
    expect((await json("/native/v1/admit", body("s502"))).status).toBe(503);
  });
  test("an image hops as bytes; the follower keeps nothing", async () => {
    const bytes = Buffer.from("\xff\xd8\xffphoto", "latin1");
    const sha = createHash("sha256").update(bytes).digest("hex");
    answer = () => Response.json({ ok: true });
    const reply = await call(`/native/v1/admit/image/${sha}`, { method: "PUT", body: bytes, type: "application/octet-stream" });
    expect(reply.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: "PUT", path: `/native/v1/admit/image/${sha}` });
    expect(seen[0].headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(seen[0].body).equals(bytes)).toBe(true);
    expect(existsSync(imageDir()) ? readdirSync(imageDir()) : []).toEqual([]);
  });
  test("permit, probe, notes and delivered hop; an answered permit passes through unchanged", async () => {
    const busy = { ok: false, reason: "busy", retryAtMs: 42 };
    answer = (s) => (s.path === "/native/v1/admit/permit" ? Response.json(busy) : Response.json({ ok: true, notes: 0 }));
    expect(await (await json("/native/v1/admit/permit", permit)).json()).toEqual(busy);
    await json("/native/v1/admit/permit/commit", { permit: "p1" });
    await json("/native/v1/admit/permit/abort", { permit: "p1" });
    await json("/native/v1/admit/probe", {});
    await json("/native/v1/admit/notes/release", { thread: T, evalId: `${T}/d1/0` });
    await json("/native/v1/admit/delivered", { thread: T, evalId: `${T}/d1/0` });
    expect(seen.map((s) => s.path)).toEqual([
      "/native/v1/admit/permit",
      "/native/v1/admit/permit/commit",
      "/native/v1/admit/permit/abort",
      "/native/v1/admit/probe",
      "/native/v1/admit/notes/release",
      "/native/v1/admit/delivered",
    ]);
  });
  test("a request that already hopped is a loop: 508, nothing sent on", async () => {
    const reply = await call("/native/v1/admit", { body: JSON.stringify(body("d1")), hop: true });
    expect(reply.status).toBe(508);
    expect(seen).toHaveLength(0);
  });
});

describe("O-10: typed transport failures (T-L5)", () => {
  test("connect refused → authority_unreachable, on admit, permit and probe", async () => {
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:9";
    expect(await (await json("/native/v1/admit", body("d1"))).json()).toEqual({ outcome: "authority_unreachable" });
    expect(await (await json("/native/v1/admit/permit", permit)).json()).toEqual({ ok: false, reason: "authority_unreachable" });
    expect(await (await json("/native/v1/admit/probe", {})).json()).toEqual({ ok: false, reason: "authority_unreachable" });
    const notes = await json("/native/v1/admit/notes/release", { thread: T, evalId: `${T}/d1/0` });
    expect(notes.status).toBe(503);
    expect(await notes.json()).toMatchObject({ reason: "authority_unreachable" });
  });
  test("a reset after sending → authority_unknown (backoff, never the outage rule)", async () => {
    process.env.HYGIENE_GATE_REMOTE = `http://127.0.0.1:${resetter.port}`;
    expect(await (await json("/native/v1/admit/permit", permit)).json()).toEqual({ ok: false, reason: "authority_unknown" });
    expect(await (await json("/native/v1/admit", body("d1"))).json()).toEqual({ outcome: "authority_unknown" });
  });
  test("an unreadable answer → authority_unknown", async () => {
    answer = () => new Response("not json", { status: 200 });
    expect(await (await json("/native/v1/admit", body("d1"))).json()).toEqual({ outcome: "authority_unknown" });
  });
});

describe("capabilities (§15.1)", () => {
  const caps = { admit: 4, permit: 3, probe: 1, journal: 3, notes: 4, dthreadRelayThread: "relay-on-forge" };
  test("the authority answers every field at its version", async () => {
    delete process.env.HYGIENE_GATE_REMOTE;
    const reply = await call("/native/v1/capabilities", { method: "GET" });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ admit: 4, permit: 3, probe: 1, journal: 3, notes: 4, plate: 3, dthreadRelayThread: expect.any(String) });
  });
  test("a follower takes the gate fields through the hop and answers plate itself", async () => {
    answer = () => Response.json({ ...caps, plate: 1 });
    expect(await (await call("/native/v1/capabilities", { method: "GET" })).json()).toEqual({ ...caps, plate: 3 });
    expect(seen[0].path).toBe("/native/v1/capabilities");
  });
  test("authority down: only plate, so the daemon cannot enable", async () => {
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:9";
    expect(await (await call("/native/v1/capabilities", { method: "GET" })).json()).toEqual({ plate: 3 });
  });
  test("capabilities need the bearer", async () => {
    expect((await call("/native/v1/capabilities", { method: "GET", auth: false })).status).toBe(401);
  });
});

describe("X-2: native turns untouched", () => {
  test("admits create no native-turns store and /native/v1/turns is not an admit route", async () => {
    await json("/native/v1/admit", body("d1"));
    expect(existsSync(join(process.env.PROXY_STATE_DIR!, "native-turns.sqlite"))).toBe(false);
    expect(await call("/native/v1/turns/prepare", { body: "{}" })).toBeNull();
  });
});
