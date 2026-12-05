import { executeReservedAsk } from "../src/hygiene-ask-executor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "../src/app";
import { closeIdleWorkers } from "../src/claude";
import { gateRequest, resetGateCache, setGateDeps, loadState, flushWakes, moveRequest } from "../src/hygiene-gate";
import { Database } from "bun:sqlite";
import { callHygieneTool, setHygieneFetcher } from "../src/hygiene-mcp";
import { deliverForOutage } from "../src/hygiene-remote";
import { DEFAULT_GYM_SETTINGS } from "../src/gym";
import { zonedTime } from "../src/hygiene";
import type { ResponsesRequest, ResponseInputItem } from "../src/types";

const THREAD = "01111111-1111-4111-8111-111111111111";
const ENGINE = "01222222-2222-4222-8222-222222222222";
const OWNER = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
const SLOT = "2026-10-08/morning-teeth";
const ROOT = mkdtempSync(join(tmpdir(), "hygiene-ask-"));
const RULES = join(import.meta.dir, "../src/hygiene-ask-ruling.txt");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const saved = { ...process.env };
let clock = zonedTime("2026-10-08", 360);
let counter = 0;
let stateFile = "";
let classifyKind = "none";
let archiveCalls = 0;
const text = (s: string): ResponseInputItem => ({ type: "message", role: "user", content: [{ type: "input_text", text: s }] });
const image = (name: string) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${Buffer.from(name).toString("base64")}` });
function req(s: string, extra: Partial<ResponsesRequest> = {}): ResponsesRequest {
  return { model: "opus", prompt_cache_key: THREAD, input: [text(s)], client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) }, ...extra };
}
async function api(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await handleRequest(new Request(`http://localhost:3456/hygiene/asks/v1/${path}`, { method, headers: { authorization: "Bearer ask-test-key", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), "127.0.0.1");
  return { status: response.status, body: await response.json() as any };
}
function disk(): any { return JSON.parse(readFileSync(stateFile, "utf8")); }
function put(value: any) { writeFileSync(stateFile, JSON.stringify(value)); resetGateCache(); }
function reply(decision: Awaited<ReturnType<typeof gateRequest>>) { return decision.action === "respond" ? decision.text : "FORWARDED"; }
async function admitted() {
  const decision = await gateRequest(req(`ASK ${SLOT} excuse: I am ill`));
  expect(reply(decision)).toContain("Ask queued for Bubble");
  const ask = disk().asks[0];
  expect(ask.slot).toBe(SLOT);
  return ask;
}
async function job() {
  await admitted();
  const result = await api("jobs?machine=forge");
  expect(result.status).toBe(200);
  expect(result.body.jobs).toHaveLength(1);
  return result.body.jobs[0];
}
async function bound() {
  const delivery = await job();
  expect((await api("delivery", { deliveryId: delivery.deliveryId, result: "delivered" })).status).toBe(200);
  const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: delivery.generation, owner: OWNER, machine: "forge" });
  expect(reservation.status).toBe(200);
  const result = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "turn-1" });
  expect(result.status).toBe(200);
  return { delivery, binding: result.body.binding, token: reservation.body.reservationToken };
}

beforeAll(() => {
  const fake = join(ROOT, "claude");
  writeFileSync(fake, `#!/bin/sh\nwhile IFS= read -r input; do\n printf '%s\\n' "$input" >> '${ROOT}/provider-inputs'\n if [ -f '${ROOT}/provider-output' ]; then\n cat '${ROOT}/provider-output'\n elif [ -f '${ROOT}/provider-fail' ]; then\n printf '%s\\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["fake provider 502"]}'\n else\n printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"structured_output":{"text":"forbidden provider prose","tool_calls":[]}}'\n fi\ndone\n`);
  chmodSync(fake, 0o755);
  process.env.CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = join(ROOT, "claude-config");
  process.env.PLATE_ACTIVITY_CONFIG = join(ROOT, "no-plate");
  process.env.PERPETUAL_CONFIG = join(ROOT, "no-perpetual");
  process.env.PROXY_API_KEY = "ask-test-key";
  process.env.HYGIENE_GATE_WAKE = "off";
  delete process.env.HYGIENE_GATE_REMOTE;
});
beforeEach(() => {
  clock = zonedTime("2026-10-08", 360);
  delete process.env.HYGIENE_GATE_REMOTE;
  const directory = join(ROOT, `case-${++counter}`);
  mkdirSync(directory);
  process.env.PROXY_STATE_DIR = directory;
  stateFile = process.env.HYGIENE_GATE_STATE = join(directory, "hygiene-gate.json");
  process.env.HYGIENE_GATE_DISABLED_FILE = join(directory, "disabled");
  process.env.HYGIENE_PHOTO_DIR = join(directory, "photos");
  process.env.TODAY_DB_PATH = join(directory, "today.sqlite");
  process.env.HYGIENE_ASK_RULES_FILE = RULES;
  process.env.HYGIENE_ASK_APPROVED_SHA256 = digest(readFileSync(RULES, "utf8"));
  process.env.HYGIENE_ASK_INTAKE = "1";
  process.env.HYGIENE_ASK_REQUIRED_CONSUMERS = "forge/proxy-a,forge/proxy-b,arch/proxy-a,arch/proxy-b,forge/today,arch/today";
  process.env.HYGIENE_ASK_ROLLOUT_FILE = join(directory, "rollout.json");
  writeFileSync(process.env.HYGIENE_ASK_ROLLOUT_FILE, JSON.stringify({ version: 1, promptSha256: process.env.HYGIENE_ASK_APPROVED_SHA256, e2e: true, expiresAt: new Date(clock + 86_400_000).toISOString(), consumers: process.env.HYGIENE_ASK_REQUIRED_CONSUMERS.split(",").map(id => ({ id, machine: id.split("/")[0], url: "http://127.0.0.1:3456", capability: "restricted-ask-v1", carrier: "reservation-header-v2" })) }));
  classifyKind = "none";
  archiveCalls = 0;
  rmSync(join(ROOT, "provider-inputs"), { force: true });
  rmSync(join(ROOT, "provider-fail"), { force: true });
  rmSync(join(ROOT, "provider-output"), { force: true });
  put({ version: 1, startsAt: new Date(zonedTime("2026-10-08", 300)).toISOString(), images: [], filled: {}, bypass: { count: 0, until: null, history: [] }, debts: [], notes: [], extraGatedTriggers: [] });
  setGateDeps({ now: () => clock, classify: async () => ({ kind: classifyKind as any, confidence: 0.95, reason: "fixture" }), dhash: async () => null, captureTime: async () => null, gpsFix: async () => null, stripGps: async image => image, archive: () => { archiveCalls++; return "/fixture/accepted.jpg"; }, archiveRejected: () => { archiveCalls++; return "/fixture/refused.jpg"; }, wake: async () => "sent" });
});
afterEach(() => { closeIdleWorkers(); resetGateCache(); setGateDeps({}); setHygieneFetcher(); });
afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(ROOT, { recursive: true, force: true });
});

