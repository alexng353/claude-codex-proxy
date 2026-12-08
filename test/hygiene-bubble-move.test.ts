/**
 * Bubble's hygiene_move (Alex, Dec 8 13:03 via Bubble: "You should have the capabilities to
 * move it for me"). The tool reaches the local route POST /hygiene/move, which makes the same
 * move as Cairn's POST /hygiene/api/v1/move and a typed LATER: one parser (parseMoveBody), one
 * core (moveRequest), one counter per item whoever moved, and the same move debt. Only Bubble,
 * and only while the gate is clear: a photo that locks, or an open BYPASS, is Alex's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { addDays, zonedTime } from "../src/hygiene";
import { setAuthenticator } from "../src/hygiene-api";
import { flushWakes, gateRequest, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import { callHygieneTool, HYGIENE_TOOLS, ROUTES, setHygieneFetcher } from "../src/hygiene-mcp";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";
import { BUBBLE_ENGINE, OTHER_ENGINE, fakeTodayDb } from "./today-db";

const at = (day: string, time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(day, h * 60 + m);
};
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = "2026-11-05";
const PREV = addDays(DAY, -1);
const NEXT = addDays(DAY, 1);
const THREAD = "01a10494-b499-7af3-986b-3c30d8c94b91";
const BY = `chat:${BUBBLE_ENGINE}`;
const BUBBLE_META = { threadId: BUBBLE_ENGINE };
const KEYS = ["PROXY_STATE_DIR", "HYGIENE_GATE_STATE", "HYGIENE_GATE_DISABLED_FILE", "HYGIENE_GATE_REMOTE", "HYGIENE_PHOTO_DIR", "PROXY_API_KEY", "TODAY_DB_PATH"];

let dir = "";
let clock = at(DAY, "04:30");
let fetches = 0;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of KEYS) saved[key] = process.env[key];
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
});

/** The hygiene-move fixture: first arm Nov 5 05:00, so at 04:30 nothing locks and morning teeth is due at 05:00. */
function writeState(extra: Record<string, unknown> = {}) {
  writeFileSync(
    process.env.HYGIENE_GATE_STATE!,
    JSON.stringify({
      version: 1,
      startsAt: iso(at(DAY, "05:00")),
      images: [],
      filled: {},
      bypass: { count: 3, until: null, history: [iso(at(PREV, "20:00"))] },
      debts: [{ id: `${PREV}-1`, at: iso(at(PREV, "20:00")), skipped: ["shower"], items: ["shower"], status: "open" }],
      delay: { count: 1, until: null, day: PREV, history: [PREV] },
      notes: [],
      extraGatedTriggers: [],
      ...extra,
    }),
  );
  resetGateCache();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hygiene-bubble-move-"));
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(dir, "disabled");
  process.env.HYGIENE_PHOTO_DIR = join(dir, "photos");
  process.env.PROXY_API_KEY = "local-test-key";
  delete process.env.HYGIENE_GATE_REMOTE;
  fakeTodayDb(dir);
  clock = at(DAY, "04:30");
  fetches = 0;
  setGateDeps({ now: () => clock, wake: async () => "sent", bypassWords: () => "maple river otter", gymRefreshMs: 0 });
  setAuthenticator(async (token) => (token === "phone" ? { id: "phone-1", name: "iphone", role: "phone" } : null));
  setHygieneFetcher(async (route, body) => {
    fetches++;
    const r = await http(ROUTES[route].path, body, "local-test-key", false, ROUTES[route].method);
    return { status: r.code, body: r.body };
  });
  writeState();
});
afterEach(async () => {
  await flushWakes();
  setAuthenticator();
  setHygieneFetcher();
  setGateDeps({});
  resetGateCache();
  rmSync(dir, { recursive: true, force: true });
});

