/**
 * dhg3 M3: plate on the admit path (design-r5 §11). Rows PL-1 … PL-5.
 * The block is owned by one admission (evalId), kept as evidence when ownership
 * expires, committed through a typed call that throws on a storage error, and
 * capped at 3 renders per range. Codex's plate path stays as it was (X-1).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAdmitRoute } from "../src/hygiene-admit";
import {
  closePlateActivityDb,
  commitAdmitPlate,
  commitPlateActivity,
  plateDbForTests,
  preparePlateActivity,
  releaseAdmitPlate,
  renderAdmitPlate,
  type HygieneSource,
} from "../src/plate-activity";
import type { PlateActivityConfig, PlateEvent } from "../src/plate-activity.mjs";
import type { ResponsesRequest } from "../src/types";

const THREAD = "01a10494-b499-7af3-986b-3c30d8c94b91";
const KEY = "plate-admit-test-key";
const HOUR = 3_600_000;
const START = Date.parse("2026-10-08T12:00:00.000Z");

let root = "";
let run = 0;
let events: PlateEvent[] = [];
let nextId = 1;
let plate: ReturnType<typeof Bun.serve>;
let config: PlateActivityConfig;
let clock = START;
const saved: Record<string, string | undefined> = {};
const ENV = ["PROXY_STATE_DIR", "PROXY_API_KEY", "HYGIENE_GATE_REMOTE"];
const noGate: HygieneSource = () => [];

const event = (detail: string) => {
  const e: PlateEvent = { id: nextId++, at: new Date(clock).toISOString(), actor: "alex", action: "done", key: `k${nextId}`, detail };
  events.push(e);
  return e;
};
const evalId = (dispatch: string, generation = 0) => `${THREAD}/${dispatch}/${generation}`;
const render = (dispatch: string, generation = 0, previous?: string) =>
  renderAdmitPlate({ thread: THREAD, dispatch, evalId: evalId(dispatch, generation), ...(previous ? { previous } : {}) }, config, noGate);
const advance = (ms: number) => {
  clock += ms;
  setSystemTime(new Date(clock));
};
type Row = { message_key: string; status: string; owner: string; renders: number; through_id: number; block: string | null };
const row = (dispatch: string) =>
  plateDbForTests().query<Row, [string, string]>("SELECT * FROM blocks WHERE thread_id = ? AND message_key = ?").get(THREAD, `cm:${dispatch}`);
const cursor = () => plateDbForTests().query<{ event_id: number }, [string]>("SELECT event_id FROM cursors WHERE thread_id = ?").get(THREAD)?.event_id;
const route = (path: string, payload: unknown, auth = true) =>
  handleAdmitRoute(
    new Request(`http://localhost:3456${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${KEY}` } : {}) },
      body: JSON.stringify(payload),
    }),
    new URL(`http://localhost:3456${path}`),
    "127.0.0.1",
  );

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "plate-admit-"));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.PROXY_API_KEY = KEY;
  delete process.env.HYGIENE_GATE_REMOTE;
  plate = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const since = Number(new URL(request.url).searchParams.get("since") ?? 0);
      return Response.json(events.filter((e) => e.id > since).slice(-100));
    },
  });
});
afterAll(() => {
  setSystemTime();
  plate.stop(true);
  closePlateActivityDb();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});
beforeEach(async () => {
  closePlateActivityDb();
  process.env.PROXY_STATE_DIR = join(root, `state-${run++}`);
  delete process.env.HYGIENE_GATE_REMOTE;
  events = [];
  nextId = 1;
  clock = START;
  setSystemTime(new Date(clock));
  config = { threads: new Set([THREAD]), plateUrl: plate.url.href, timeZone: "America/Vancouver" };
  // The thread's first message starts the cursor at now (today's rule); events after it are news.
  expect(await render("d0")).toBeNull();
  expect(await commitAdmitPlate(THREAD, evalId("d0"))).toBe("committed");
  event("Grab the parcel");
  event("Pay rent");
});

describe("PL rows: plate on the admit path (§11)", () => {
  test("out of scope: a thread not in the config gets no plate field", async () => {
    config = { ...config, threads: new Set(["other"]) };
    expect(await render("d1")).toBeUndefined();
  });

  test("PL-1: two admissions before either commits → one block, the second pins null", async () => {
    const first = await render("d1");
    expect(first).toContain("Grab the parcel");
    expect(await render("d2")).toBeNull();
    expect(row("d1")).toMatchObject({ status: "reserved", owner: evalId("d1"), renders: 1 });
    // A retry and the next generation carry the same bytes; a move is not a render.
    expect(await render("d1")).toBe(first);
    expect(await render("d1", 1, evalId("d1"))).toBe(first);
    expect(row("d1")).toMatchObject({ owner: evalId("d1", 1), renders: 1 });
  });
  test("PL-1 positive control: Codex's plate on a newer message leaves the cm: row alone", async () => {
    expect(await render("d1")).toContain("Pay rent");
    const codex: ResponsesRequest = { model: "opus", prompt_cache_key: THREAD, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] };
    const prepared = await preparePlateActivity(codex, config, noGate);
    prepared.commit();
    expect(row("d1")).toMatchObject({ status: "reserved" });
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("committed");
  });

  test("PL-2: Landed, commit delayed past expiry, a competing render → one repeat, the row kept, cursor advanced", async () => {
    const first = await render("d1");
    advance(HOUR + 60_000);
    // d1's ownership expired: d2 renders the same range again (one repeat).
    expect(await render("d2")).toContain("Grab the parcel");
    expect(row("d1")).toMatchObject({ status: "expired", block: first });
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("committed");
    expect(row("d1")).toMatchObject({ status: "committed" });
    expect(cursor()).toBe(2);
    expect(await commitAdmitPlate(THREAD, evalId("d2"))).toBe("committed");
    event("Call mum");
    const next = await render("d3");
    expect(next).toContain("Call mum");
    expect(next).not.toContain("Grab the parcel");
  });
  test("PL-2 positive control: a normal commit, then no repeat", async () => {
    expect(await render("d1")).toContain("Grab the parcel");
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("committed");
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("already");
    expect(await render("d2")).toBeNull();
  });

  test("PL-3: a storage error during the commit → 503, the outbox retries, then it commits", async () => {
    await render("d1");
    plateDbForTests().exec("PRAGMA query_only = ON");
    expect(() => commitAdmitPlate(THREAD, evalId("d1"))).toThrow();
    const failed = await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: evalId("d1") });
    expect(failed!.status).toBe(503);
    // Codex's commit keeps its swallow-and-return.
    expect(() => commitPlateActivity(THREAD, "cm:d1")).not.toThrow();
    plateDbForTests().exec("PRAGMA query_only = OFF");
    const retried = await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: evalId("d1") });
    expect(retried!.status).toBe(200);
    expect(await retried!.json()).toEqual({ status: "committed" });
    expect(cursor()).toBe(2);
  });
  test("PL-3 positive control: no error → 200 committed", async () => {
    await render("d1");
    const answer = await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: evalId("d1") });
    expect(answer!.status).toBe(200);
    expect(await answer!.json()).toEqual({ status: "committed" });
  });

  test("PL-4: on a follower (Arch), plate renders and commits locally, never hopped", async () => {
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:9";
    expect(await render("d1")).toContain("Grab the parcel");
    const answer = await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: evalId("d1") });
    expect(answer!.status).toBe(200);
    expect(await answer!.json()).toEqual({ status: "committed" });
    expect(cursor()).toBe(2);
  });

  test("PL-5: a range rendered 3 times → expired_cap, cursor advanced, no fourth render", async () => {
    expect(await render("d1")).toContain("Grab the parcel");
    advance(HOUR + 60_000);
    expect(await render("d2")).toContain("Grab the parcel");
    advance(HOUR + 60_000);
    expect(await render("d3")).toContain("Grab the parcel");
    expect([row("d1")!.renders, row("d2")!.renders, row("d3")!.renders]).toEqual([1, 2, 3]);
    advance(HOUR + 60_000);
    expect(await render("d4")).toBeNull();
    expect(row("d3")).toMatchObject({ status: "expired_cap" });
    expect(cursor()).toBe(2);
    // Every earlier row is still there as evidence.
    expect(row("d1")).toMatchObject({ status: "expired" });
  });
  test("PL-5 positive control: a commit after one render → committed", async () => {
    await render("d1");
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("committed");
    expect(row("d1")).toMatchObject({ status: "committed", renders: 1 });
  });

  test("release on proved non-delivery: only the current owner; the range is free again", async () => {
    const first = await render("d1");
    await render("d1", 1, evalId("d1"));
    // A late gen-0 release finds no owner.
    expect(releaseAdmitPlate(THREAD, evalId("d1"))).toBe("already");
    expect(row("d1")).toMatchObject({ status: "reserved" });
    expect(releaseAdmitPlate(THREAD, evalId("d1", 1))).toBe("released");
    expect(row("d1")).toMatchObject({ status: "released", block: first });
    expect(await render("d2")).toContain("Grab the parcel");
    expect(await commitAdmitPlate(THREAD, evalId("d1"))).toBe("released");
    expect(releaseAdmitPlate(THREAD, evalId("d2"))).toBe("released");
  });
  test("a committed block is never released", async () => {
    await render("d1");
    await commitAdmitPlate(THREAD, evalId("d1"));
    expect(releaseAdmitPlate(THREAD, evalId("d1"))).toBe("committed");
  });
  test("M3 r2 (Copernicus M2): a late gen-0 retry between gen 1's reservation and gen 0's release reads its bytes but keeps gen 1 the owner", async () => {
    const first = await render("d1");
    await render("d1", 1, evalId("d1"));
    // The stale render: a cached gen-0 forward is rendered again after gen 1 reserved.
    expect(await render("d1")).toBe(first);
    expect(row("d1")).toMatchObject({ status: "reserved", owner: evalId("d1", 1) });
    expect(releaseAdmitPlate(THREAD, evalId("d1"))).toBe("already");
    expect(row("d1")).toMatchObject({ status: "reserved" });
    expect(await commitAdmitPlate(THREAD, evalId("d1", 1))).toBe("committed");
  });
  test("M3 r2 positive control: a successor without `previous` (a higher generation) still takes the row", async () => {
    await render("d1");
    await render("d1", 2);
    expect(row("d1")).toMatchObject({ owner: evalId("d1", 2) });
  });

  test("the plate routes check the bearer and the body", async () => {
    expect((await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: evalId("d1") }, false))!.status).toBe(401);
    expect((await route("/native/v1/admit/plate/release", { thread: THREAD }))!.status).toBe(400);
    // The evalId must name this thread and a dispatch.
    expect((await route("/native/v1/admit/plate/commit", { thread: THREAD, evalId: "other/d1/0" }))!.status).toBe(400);
    const released = await route("/native/v1/admit/plate/release", { thread: THREAD, evalId: evalId("d9") });
    expect(await released!.json()).toEqual({ status: "already" });
  });
});