describe("held ASK admission and isolation", () => {
  test("defaults OFF and a missing rollout consumer prevents admission", async () => {
    delete process.env.HYGIENE_ASK_INTAKE;
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: ill`)))).toContain("gate armed");
    expect(disk().asks ?? []).toHaveLength(0);
    process.env.HYGIENE_ASK_INTAKE = "1";
    writeFileSync(process.env.HYGIENE_ASK_ROLLOUT_FILE!, JSON.stringify({ version: 1, e2e: true, promptSha256: process.env.HYGIENE_ASK_APPROVED_SHA256, expiresAt: new Date(clock + 60_000).toISOString(), consumers: [{ id: "forge/today", capability: "restricted-ask-v1" }] }));
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: ill`)))).not.toContain("Ask queued");
  });
  test("admission persists an immutable exact-slot ask and each sibling hold", async () => {
    const request = req("", { input: [text("held sibling"), text("<codex_delegation><source_thread_id>script:report</source_thread_id><input>report sibling</input></codex_delegation>"), text(`ASK ${SLOT} excuse: I am ill`)] });
    expect(reply(await gateRequest(request))).toContain("Ask queued for Bubble");
    expect(disk().asks).toHaveLength(1);
    const held = JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"), "utf8"));
    expect(held.held).toHaveLength(3);
    expect(held.wakes.some((w: any) => w.ask && !w.text && !w.notice)).toBe(true);
    expect(disk().bypass.count).toBe(0);
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: different reason`)))).toContain("immutable");
    expect(disk().asks).toHaveLength(1);
  });
  test("whole-message STATUS is handled clear while ordinary ask status is forwarded", async () => {
    put({ ...disk(), filled: { [SLOT]: new Date(clock).toISOString() } });
    expect((await gateRequest(req("ask status of the build"))).action).toBe("forward");
    expect(reply(await gateRequest(req("ASK STATUS")))).toContain("No item asks");
  });
  test("old penance is rejected without spending allowance; boundary remains eligible", async () => {
    const debt = { id: "old", at: new Date(clock - 15 * 3_600_000).toISOString(), status: "penance", ruledAt: new Date(clock - 12 * 3_600_000 - 1).toISOString(), reason: "prior secret reason", skipped: [], items: [], penance: { description: "walk photo" } };
    put({ ...disk(), debts: [debt] });
    expect(reply(await gateRequest(req("ASK penance/old excuse: ill")))).toContain("12 hours");
    expect(disk().asks ?? []).toHaveLength(0);
    debt.ruledAt = new Date(clock - 12 * 3_600_000).toISOString();
    put({ ...disk(), debts: [debt] });
    expect(reply(await gateRequest(req("ASK penance/old excuse: ill")))).toContain("Ask queued");
  });
  test("prompt file hash is checked and prior reasons never enter restricted status", async () => {
    const { binding } = await bound();
    const status = await api("status", { binding });
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.body)).not.toContain("prior secret reason");
    process.env.HYGIENE_ASK_APPROVED_SHA256 = "0".repeat(64);
    const capability = await api("capability");
    expect(capability.status).toBe(200);
    expect(capability.body.intake).toBe(false);
  });
  test("ask records survive the legacy held-store shape and reason retention stays bounded", async () => {
    const ask = await admitted();
    const path = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    const old = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ held: old.held, wakes: old.wakes }));
    resetGateCache();
    expect(loadState().asks).toHaveLength(1);
    expect((await api("jobs?machine=forge")).body.jobs[0].reason).toBe("I am ill");
    expect(disk().asks[0].id).toBe(ask.id);
    expect(disk().asks[0].reason.length).toBeLessThanOrEqual(500);
    expect(Object.keys(old)).toEqual(["held", "wakes"]);
  });
  test("reservation has hashed storage and expiry never permits inference", async () => {
    const delivery = await job();
    const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" });
    expect(reservation.status).toBe(200);
    expect(reservation.body.headerName).toBe("x-hygiene-ask-reservation");
    expect(readFileSync(stateFile, "utf8")).not.toContain(reservation.body.reservationToken);
    clock += 120_001;
    const result = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "expired" });
    expect(result.status).toBe(409);
    expect(disk().asks[0].state).toBe("ruling-incomplete");
  });
  test("ruling-failed handoff is never a new human ASK or charged", async () => {
    const ask = await admitted();
    const before = JSON.stringify(disk().asks);
    expect((await gateRequest(req(`ASK ${ask.id} ${SLOT}`))).action).toBe("respond");
    expect(JSON.stringify(disk().asks)).toBe(before);
    const wake = req("", { input: [text(`<codex_delegation><source_thread_id>script:hygiene-gate</source_thread_id><input>ASK ${ask.id} ${SLOT}</input></codex_delegation>`)], client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", turn_trigger: "app_tool_send_message" }) } });
    expect((await gateRequest(wake)).action).toBe("forward");
    expect(JSON.stringify(disk().asks)).toBe(before);
  });
});

describe("delivered ASK recovery", () => {
  test("provider failure reruns three times with fences and one manual handoff", async () => {
    let { delivery, binding } = await bound();
    const firstBinding = binding;
    const id = delivery.askId;
    for (let generation = 1; generation <= 4; generation++) {
      expect((await api("finish", { deliveryId: delivery.deliveryId, failure: "provider" })).status).toBe(200);
      expect(disk().asks[0].state).toBe(generation < 4 ? "ruling-incomplete" : "ruling-failed");
      expect(disk().asks).toHaveLength(1);
      expect(disk().bypass.count).toBe(0);
      if (generation < 4) {
        clock += [60_000,120_000,240_000][generation - 1];
        await flushWakes();
        const next = await api("jobs?machine=forge");
        expect(next.body.jobs).toHaveLength(1);
        delivery = next.body.jobs[0];
        expect(delivery.askId).toBe(id);
        expect(delivery.reason).toBe("I am ill");
        expect(delivery.generation).toBe(generation + 1);
        const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: delivery.generation, owner: OWNER, machine: "forge" });
        expect(reservation.status).toBe(200);
        const rebound = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: `turn-${generation + 1}` });
        expect(rebound.status).toBe(200);
        binding = rebound.body.binding;
      }
    }
    const handoffs = (await api("jobs?machine=forge")).body.handoffs;
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0].text).toBe(`ASK ${id} ${SLOT}`);
    expect((await api("status", { binding: firstBinding })).status).toBe(409);
    expect((await api("pending")).body.pending).toHaveLength(1);
    expect(reply(await gateRequest(req("ASK STATUS")))).toContain("waiting for Bubble");
    expect((await api("delivery", { deliveryId: handoffs[0].deliveryId, result: "delivered" })).status).toBe(200);
    expect((await api("jobs?machine=forge")).body.handoffs).toHaveLength(0);
  });
  test("known delivery without binding returns fixed receipt before disabled/exempt reapply", async () => {
    const delivery = await job();
    await api("delivery", { deliveryId: delivery.deliveryId, result: "delivered" });
    writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "disabled");
    const request = req("", { prompt_cache_key: ENGINE, instructions: "FORBIDDEN_HISTORY", tools: [{ type: "function", name: "forbidden", description: "FORBIDDEN_TOOL" }], input: [text("FORBIDDEN_SIBLING"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "old reply" }] }, text(`<codex_delegation><source_thread_id>script:hygiene-gate</source_thread_id><input>${delivery.marker}</input></codex_delegation>`)], client_metadata: {} });
    const before = existsSync(join(ROOT, "provider-inputs")) ? readFileSync(join(ROOT, "provider-inputs"), "utf8") : "";
    const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json" }, body: JSON.stringify(request) }), "127.0.0.1");
    const output = JSON.stringify(await response.json());
    expect(output).toContain("pending a ruling");
    expect(output).not.toContain("FORBIDDEN");
    expect(existsSync(join(ROOT, "provider-inputs")) ? readFileSync(join(ROOT, "provider-inputs"), "utf8") : "").toBe(before);
    expect(disk().asks[0].state).toBe("ruling-incomplete");
  });
  test("reservation executes only the final allowlist and emits the canonical ruling", async () => {
    const delivery = await job();
    const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" });
    expect(reservation.status).toBe(200);
    writeFileSync(join(ROOT, "provider-output"), JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "FORBIDDEN_MODEL_PROSE", tool_calls: [{ name: "hygiene_ask_rule", arguments: JSON.stringify({ id: delivery.askId, verdict: "refuse", reason: "The supplied facts do not support an excuse." }) }] } }) + "\n");
    const request = req("", { prompt_cache_key: ENGINE, instructions: "FORBIDDEN_INSTRUCTIONS", tools: [{ type: "function", name: "exec", parameters: {} }], client_metadata: { thread_id: ENGINE, turn_id: "turn-native-1" }, input: [text("FORBIDDEN_HISTORY"), { type: "tool_search_output", tools: [{ type: "function", name: "read_thread", parameters: {} }] }, text(delivery.marker)] });
    const send = () => handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", "x-hygiene-ask-reservation": reservation.body.reservationToken }, body: JSON.stringify(request) }), "127.0.0.1");
    const response = await send();
    const output = JSON.stringify(await response.json());
    expect(output).toContain("refused");
    expect(output).not.toContain("FORBIDDEN");
    const inputs = readFileSync(join(ROOT, "provider-inputs"), "utf8");
    expect(inputs).toContain("I am ill");
    expect(inputs).not.toContain("FORBIDDEN");
    expect(disk().asks[0].outcome).toBe("refuse");
    expect(disk().filled[SLOT]).toBeUndefined();
    await send();
    expect(readFileSync(join(ROOT, "provider-inputs"), "utf8")).toBe(inputs);
  });
  test("real fake-provider 502 is an incomplete ruling rather than an HTTP fallback", async () => {
    const delivery = await job();
    const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" });
    writeFileSync(join(ROOT, "provider-fail"), "fail");
    const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", "x-hygiene-ask-reservation": reservation.body.reservationToken }, body: JSON.stringify(req(delivery.marker, { prompt_cache_key: ENGINE, client_metadata: { thread_id: ENGINE, turn_id: "failed-native-turn" } })) }), "127.0.0.1");
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("Ruling incomplete");
    expect(existsSync(join(ROOT, "provider-inputs"))).toBe(true);
    expect(disk().asks[0].state).toBe("ruling-incomplete");
    expect(disk().bypass.count).toBe(0);
  });
  test("active side request without binding is fenced and does not spend execution", async () => {
    await bound();
    const response = await gateRequest(req("", { prompt_cache_key: ENGINE, input: [text("secret history"), { type: "compaction_trigger" }], client_metadata: {} }));
    expect(reply(response)).toContain("side request");
    expect(disk().asks[0].generation).toBe(1);
    expect(disk().asks[0].state).toBe("delivered");
  });
});

describe("ASK failure boundaries", () => {
  test("capability advertises receipt consumers and index survives authority outage", async () => {
    const delivery = await job();
    const capability = await api("capability");
    expect(capability.body.consumers).toEqual([{ machine: "forge", url: "http://127.0.0.1:3456" }, { machine: "arch", url: "http://127.0.0.1:3456" }]);
    expect((await api("index", { deliveryId: delivery.deliveryId, engineId: ENGINE })).status).toBe(200);
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:1";
    const result = await gateRequest(req("", { prompt_cache_key: ENGINE, client_metadata: {}, input: [text("secret history"), { type: "compaction_trigger" }] }));
    expect(reply(result)).toContain("pending a ruling");
  });
  test("unregistered fresh marker with a compaction trigger is refused during outage", async () => {
    const delivery = await job();
    process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:1";
    const result = await gateRequest(req("", { prompt_cache_key: ENGINE, client_metadata: {}, input: [text(delivery.marker), { type: "compaction_trigger" }] }));
    expect(reply(result)).toContain("pending a ruling");
  });
  test("saved ruling is idempotent and conflicting replay is rejected", async () => {
    const { delivery, binding } = await bound();
    const body = { id: delivery.askId, binding, verdict: "excuse", reason: "ill" };
    expect((await api("rule", body)).status).toBe(200);
    const before = JSON.stringify(disk());
    expect((await api("rule", body)).status).toBe(200);
    expect(JSON.stringify(disk())).toBe(before);
    expect((await api("rule", { ...body, verdict: "refuse" })).status).toBe(409);
  });
  test("manual MCP ruling verifies current Bubble ownership and ignores a spoofed by", async () => {
    const delivery = await job();
    const db = new Database(process.env.TODAY_DB_PATH!);
    db.exec("CREATE TABLE threads(thread_id TEXT, engine_thread_id TEXT, title TEXT, archived INTEGER, updated_at_ms INTEGER); CREATE TABLE engine_bindings(engine_thread_id TEXT,thread_id TEXT,bound_at_ms INTEGER)");
    db.query("INSERT INTO threads VALUES(?,?,?,?,?)").run(OWNER, ENGINE, "Bubble", 0, clock);
    db.close();
    setHygieneFetcher(async (_route, body) => api("manual-rule", body));
    const args = { id: delivery.askId, verdict: "excuse", reason: "ill", by: `chat:${OWNER}` };
    const denied = await callHygieneTool("hygiene_ask_rule", args, { threadId: THREAD });
    expect(denied.isError).toBe(true);
    expect(disk().asks[0].state).toBe("queued");
    const ruled = await callHygieneTool("hygiene_ask_rule", { id: delivery.askId, verdict: "excuse", reason: "ill" }, { threadId: ENGINE });
    expect(ruled.isError).toBe(false);
    expect(ruled.text).toContain("excused");
    expect(disk().asks[0].outcome).toBe("excuse");
  });
  test("blank reasons never admit and independent proof clearing an ask releases held siblings", async () => {
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse:   `)))).not.toContain("Ask queued");
    expect(disk().asks ?? []).toHaveLength(0);
    classifyKind = "teeth";
    const message = text(`ASK ${SLOT} excuse: I am ill`);
    (message.content as any[]).push(image("independent-proof"));
    await gateRequest(req("", { input: [text("held sibling"), message] }));
    expect(disk().filled[SLOT]).toBeDefined();
    const held = JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"), "utf8"));
    expect(held.held).toHaveLength(0);
    expect(disk().asks ?? []).toHaveLength(0);
  });
});