async function http(path: string, body?: unknown, token = "phone", forwarded = true, method = "POST") {
  const r = await handleRequest(
    new Request(`http://localhost${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(forwarded ? { "x-forwarded-for": "100.64.1.1" } : {}) },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    }),
    "127.0.0.1",
  );
  return { code: r.status, body: (await r.json()) as any };
}
/** Cairn's Move button. */
const cairn = (body: Record<string, unknown>) => http("/hygiene/api/v1/move", body);
/** Bubble's tool, stamped with Bubble's engine. */
const bubble = (args: Record<string, unknown>, meta: unknown = BUBBLE_META) =>
  callHygieneTool("hygiene_move", { reason: "Alex asked in chat", ...args }, meta);
const local = (body: Record<string, unknown>) => http("/hygiene/move", body, "local-test-key", false);
const cairnStatus = () => http("/hygiene/api/v1/status", undefined, "phone", true, "GET");
const state = () => JSON.parse(readFileSync(process.env.HYGIENE_GATE_STATE!, "utf8"));

const meta = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) };
const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }) as ResponseInputItem;
const env = user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>");
/** Alex typing in a gated chat. */
const say = async (text: string) => {
  const d = await gateRequest({ model: "opus", prompt_cache_key: THREAD, client_metadata: meta, input: [env, user(text)] } as ResponsesRequest);
  return d.action === "respond" ? d.text : null;
};

/** Everything a move must leave alone: bypasses, other debts, DELAY, skips, photos, bedtime and Screen Time. */
const untouched = () => {
  const s = state();
  return JSON.stringify([s.bypass, s.debts, s.delay, s.skips, s.filled, s.bedtime, s.settingsLock, s.screenTimePause, s.cancellations, s.suspensions]);
};

describe("hygiene_move", () => {
  test("T1 Bubble moves an item while the gate is clear; the record names Bubble's engine", async () => {
    expect((await cairnStatus()).body.state).toBe("clear");
    const r = await bubble({ item: "teeth", to: "07:00", reason: "Alex: push teeth to 7" });
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toContain("moved");
    expect(r.text).toContain("07:00");
    expect(r.text).toContain("No bypass, no debt");
    expect(state().moves).toMatchObject([{ slot: `${DAY}/morning-teeth`, to: iso(at(DAY, "07:00")), by: BY, at: iso(clock) }]);
    expect((await cairnStatus()).body.moves).toMatchObject([{ slot: `${DAY}/morning-teeth`, by: BY }]);
  });

  test("T2 a model's own `by` is never read: another chat claiming Bubble is refused before the gate", async () => {
    const before = JSON.stringify(state());
    const r = await bubble({ item: "teeth", to: "07:00", by: BY }, { threadId: OTHER_ENGINE });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("only Bubble may move a hygiene item");
    expect(fetches).toBe(0);
    expect(JSON.stringify(state())).toBe(before);
  });

  test("T3 one counter per item: Alex once and Bubble once, then neither can move it a third time", async () => {
    expect((await cairn({ item: "teeth", to: "06:00" })).code).toBe(200);
    const second = await bubble({ item: "teeth", to: "07:00" });
    expect(second.isError).toBe(false);
    expect(second.text).toContain("no more moves");
    const alex = await cairn({ item: "teeth", to: "08:00" });
    expect(alex.code).toBe(400);
    expect(alex.body.error).toContain("already moved twice today");
    const third = await bubble({ item: "teeth", to: "08:00" });
    expect(third).toMatchObject({ isError: true, text: alex.body.error });
    expect(state().moves.map((m: any) => m.by)).toEqual(["cairn:iphone", BY]);
  });

  test("T3b Bubble first, then Alex: the third move is refused to Bubble too", async () => {
    expect((await bubble({ item: "teeth", to: "06:00" })).isError).toBe(false);
    expect((await cairn({ item: "teeth", to: "07:00" })).code).toBe(200);
    const third = await bubble({ item: "teeth", to: "08:00" });
    expect(third.isError).toBe(true);
    expect(third.text).toContain("already moved twice today");
    expect(state().moves.map((m: any) => m.by)).toEqual([BY, "cairn:iphone"]);
  });

  test("T3c a typed MOVE and Bubble's move share the counter too", async () => {
    expect(await say("MOVE teeth 06:00")).toContain("moved");
    expect((await bubble({ item: "teeth", to: "07:00" })).isError).toBe(false);
    expect(await say("MOVE teeth 08:00")).toContain("already moved twice today");
    expect(state().moves.map((m: any) => m.by)).toEqual([`chat:${THREAD}`, BY]);
  });

  // Last night's photos: yesterday's shower done, night teeth moved by Alex to 02:00, so the gate
  // is clear between midnight and 02:00 and night teeth can move again, before 04:00 only.
  const NIGHT = {
    startsAt: iso(at(PREV, "18:00")),
    filled: { [`${PREV}/shower`]: "x" },
    moves: [{ slot: `${PREV}/night-teeth`, from: iso(at(DAY, "00:00")), to: iso(at(DAY, "02:00")), by: "cairn:iphone", at: iso(at(DAY, "00:30")), deadline: iso(at(DAY, "04:00")) }],
  };
  const CASES: Array<{ name: string; time: string; item?: unknown; to: unknown; extra?: Record<string, unknown>; ok?: true }> = [
    { name: "a time already past", time: "04:30", item: "teeth", to: "04:00" },
    { name: "24:00 is tomorrow", time: "04:30", item: "teeth", to: "24:00" },
    { name: "another day, as ISO", time: "04:30", item: "teeth", to: iso(at(NEXT, "09:00")) },
    { name: "ISO without an offset", time: "04:30", item: "teeth", to: "2026-11-05T09:00:00" },
    { name: "an unreadable clock", time: "04:30", item: "teeth", to: "25:61" },
    { name: "13pm", time: "04:30", item: "teeth", to: "13pm" },
    { name: "not later than the current due time", time: "04:30", item: "teeth", to: "04:45" },
    { name: "an unknown item word", time: "04:30", item: "constructor", to: "07:00" },
    { name: "a penance is no item", time: "04:30", item: "penance", to: "07:00" },
    { name: "all, when nothing locks", time: "04:30", item: "all", to: "07:00" },
    { name: "no gym plan today", time: "04:30", item: "gym", to: "19:00" },
    { name: "a 12-hour time", time: "04:30", item: "morning teeth", to: "9am", ok: true },
    { name: "ISO with an offset", time: "04:30", item: "teeth", to: iso(at(DAY, "09:15")), ok: true },
    { name: "last night's teeth before 04:00", time: "01:00", item: "night teeth", to: "03:00", extra: NIGHT, ok: true },
    { name: "last night's teeth to 04:00 or later", time: "01:00", item: "night teeth", to: "04:30", extra: NIGHT },
    { name: "last night's teeth from 04:00", time: "04:30", item: "night teeth", to: "04:45", extra: NIGHT },
  ];

  test("T4 every move rule answers Bubble exactly as it answers Cairn", async () => {
    for (const c of CASES) {
      const body = { ...(c.item === undefined ? {} : { item: c.item }), to: c.to };
      clock = at(DAY, c.time);
      writeState(c.extra);
      expect({ case: c.name, state: (await cairnStatus()).body.state }).toEqual({ case: c.name, state: "clear" });
      const viaCairn = await cairn(body);
      expect({ case: c.name, code: viaCairn.code }).toEqual({ case: c.name, code: c.ok ? 200 : 400 });
      const afterCairn = state();
      writeState(c.extra);
      const viaBubble = await bubble(body);
      const afterBubble = state();
      if (viaCairn.code === 200) {
        expect({ case: c.name, isError: viaBubble.isError, text: viaBubble.text }).toEqual({ case: c.name, isError: false, text: viaCairn.body.message });
        const mine = afterBubble.moves.at(-1);
        expect(mine.by).toBe(BY);
        expect({ ...afterBubble, moves: afterBubble.moves.map((m: any) => ({ ...m, by: "x" })) }).toEqual({ ...afterCairn, moves: afterCairn.moves.map((m: any) => ({ ...m, by: "x" })) });
      } else {
        expect({ case: c.name, isError: viaBubble.isError, text: viaBubble.text }).toEqual({ case: c.name, isError: true, text: viaCairn.body.error });
        expect(afterBubble).toEqual(afterCairn);
      }
    }
    // Both outcomes are covered, so the table is not all refusals.
    expect(CASES.filter((c) => c.ok)).toHaveLength(3);
  });

  test("T5 a locked gate refuses Bubble and changes nothing; Alex's own Move still works", async () => {
    clock = at(DAY, "12:00");
    writeState({ creatineStartsAt: iso(at(DAY, "05:00")) });
    expect((await cairnStatus()).body.state).toBe("armed");
    const before = JSON.stringify(state());
    for (const item of ["teeth", "creatine", "all"]) {
      const r = await bubble({ item, to: "18:30" });
      expect({ item, isError: r.isError }).toEqual({ item, isError: true });
      expect(r.text).toContain("the gate is locked now");
      expect(r.text).toContain("Alex's to move");
      expect(r.text).toContain("Nothing changed");
    }
    const route = await local({ item: "teeth", to: "18:30", reason: "x", by: BY });
    expect(route.code).toBe(409);
    expect(JSON.stringify(state())).toBe(before);
    expect((await cairn({ item: "teeth", to: "18:30" })).code).toBe(200);
  });

  test("T5b an open BYPASS is Alex's too: Bubble is refused while the gate is bypassed", async () => {
    clock = at(DAY, "12:00");
    expect(await say("BYPASS maple river otter")).toContain("bypass #4");
    expect((await cairnStatus()).body.state).toBe("bypassed");
    const before = JSON.stringify(state());
    const r = await bubble({ item: "teeth", to: "18:30" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("an open BYPASS is Alex's");
    expect(r.text).toContain("Nothing changed");
    expect((await local({ item: "teeth", to: "18:30", reason: "x", by: BY })).code).toBe(409);
    expect(JSON.stringify(state())).toBe(before);
  });

  test("T6 the kill switch refuses Bubble with 503 and charges nothing", async () => {
    // A move kept by nobody: it would be charged on any gate action that runs.
    clock = at(DAY, "04:30");
    writeState(NIGHT);
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "");
    const before = JSON.stringify(state());
    const r = await bubble({ item: "teeth", to: "07:00" });
    expect(r).toMatchObject({ isError: true, text: "hygiene gate is disabled" });
    expect((await local({ item: "teeth", to: "07:00", reason: "x", by: BY })).code).toBe(503);
    expect(JSON.stringify(state())).toBe(before);
  });

  test("T7 a Bubble move not kept by midnight is charged the same debt as Alex's", async () => {
    const debtsAfter = async (move: () => Promise<unknown>) => {
      clock = at(DAY, "04:30");
      writeState();
      await move();
      clock = at(NEXT, "00:05");
      const status = await cairnStatus();
      expect(status.body.open_debts.filter((d: any) => d.source === "move")).toHaveLength(1);
      return state().debts;
    };
    const viaBubble = await debtsAfter(() => bubble({ item: "teeth", to: "23:00" }));
    const viaCairn = await debtsAfter(() => cairn({ item: "teeth", to: "23:00" }));
    expect(viaBubble.find((d: any) => d.source === "move")).toMatchObject({
      status: "open", source: "move", items: ["morning-teeth"], moveSlot: `${DAY}/morning-teeth`, moveTo: iso(at(DAY, "23:00")),
    });
    expect(viaBubble).toEqual(viaCairn);
  });

  test("T8 Bubble's moves change no bypass, other debt, DELAY, skip, photo or lock setting", async () => {
    const before = untouched();
    expect((await bubble({ item: "teeth", to: "06:00" })).isError).toBe(false);
    expect((await bubble({ item: "teeth", to: "07:00" })).isError).toBe(false);
    expect((await bubble({ item: "teeth", to: "08:00" })).isError).toBe(true);
    expect(untouched()).toBe(before);
    expect(state().bypass.count).toBe(3);
  });

  test("T9 the tool needs item, to and a reason before any request, and logs every call", async () => {
    for (const args of [{ to: "07:00" }, { item: "teeth" }, { item: " ", to: "07:00" }, { item: "teeth", to: "" }, { item: 3, to: "07:00" }, { item: "teeth", to: "x".repeat(41) }]) {
      const r = await callHygieneTool("hygiene_move", { ...args, reason: "r" }, BUBBLE_META);
      expect({ args, isError: r.isError }).toEqual({ args, isError: true });
    }
    for (const reason of [undefined, "", "   "]) {
      const r = await callHygieneTool("hygiene_move", { item: "teeth", to: "07:00", ...(reason === undefined ? {} : { reason }) }, BUBBLE_META);
      expect(r).toMatchObject({ isError: true, text: "item, to and a reason are required" });
    }
    expect(fetches).toBe(0);
    // The route needs a reason too, so nothing reaches the gate without one.
    expect((await local({ item: "teeth", to: "07:00", by: BY })).code).toBe(400);
    expect(state().moves ?? []).toEqual([]);
    const long = `Alex: ${"x".repeat(400)}`;
    expect((await bubble({ item: "teeth", to: "07:00", reason: `  ${long}  ` })).isError).toBe(false);
    const logPath = join(dir, "hygiene-mcp.jsonl");
    const lines = existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    expect(lines.at(-1)).toMatchObject({ tool: "hygiene_move", chat: BUBBLE_ENGINE, by: BY, target: "teeth@07:00", reason: long.slice(0, 120), ok: true, status: 200 });
    expect(HYGIENE_TOOLS.find((t) => t.name === "hygiene_move")?.inputSchema).toMatchObject({ required: ["item", "to", "reason"], additionalProperties: false });
  });
});