describe("captioned image intent", () => {
  test("captioned classified-none screenshot is held without failure record or archive", async () => {
    const message = text("look at this screenshot");
    (message.content as any[]).push(image("screenshot"));
    expect((await gateRequest(req("", { input: [message] }))).action).toBe("respond");
    expect(disk().images).toHaveLength(0);
    expect(archiveCalls).toBe(0);
  });
  test("invalid gym caption retains gym replay line without a none hygiene rejection", async () => {
    put({ ...disk(), gym: { plans: [{ id: "gym-fixture", start: new Date(clock - 3_600_000).toISOString(), graceMin: 30, status: "planned", createdAt: new Date(clock - 4_000_000).toISOString(), log: [] }], sessions: [], checkins: [], syncedAt: new Date(clock).toISOString() }, images: [{ sha256: digest("gym-replay"), dhash: null, at: new Date(clock - 1000).toISOString(), source: { thread: "cairn", key: "old-proof" }, kind: null, verdict: "accepted", gymOnly: true }] });
    const fixture = disk();
    fixture.gym.checkins.push({ clientId: `photo:${digest("gym-replay").slice(0, 16)}`, kind: "start", at: new Date(clock).toISOString(), distanceM: 0, accuracyM: null, receivedAt: new Date(clock).toISOString() });
    put(fixture);
    setGateDeps({ now: () => clock, classify: async () => ({ kind: "none", confidence: 0.95, reason: "screenshot" }), dhash: async () => null, captureTime: async () => clock, gpsFix: async () => ({ lat: DEFAULT_GYM_SETTINGS.gym.lat, lon: DEFAULT_GYM_SETTINGS.gym.lon }), stripGps: async image => image, wake: async () => "sent", archiveRejected: () => { archiveCalls++; return "/fixture/refused.jpg"; } });
    const message = text("gym screenshot context");
    (message.content as any[]).push(image("gym-replay"));
    const result = reply(await gateRequest(req("", { input: [message] })));
    expect(result).toContain("gym photo was already counted");
    expect(disk().images).toHaveLength(1);
    expect(result).not.toContain("❌");
    expect(archiveCalls).toBe(0);
  });
  test("captioned real proof still credits while image-only none still rejects", async () => {
    classifyKind = "teeth";
    const message = text("done");
    (message.content as any[]).push(image("teeth"));
    await gateRequest(req("", { input: [message] }));
    expect(disk().images[0]).toMatchObject({ kind: "teeth", verdict: "accepted" });
    clock += 12 * 3_600_000;
    classifyKind = "none";
    await gateRequest(req("", { input: [{ type: "message", role: "user", content: [image("image-only")] }] }));
    expect(disk().images.at(-1).verdict).toBe("rejected");
  });
});


describe("outage image intent", () => {
  test("legacy unknown and v2 captioned none stay neutral, image-only none keeps its failure", async () => {
    for (const [index, context] of [undefined, { version: 2, origin: THREAD, caption: "captioned" }, { version: 2, origin: THREAD, caption: "image-only" }].entries()) {
      const response = await handleRequest(new Request(`http://localhost:3456/hygiene/recheck${context ? "/v2" : ""}`, { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json" }, body: JSON.stringify({ url: image(`outage-${index}`).image_url, at: clock, ...(context ? { context } : {}) }) }), "127.0.0.1");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ checked: true });
      expect(disk().images).toHaveLength(index === 2 ? 1 : 0);
    }
    expect(disk().contextualImages).toHaveLength(2);
  });
});


describe("ASK release and transport", () => {
  test("a ruled fallback releases its receipt and a credited proof is not counted as a held attachment", async () => {
    classifyKind = "shower";
    const request = req("", { input: [{ ...text(`ASK ${SLOT} excuse: I am ill`), content: [{ type: "input_text", text: `ASK ${SLOT} excuse: I am ill` }, image("shower-proof")] }] });
    expect(reply(await gateRequest(request))).toContain("Ask queued");
    const ask = disk().asks[0];
    const heldFile = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    expect(JSON.parse(readFileSync(heldFile, "utf8")).held[0].attachments).toBe(0);
    const reservation = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
    const auth = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "release" });
    expect((await api("rule", { binding: auth.body.binding, id: ask.id, verdict: "excuse", reason: "ill" })).status).toBe(200);
    const released = JSON.parse(readFileSync(heldFile, "utf8")).wakes.filter((w: any) => w.text);
    expect(released).toHaveLength(1);
    expect(released[0].text).toContain(`Ask ${ask.id}: excused`);
    expect(released[0].text).not.toContain("I am ill");
  });
  test("isolated provider cancellation rejects promptly when the child ignores TERM", async () => {
    const { runIsolatedClaude } = await import("../src/claude");
    const previous = process.env.CLAUDE_BIN;
    const fake = join(ROOT, "hanging-claude");
    writeFileSync(fake, "#!/bin/sh\ntrap '' TERM\nwhile IFS= read -r line; do sleep 10; done\n"); chmodSync(fake, 0o755);
    process.env.CLAUDE_BIN = fake;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("test cancellation")), 25);
    try {
      const work = runIsolatedClaude({ model: "haiku", input: "test" }, abort.signal).then(() => "resolved", () => "rejected");
      expect(await Promise.race([work, new Promise(resolve => setTimeout(() => resolve("hung"), 250))])).toBe("rejected");
    } finally { clearTimeout(timer); process.env.CLAUDE_BIN = previous; }
  });
});


describe("ASK durable execution controls", () => {
  test("two independent processes can claim only one provider execution and lease expiry recovers once", async () => {
    const { binding } = await bound();
    const code = `import {askOperation,setGateDeps} from './src/hygiene-gate'; setGateDeps({now:()=>${clock}}); console.log(JSON.stringify(await askOperation('claim', {binding:${JSON.stringify(binding)}})));`;
    const run = async () => { const child = Bun.spawn([process.execPath, "-e", code], { cwd: join(import.meta.dir, ".."), env: { ...process.env }, stdout: "pipe", stderr: "pipe" }); const output = await new Response(child.stdout).text(); expect(await child.exited).toBe(0); return JSON.parse(output).status; };
    expect((await Promise.all([run(), run()])).sort()).toEqual([200, 409]);
    resetGateCache();
    clock += 120_001;
    await api("pending");
    expect(disk().asks[0].state).toBe("ruling-incomplete");
    const before = JSON.stringify(disk().asks);
    await api("finish", { deliveryId: binding.deliveryId, failure: "interrupted" });
    expect(JSON.stringify(disk().asks)).toBe(before);
  });
  test("delivery uncertainty keeps its id and proven non-delivery retries without admission", async () => {
    const delivery = await job();
    await api("delivery", { deliveryId: delivery.deliveryId, result: "uncertain" });
    expect((await api("jobs?machine=forge")).body.jobs[0].deliveryId).toBe(delivery.deliveryId);
    await api("delivery", { deliveryId: delivery.deliveryId, result: "failed" });
    expect((await api("jobs?machine=forge")).body.jobs).toHaveLength(0);
    expect(reply(await gateRequest(req(`ASK RETRY ${delivery.askId}`)))).toContain("pending");
    clock += 60_000;
    expect((await api("jobs?machine=forge")).body.jobs[0].deliveryId).toBe(delivery.deliveryId);
    expect(disk().asks).toHaveLength(1);
  });
  test("multi-hop SSE returns only a fixed receipt and final provider history contains only status tools", async () => {
    const delivery = await job();
    const reservation = await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" });
    writeFileSync(join(ROOT, "provider-output"), JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "SECRET_MODEL_PROSE", tool_calls: [{ name: "hygiene_status", arguments: "{}" }] } }) + "\n");
    const body = req("SECRET_HISTORY", { model: "opus", stream: true, prompt_cache_key: ENGINE, instructions: "SECRET_SYSTEM", tools: [{ type: "function", name: "read_file", description: "SECRET_TOOL" }], client_metadata: { thread_id: ENGINE, turn_id: "multi-hop" }, input: [{ type: "tool_search_output", tools: [{ type: "function", name: "exec_command", description: "SECRET_DEFERRED" }] }, text(delivery.marker)] });
    const original = process.env.CLAUDE_BIN!;
    const capture = join(ROOT, "captured-provider");
    const wrapper = join(ROOT, "capture-claude");
    rmSync(capture, { force: true });
    writeFileSync(wrapper, `#!/bin/sh\nprevious=''\nfor arg in "$@"; do\n printf '%s\\n' "$arg" >> '${capture}'\n if [ "$previous" = '--system-prompt-file' ]; then cat "$arg" >> '${capture}'; fi\n previous="$arg"\ndone\nexec '${original}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    process.env.CLAUDE_BIN = wrapper;
    const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", "x-hygiene-ask-reservation": reservation.body.reservationToken }, body: JSON.stringify(body) }), "127.0.0.1");
    process.env.CLAUDE_BIN = original;
    const output = await response.text();
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(output).toContain("Ruling incomplete");
    expect(output).not.toContain("SECRET_");
    const inputs = readFileSync(join(ROOT, "provider-inputs"), "utf8").trim().split("\n");
    expect(inputs).toHaveLength(4);
    expect(inputs.join("\n")).not.toContain("SECRET_");
    expect(disk().asks[0].deliveries[0].failure).toBe("budget");
    const encoded = readFileSync(capture, "utf8");
    expect(encoded.split("--safe-mode")).toHaveLength(5);
    expect(encoded.split("--no-session-persistence")).toHaveLength(5);
    expect(encoded).toContain(readFileSync(RULES, "utf8"));
    expect(encoded).toContain("hygiene_status");
    expect(encoded).toContain("hygiene_ask_rule");
    expect(encoded).not.toContain("SECRET_");
    expect(encoded).not.toContain("--resume");

  });
  test("penance excuse shares revision validation and never clears sibling slots", async () => {
    const debt = { id: "recent", at: new Date(clock - 3_600_000).toISOString(), status: "penance", ruledAt: new Date(clock - 1000).toISOString(), reason: "old reason", items: [SLOT], penance: { description: "walk photo" } };
    put({ ...disk(), debts: [debt] });
    expect(reply(await gateRequest(req("ASK penance/recent excuse: ill")))).toContain("Ask queued");
    const ask = disk().asks[0];
    const reserve = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
    const auth = await api("authorize", { reservationToken: reserve.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "penance" });
    expect((await api("rule", { binding: auth.body.binding, id: ask.id, verdict: "excuse", reason: "ill" })).status).toBe(200);
    expect(disk().debts[0].status).toBe("justified");
    expect(disk().debts[0].history).toHaveLength(1);
    expect(disk().filled[SLOT]).toBeUndefined();
    expect((await api("pending")).body.pending).toHaveLength(0);
    const held = JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"), "utf8"));
    expect(held.held).toHaveLength(1);
  });
});


test("intake flag-off preserves dispatch, terminal receipts and historical-marker normal turns", async () => {
  const { delivery, binding } = await bound();
  delete process.env.HYGIENE_ASK_INTAKE;
  expect((await api("rule", { binding, id: delivery.askId, verdict: "refuse", reason: "insufficient facts" })).status).toBe(200);
  expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: amended reason`)))).toContain("gate armed");
  expect(disk().asks[0].reason).toBe("I am ill");
  writeFileSync(process.env.HYGIENE_GATE_DISABLED_FILE!, "disabled");
  const ordinary = req("", { input: [text(delivery.marker), { role: "assistant", content: "canonical receipt" }, text("ordinary unrelated turn")] });
  expect((await gateRequest(ordinary)).action).toBe("forward");
  expect(reply(await gateRequest(req(delivery.marker)))).toContain("refused");
});

test("independent asks obey global minute and ten-minute limits without recharging duplicates", async () => {
  const debts = Array.from({ length: 4 }, (_, i) => ({ id: `limit-${i}`, at: new Date(clock - 1000).toISOString(), status: "penance", ruledAt: new Date(clock - 1000).toISOString(), items: [], penance: { description: "walk photo" } }));
  put({ ...disk(), debts });
  for (let i = 0; i < 3; i++) {
    expect(reply(await gateRequest(req(`ASK penance/limit-${i} excuse: ill`)))).toContain("Ask queued");
    expect(reply(await gateRequest(req(`ASK penance/limit-${i} excuse: ill`)))).toContain("pending");
    expect(reply(await gateRequest(req(`ASK penance/limit-${i + 1} excuse: ill`)))).toContain("limit");
    clock += 60_000;
  }
  expect(reply(await gateRequest(req("ASK penance/limit-3 excuse: ill")))).toContain("limit");
  expect(disk().asks).toHaveLength(3);
  clock += 420_000;
  expect(reply(await gateRequest(req("ASK penance/limit-3 excuse: ill")))).toContain("Ask queued");
});


test("invalid carrier with a known fresh delivery records incomplete without provider fallback", async () => {
  const delivery = await job();
  await api("delivery", { deliveryId: delivery.deliveryId, result: "delivered" });
  const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", "x-hygiene-ask-reservation": "invalid" }, body: JSON.stringify(req(delivery.marker, { prompt_cache_key: ENGINE, client_metadata: { thread_id: ENGINE, turn_id: "invalid-carrier" } })) }), "127.0.0.1");
  expect(response.status).toBe(200);
  expect(JSON.stringify(await response.json())).toContain("pending");
  expect(disk().asks[0].state).toBe("ruling-incomplete");
  expect(existsSync(join(ROOT, "provider-inputs"))).toBe(false);
});


test("checked hold failure refuses ASK admission without forwarding or reserving allowance", async () => {
  mkdirSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"));
  const decision = await gateRequest(req(`ASK ${SLOT} excuse: ill`));
  expect(decision.action).toBe("respond");
  expect(reply(decision)).toContain("could not be confirmed");
  expect(disk().asks ?? []).toHaveLength(0);
});

test("changed ruling instruction bytes refuse startup and intake without modifying the approved file", async () => {
  const changed = join(process.env.PROXY_STATE_DIR!, "changed-rules.txt");
  writeFileSync(changed, readFileSync(RULES, "utf8") + "\nchanged\n");
  process.env.HYGIENE_ASK_RULES_FILE = changed;
  expect((await api("capability")).body.intake).toBe(false);
  const child = Bun.spawn([process.execPath, "run", "src/server.ts"], { cwd: join(import.meta.dir, ".."), env: { ...process.env, PORT: "0", HEALTH_PORT: "0" }, stdout: "pipe", stderr: "pipe" });
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited).not.toBe(0);
  expect(stderr).toContain("ASK ruling instructions hash mismatch");
  expect(digest(readFileSync(RULES, "utf8"))).toBe("f4e38aa1aea63f4c56729c2b12fb6e2f15a7b6494cf307edd025e683a8af50b2");
});

test("malformed held-store shape preserves its bytes and refuses an ASK acknowledgement", async () => {
  const path = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
  const malformed = JSON.stringify({ held: { existing: "must not be dropped" }, wakes: [] });
  writeFileSync(path, malformed);
  expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: ill`)))).toContain("could not be confirmed");
  expect(readFileSync(path, "utf8")).toBe(malformed);
  expect(disk().asks ?? []).toHaveLength(0);
});


test("capability refuses cross-host consumer URLs and keeps machine-local loopbacks", async () => {
  const receipt = JSON.parse(readFileSync(process.env.HYGIENE_ASK_ROLLOUT_FILE!, "utf8"));
  for (const consumer of receipt.consumers) if (consumer.id.startsWith("arch/proxy")) consumer.url = "http://arch:3456";
  writeFileSync(process.env.HYGIENE_ASK_ROLLOUT_FILE!, JSON.stringify(receipt));
  expect((await api("capability")).body.intake).toBe(false);
  expect((await api("capability")).body.consumers).toEqual([]);
});

test("follower index registration fails closed and stores nothing when authority is unreachable", async () => {
  const delivery = await job();
  const before = JSON.stringify(disk());
  const index = join(process.env.PROXY_STATE_DIR!, "hygiene-ask-index.json");
  expect(existsSync(index)).toBe(false);
  process.env.HYGIENE_GATE_REMOTE = "http://127.0.0.1:1";
  const result = await api("index", { deliveryId: delivery.deliveryId, engineId: ENGINE });
  expect(result.status).not.toBe(200);
  expect(existsSync(index)).toBe(false);
  expect(JSON.stringify(disk())).toBe(before);
});

test("gym ruling binds the named late-cancelled plan and never moves or skips its siblings", async () => {
  const plan = (id: string, start: number, status = "planned") => ({ id, start: new Date(start).toISOString(), graceMin: 30, status, createdAt: new Date(clock - 4 * 3_600_000).toISOString(), log: status === "cancelled" ? [{ at: new Date(clock - 1000).toISOString(), action: "cancel" }] : [] });
  put({ ...disk(), gym: { plans: [plan("oldest", clock - 2 * 3_600_000), plan("exact", clock - 3_600_000, "cancelled")], sessions: [], checkins: [], syncedAt: new Date(clock).toISOString() } });
  expect(reply(await gateRequest(req("ASK gym/exact move: next morning sport")))).toContain("Ask queued");
  const ask = disk().asks[0];
  const reservation = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
  const auth = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "exact-plan" });
  expect((await api("rule", { binding: auth.body.binding, id: ask.id, verdict: "excuse", reason: "sport" })).status).toBe(200);
  expect(disk().gym.plans[0].skipped).toBeUndefined();
  expect(disk().gym.plans[1].skipped.reason).toBe("sport");
  expect(disk().gym.plans[1].start).toBe(new Date(clock - 3_600_000).toISOString());
  expect(disk().filled[SLOT]).toBeUndefined();
});

test("a changed gym occurrence goes stale and cannot retarget its saved ruling", async () => {
  const start = new Date(clock - 3_600_000).toISOString();
  put({ ...disk(), gym: { plans: [{ id: "changed", start, graceMin: 30, status: "planned", createdAt: start, log: [] }], sessions: [], checkins: [], syncedAt: new Date(clock).toISOString() } });
  expect(reply(await gateRequest(req("ASK gym/changed excuse: ill")))).toContain("Ask queued");
  const ask = disk().asks[0];
  const state = disk();
  state.gym.plans[0].log.push({ at: new Date(clock).toISOString(), action: "move", from: start, to: start });
  put(state);
  const result = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
  expect(result.status).toBe(409);
  expect(disk().asks[0].state).toBe("stale");
  expect(disk().gym.plans[0].skipped).toBeUndefined();
  expect((await api("jobs?machine=forge")).body.jobs).toHaveLength(0);
});


// Build round 2: each Medium is first run against signed head 8bcb1b81.
describe("build round 2", () => {
  test("E-M1 marked side compaction cannot finish a claimed ruling", async () => {
    const { delivery, binding, token } = await bound();
    expect((await api("claim", { binding })).status).toBe(200);
    const side = req("", { prompt_cache_key: ENGINE, input: [text(delivery.marker), { type: "compaction_trigger" }], client_metadata: {} });
    expect((await gateRequest(side)).action).toBe("respond");
    expect(disk().asks[0].state).toBe("delivered");
    expect(disk().asks[0].deliveries[0].failedAt).toBeUndefined();
    const reservation = disk().asks[0].deliveries[0].reservation;
    // Also test the real header-bearing executor entry while the ruling is active.
    const next = await executeReservedAsk(side, token);
    expect(next).toMatch(/pending|refused/);
    expect(disk().asks[0].deliveries[0].reservation).toEqual(reservation);
    expect(disk().asks[0].deliveries[0].failedAt).toBeUndefined();
    expect(existsSync(join(ROOT, "provider-inputs"))).toBe(false);
    expect((await api("rule", { binding, id: delivery.askId, verdict: "refuse", reason: "no grounds" })).status).toBe(200);
  });
  for (const claimed of [false, true]) test(`E-M2 superseded token preserves its ${claimed ? "claimed" : "unused"} replacement`, async () => {
    const delivery = await job();
    const body = { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" };
    const first = await api("reserve", body);
    const second = await api("reserve", body);
    let binding: any;
    if (claimed) {
      binding = (await api("authorize", { reservationToken: second.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "replacement" })).body.binding;
      expect((await api("claim", { binding })).status).toBe(200);
    }
    const before = JSON.stringify(disk());
    const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", "x-hygiene-ask-reservation": first.body.reservationToken }, body: JSON.stringify(req(delivery.marker, { prompt_cache_key: ENGINE, client_metadata: { thread_id: ENGINE, turn_id: "superseded" } })) }), "127.0.0.1");
    expect(response.status).toBe(200);
    expect(JSON.stringify(disk())).toBe(before);
    expect(existsSync(join(ROOT, "provider-inputs"))).toBe(false);
    if (!claimed) {
      const authorized = await api("authorize", { reservationToken: second.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "replacement" });
      expect(authorized.status).toBe(200); binding = authorized.body.binding;
    }
    expect((await api("rule", { binding, id: delivery.askId, verdict: "refuse", reason: "no grounds" })).status).toBe(200);
  });
  for (const joined of [false, true]) test(`E-M3 preserves ${joined ? "joined" : "separate-part"} report pointers and context-separated siblings on release`, async () => {
    const own = `ASK ${SLOT} excuse: I am ill`;
    const report = "<codex_delegation><source_thread_id>script:report</source_thread_id><input>SECRET_REPORT_BODY</input></codex_delegation>";
    const askMessage = text(own);
    askMessage.content = joined ? [{ type: "input_text", text: `${own}\n${report}` }] : [{ type: "input_text", text: own }, { type: "input_text", text: report }];
    expect(reply(await gateRequest(req("", { input: [text("context-separated sibling"), { role: "developer", content: "current context" }, askMessage] })))).toContain("Ask queued");
    const ask = disk().asks[0];
    const reservation = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
    const auth = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "release-reports" });
    expect((await api("rule", { binding: auth.body.binding, id: ask.id, verdict: "excuse", reason: "ill" })).status).toBe(200);
    const held = JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"), "utf8"));
    const released = held.wakes.map((w: any) => w.text ?? "").join("\n");
    expect(released).toContain("context-separated sibling");
    expect(released).toContain("(not from Alex) An agent or script report arrived");
    expect(released).toContain(`Ask ${ask.id}: excused`);
    expect(released).not.toContain("SECRET_REPORT_BODY");
  });
  test("E-M4 photo move version fences the old binding after the new due time without polling", async () => {
    put({ ...disk(), weighInStartsAt: new Date(clock - 2 * 3_600_000).toISOString() });
    const { delivery, binding } = await bound();
    expect((await api("claim", { binding })).status).toBe(200);
    expect((await moveRequest({ items: ["morning-teeth"], gym: false, time: new Date(clock + 10_000).toISOString(), otherDay: false }, "fixture")).ok).toBe(true);
    clock += 10_001;
    expect((await api("rule", { binding, id: delivery.askId, verdict: "excuse", reason: "old ruling" })).status).toBe(409);
    expect(disk().asks[0].state).toBe("stale");
    expect(disk().filled[SLOT]).toBeUndefined();
  });
  test("E-M5 invalid authority JSON returns fixed receipts on both HTTP entry points", async () => {
    const delivery = await job();
    expect((await api("index", { deliveryId: delivery.deliveryId, engineId: ENGINE })).status).toBe(200);
    writeFileSync(stateFile, "invalid JSON"); resetGateCache();
    for (const intake of ["1", "0"]) for (const path of ["/v1/responses", "/hygiene/gate"]) for (const header of [false, true]) {
      process.env.HYGIENE_ASK_INTAKE = intake;
      const response = await handleRequest(new Request(`http://localhost:3456${path}`, { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json", ...(header ? { "x-hygiene-ask-reservation": "invalid" } : {}) }, body: JSON.stringify(req(delivery.marker, { prompt_cache_key: ENGINE, client_metadata: {} })) }), "127.0.0.1");
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toMatch(/pending|refused/);
      expect(existsSync(join(ROOT, "provider-inputs"))).toBe(false);
    }
  });
  test("E-M6 wrapper-only and stamp-only outage photos retain image-only proof intent", async () => {
    for (const [i, stamp] of ["<image>", "[06:00 MST Thu Oct 8]"].entries()) {
      const message = { role: "user", content: [{ type: "input_text", text: stamp }, image(`wrapped-${i}`), ...(i === 0 ? [{ type: "input_text", text: "</image>" }] : [])] };
      deliverForOutage(req("", { input: [message] }), clock);
      const pending = Object.values(JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-unchecked.json"), "utf8")).pending) as any[];
      const photo = pending.find(p => p.url === image(`wrapped-${i}`).image_url);
      expect(photo.context.caption).toBe("image-only");
      const response = await handleRequest(new Request("http://localhost:3456/hygiene/recheck/v2", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json" }, body: JSON.stringify(photo) }), "127.0.0.1");
      expect(response.status).toBe(200);
      expect(disk().images).toHaveLength(i + 1);
      expect(disk().images[i].verdict).toBe("rejected");
    }
  });
  test("C-M1 moved photo admits a new occurrence while DELAY preserves its unchanged ask", async () => {
    const first = await admitted();
    expect((await moveRequest({ items: ["morning-teeth"], gym: false, time: new Date(clock + 60_000).toISOString(), otherDay: false }, "fixture")).ok).toBe(true);
    clock += 60_001;
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: revised circumstances`)))).toContain("Ask queued");
    expect(disk().asks[1].id).not.toBe(first.id);
  });
  test("C-M1 DELAY does not burn an unchanged occurrence's pending ask", async () => {
    const first = await admitted();
    expect(reply(await gateRequest(req("DELAY")))).toContain("delay");
    await api("pending");
    expect(disk().asks[0].state).not.toBe("stale");
    clock = Date.parse(disk().delay.until) + 1;
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: I am ill`)))).toContain("pending");
    expect(disk().asks).toHaveLength(1);
    expect(disk().asks[0].id).toBe(first.id);
  });
  test("C-M2 an unused delivered reservation expires into bounded recovery after reload", async () => {
    const delivery = await job();
    await api("delivery", { deliveryId: delivery.deliveryId, result: "delivered" });
    await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" });
    clock += 120_001; resetGateCache();
    await api("pending");
    expect(disk().asks[0].state).toBe("ruling-incomplete");
    expect(disk().asks[0].deliveries[0].failure).toBe("binding");
    clock += 60_000;
    expect((await api("jobs?machine=forge")).body.jobs[0].generation).toBe(2);
    expect(disk().asks).toHaveLength(1);
  });
});

// Additional required review regressions, captured before production changes.
describe("build round 2 low regressions", () => {
  test("C-L1 intake-off STATUS and bypassed batches keep ordinary delivery", async () => {
    await admitted();
    process.env.HYGIENE_ASK_INTAKE = "0";
    put({ ...disk(), filled: { [SLOT]: new Date(clock).toISOString() } });
    expect((await gateRequest(req("ASK STATUS"))).action).toBe("forward");
    process.env.HYGIENE_ASK_INTAKE = "1";
    put({ ...disk(), filled: {}, bypass: { ...disk().bypass, until: new Date(clock + 60_000).toISOString() } });
    const response = await gateRequest(req("", { input: [text("unblocked sibling"), text("ASK STATUS")] }));
    expect(response.action).toBe("forward");
    const path = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    expect(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).held : []).toHaveLength(0);
  });
  test("C-L3 bound token missing metadata and explicit side request never spend attempts", async () => {
    const { binding, token, delivery } = await bound();
    await api("claim", { binding });
    const response = await api("authorize", { reservationToken: token });
    expect(response.status).toBe(409);
    expect(disk().asks[0].state).toBe("delivered");
    expect(disk().asks[0].deliveries[0].failedAt).toBeUndefined();
    expect((await api("rule", { binding, id: delivery.askId, verdict: "refuse", reason: "no grounds" })).status).toBe(200);
  });
  test("C-L5 reason is scrubbed at admission before storage and job export", async () => {
    const secret = "sk-" + "a".repeat(48);
    expect(reply(await gateRequest(req(`ASK ${SLOT} excuse: medical ${secret}`)))).toContain("Ask queued");
    expect(readFileSync(stateFile, "utf8")).not.toContain(secret);
    expect(JSON.stringify((await api("jobs?machine=forge")).body)).not.toContain(secret);
  });
  test("C-L6 fallback holds carry the immutable ask id", async () => {
    const ask = await admitted();
    const held = JSON.parse(readFileSync(join(process.env.PROXY_STATE_DIR!, "hygiene-held.json"), "utf8")).held;
    expect(held.find((h: any) => h.key === ask.fallbackKey).askId).toBe(ask.id);
  });
  test("C-L8 a provider turn without tools is recorded as bad-call", async () => {
    const { token } = await bound();
    await executeReservedAsk(req("", { prompt_cache_key: ENGINE, client_metadata: { thread_id: ENGINE, turn_id: "turn-1" } }), token);
    expect(disk().asks[0].deliveries[0].failure).toBe("bad-call");
  });
});


test("DELAY adapter contract keeps an unreserved pending generation and creates no reservation", async () => {
  const delivery = await job();
  expect(reply(await gateRequest(req("DELAY")))).toContain("delay");
  const until = Date.parse(disk().delay.until);
  for (const at of [clock, Math.floor((clock + until) / 2), until - 1]) {
    clock = at;
    const pending = (await api("pending")).body.pending;
    expect(pending).toContainEqual({ askId: delivery.askId, slot: SLOT, state: "queued", generation: 1 });
    const before = JSON.stringify(disk().asks[0]);
    expect((await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" })).status).toBe(409);
    expect(JSON.stringify(disk().asks[0])).toBe(before);
    expect(disk().asks[0].deliveries[0].reservation).toBeUndefined();
    expect((await api("jobs?machine=forge")).body.jobs).toHaveLength(0);
  }
  clock = until + 1;
  expect((await api("jobs?machine=forge")).body.jobs[0].deliveryId).toBe(delivery.deliveryId);
  expect((await api("reserve", { deliveryId: delivery.deliveryId, generation: 1, owner: OWNER, machine: "forge" })).status).toBe(200);
});

test("adapter distinguishes manual handoff from reserve-retry states using existing pending state", async () => {
  const delivery = await job();
  let current = delivery;
  for (let generation = 1; generation <= 4; generation++) {
    expect((await api("finish", { deliveryId: current.deliveryId, failure: "binding" })).status).toBe(200);
    if (generation < 4) {
      const incomplete = (await api("pending")).body.pending[0];
      expect(incomplete.state).toBe("ruling-incomplete");
      clock += [60_000, 120_000, 240_000][generation - 1];
      current = (await api("jobs?machine=forge")).body.jobs[0];
      expect(current.generation).toBe(generation + 1);
    }
  }
  expect((await api("pending")).body.pending).toContainEqual({ askId: delivery.askId, slot: SLOT, state: "ruling-failed", generation: 4 });
  const before = JSON.stringify(disk().asks[0]);
  expect((await api("reserve", { deliveryId: current.deliveryId, generation: 4, owner: OWNER, machine: "forge" })).status).toBe(409);
  expect(JSON.stringify(disk().asks[0])).toBe(before);
  expect((await api("jobs?machine=forge")).body.jobs).toHaveLength(0);
  expect((await api("jobs?machine=forge")).body.handoffs).toHaveLength(1);
  // A true occurrence change is absent from pending, not eligible for manual ruling.
  expect((await moveRequest({ items: ["morning-teeth"], gym: false, time: new Date(clock + 60_000).toISOString(), otherDay: false }, "fixture")).ok).toBe(true);
  expect((await api("pending")).body.pending).toHaveLength(0);
});

test("intake off keeps the base quick reply for ASK-shaped text during a photo check", async () => {
  process.env.HYGIENE_ASK_INTAKE = "0";
  const marker = join(process.env.PROXY_STATE_DIR!, "hygiene-checking.json");
  writeFileSync(marker, JSON.stringify({ pid: process.pid, until: Date.now() + 60_000 }));
  try {
    const decision = await gateRequest(req(`ASK ${SLOT} excuse: I am ill`));
    expect(decision).toEqual({ action: "respond", text: "📸 photo received, checking. This message is held; the chat wakes on its own once the gate unlocks." });
    expect(disk().asks).toBeUndefined();
    await flushWakes();
  } finally { rmSync(marker, { force: true }); }
});

// Switch-on blockers: first captured red on landed 5bd9baaf.
describe("switch-on blockers", () => {
  test("J-M4 exhausted handoff reaches Bubble through the real locked classifier before its ACK", async () => {
    let delivery = await job();
    for (let generation = 1; generation <= 4; generation++) {
      expect((await api("finish", { deliveryId: delivery.deliveryId, failure: "binding" })).status).toBe(200);
      if (generation < 4) {
        clock += [60_000, 120_000, 240_000][generation - 1];
        delivery = (await api("jobs?machine=forge")).body.jobs[0];
      }
    }
    const handoff = (await api("jobs?machine=forge")).body.handoffs[0];
    expect(handoff.text).toBe(`ASK ${delivery.askId} ${SLOT}`);
    expect(disk().asks[0].handoff.deliveredAt).toBeUndefined();
    const ordinary = req(handoff.text, { prompt_cache_key: OWNER });
    expect((await gateRequest(ordinary)).action).toBe("respond");
    expect((await gateRequest(req(`Explain this literal <codex_delegation> ${handoff.text}`, { prompt_cache_key: OWNER }))).action).toBe("respond");
    const before = JSON.stringify(disk());
    const heldPath = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    const heldBefore = readFileSync(heldPath, "utf8");
    process.env.HYGIENE_ASK_INTAKE = "0";
    // Today validates MCP provenance and this exact authority-issued handoff
    // before constructing a standalone operational report.
    const envelope = `<codex_delegation><source_thread_id>script:hygiene-ask-handoff</source_thread_id><input>${handoff.text}</input></codex_delegation>`;
    const request = req(envelope, { prompt_cache_key: OWNER });
    const gate = await gateRequest(request);
    expect(gate.action).toBe("forward");
    expect(readFileSync(heldPath, "utf8")).toBe(heldBefore);
    expect(JSON.stringify(disk())).toBe(before);
    expect((await api("jobs?machine=forge")).body.handoffs).toHaveLength(1);
    expect((await api("delivery", { deliveryId: handoff.deliveryId, result: "uncertain" })).status).toBe(200);
    expect(disk().asks[0].handoff.deliveredAt).toBeUndefined();
    const response = await handleRequest(new Request("http://localhost:3456/v1/responses", { method: "POST", headers: { authorization: "Bearer ask-test-key", "content-type": "application/json" }, body: JSON.stringify(request) }), "127.0.0.1");
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("forbidden provider prose");
    const providerInput = readFileSync(join(ROOT, "provider-inputs"), "utf8");
    expect(providerInput).toContain(handoff.text);
    expect(providerInput).not.toContain("I am ill");
    expect(providerInput).not.toContain("Explain this literal");
    expect(readFileSync(heldPath, "utf8")).toBe(heldBefore);
    expect(JSON.stringify(disk())).toBe(before);
    for (let retry = 0; retry < 2; retry++)
      expect((await api("delivery", { deliveryId: handoff.deliveryId, result: "delivered" })).status).toBe(200);
    expect((await api("jobs?machine=forge")).body.handoffs).toHaveLength(0);
    expect(disk().asks[0].state).toBe("ruling-failed");
    expect(disk().asks[0].generation).toBe(4);
    expect(disk().asks).toHaveLength(1);
    expect(disk().bypass.count).toBe(0);
  });
  test("S-M1 duplicate index failure before claim cannot finish the owning request", async () => {
    const { binding, token, delivery } = await bound();
    expect((await api("claim", { binding })).status).toBe(200); // Request A owns this run.
    const before = readFileSync(stateFile, "utf8");
    // A real local index persistence fault after B's successful authorization.
    const index = join(process.env.PROXY_STATE_DIR!, "hygiene-ask-index.json");
    mkdirSync(index);
    const receipt = await executeReservedAsk(req(delivery.marker, { prompt_cache_key: ENGINE, client_metadata: { thread_id: ENGINE, turn_id: "turn-1" } }), token);
    const after = readFileSync(stateFile, "utf8");
    expect(existsSync(join(ROOT, "provider-inputs"))).toBe(false);
    expect(after).toBe(before);
    expect(receipt).toContain("pending");
    rmSync(index, { recursive: true });
    expect((await api("rule", { binding, id: delivery.askId, verdict: "refuse", reason: "A completed its ruling" })).status).toBe(200);
    expect(disk().asks[0].generation).toBe(1);
    expect(disk().asks[0].deliveries[0].failedAt).toBeUndefined();
  });
  for (const layout of ["single", "multipart", "with-report", "joined-report", "stamped-joined-report", "inline-stamped-joined-report"] as const) test(`S-M2 preserves literal delegation sibling text (${layout}) in held storage and release`, async () => {
    const literal = "Explain why this parser rejects <codex_delegation> in the fixture";
    const lead = "A separate part of my question";
    const report = "<codex_delegation><source_thread_id>script:report</source_thread_id><input>SECRET_REPORT_BODY</input></codex_delegation>";
    const sibling = text(literal);
    const hasReport = layout.endsWith("report");
    const stamp = layout.startsWith("inline-stamped") ? "[06:00 PDT Thu Oct 8] " : layout.startsWith("stamped") ? "[06:00 PDT Thu Oct 8]\n" : "";
    if (layout.includes("joined")) sibling.content = [{ type: "input_text", text: `${lead}\n${literal}\n${stamp}${report}` }];
    else if (layout !== "single") sibling.content = [{ type: "input_text", text: lead }, { type: "input_text", text: literal }, ...(hasReport ? [{ type: "input_text", text: report }] : [])];
    expect(reply(await gateRequest(req("", { input: [sibling, text(`ASK ${SLOT} excuse: I am ill`)] })))).toContain("Ask queued");
    const ask = disk().asks[0];
    const heldPath = join(process.env.PROXY_STATE_DIR!, "hygiene-held.json");
    const held = JSON.parse(readFileSync(heldPath, "utf8")).held;
    const expected = layout === "single" ? literal : `${lead}\n${literal}`;
    expect(held.some((h: any) => h.text === expected)).toBe(true);
    const pointers = held.filter((h: any) => h.key.endsWith("/report"));
    expect(pointers).toHaveLength(hasReport ? 1 : 0);
    expect(held.some((h: any) => h.text.includes("SECRET_REPORT_BODY"))).toBe(false);
    const reservation = await api("reserve", { deliveryId: ask.deliveries[0].id, generation: 1, owner: OWNER, machine: "forge" });
    const authorized = await api("authorize", { reservationToken: reservation.body.reservationToken, promptCacheKey: ENGINE, threadId: ENGINE, turnId: "literal-sibling" });
    expect((await api("rule", { binding: authorized.body.binding, id: ask.id, verdict: "excuse", reason: "ill" })).status).toBe(200);
    const released = JSON.parse(readFileSync(heldPath, "utf8")).wakes.map((w: any) => w.text ?? "").join("\n");
    expect(released).toContain(literal);
    if (layout !== "single") expect(released).toContain(lead);
    expect(released.includes("(not from Alex) An agent or script report arrived")).toBe(hasReport);
    expect(released).not.toContain("SECRET_REPORT_BODY");
  });
});
