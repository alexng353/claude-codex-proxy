import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyState, zonedTime, type GateState } from "../src/hygiene";
import { flushWakes, gateRequest, gateStatus, handleHygieneRoute, resetGateCache, setGateDeps } from "../src/hygiene-gate";
import type { ResponseInputItem, ResponsesRequest } from "../src/types";

// Review r1 (Dec 17): while pantoprazoleStartsAt is absent, every path must behave as main did.
const DAY = "2026-10-08";
const at = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return zonedTime(DAY, h * 60 + m);
};
const iso = (time: string) => new Date(at(time)).toISOString();
const THREAD = "01a10494-b499-7af3-986b-3c30d8c94b92";

let dir = "";
let clock = at("08:00");
const saved = { state: process.env.HYGIENE_GATE_STATE, proxy: process.env.PROXY_STATE_DIR, photos: process.env.HYGIENE_PHOTO_DIR, plate: process.env.PLATE_ACTIVITY_CONFIG };

function write(edit: (s: GateState) => void) {
  const s = emptyState(iso("05:00"));
  // Last night is proven, so only this morning's items can lock.
  s.filled["2026-10-07/shower"] = iso("05:00");
  s.filled["2026-10-07/night-teeth"] = iso("05:00");
  edit(s);
  writeFileSync(process.env.HYGIENE_GATE_STATE!, JSON.stringify(s));
  resetGateCache();
}
const stored = (): GateState => JSON.parse(readFileSync(process.env.HYGIENE_GATE_STATE!, "utf8"));
const route = async (path: string, body: unknown) => {
  const url = new URL("http://localhost/hygiene/" + path);
  return (await handleHygieneRoute(new Request(url, { method: "POST", body: JSON.stringify(body) }), url)) ?? new Response(null, { status: 404 });
};
const user = (text: string): ResponseInputItem =>
  ({ type: "message", role: "user", content: [{ type: "input_text", text }] }) as ResponseInputItem;
const assistant = (text: string): ResponseInputItem =>
  ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }) as ResponseInputItem;
const env = user("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>");
const request = (input: ResponseInputItem[]) =>
  ({
    model: "opus",
    prompt_cache_key: THREAD,
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user", turn_trigger: "composer" }) },
    input: [env, ...input],
  }) as unknown as ResponsesRequest;
const say = async (...input: ResponseInputItem[]) => gateRequest(request(input));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hygiene-pantoprazole-"));
  process.env.HYGIENE_GATE_STATE = join(dir, "hygiene-gate.json");
  process.env.PROXY_STATE_DIR = dir;
  process.env.HYGIENE_PHOTO_DIR = join(dir, "photos");
  process.env.PLATE_ACTIVITY_CONFIG = join(dir, "no-plate.json");
  clock = at("08:00");
  setGateDeps({
    now: () => clock,
    bypassWords: () => "maple river otter",
    wake: async () => "sent",
    classify: async () => ({ kind: "none", confidence: 0.9, reason: "test" }),
    dhash: async () => null,
    captureTime: async () => null,
    stripGps: async (image) => image,
  });
});
afterEach(async () => {
  await flushWakes();
  setGateDeps({});
  resetGateCache();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => {
  const put = (key: string, value: string | undefined) => (value === undefined ? delete process.env[key] : (process.env[key] = value));
  put("HYGIENE_GATE_STATE", saved.state);
  put("PROXY_STATE_DIR", saved.proxy);
  put("HYGIENE_PHOTO_DIR", saved.photos);
  put("PLATE_ACTIVITY_CONFIG", saved.plate);
});

describe("pantoprazoleStartsAt absent: as main", () => {
  test("F1: pill, pills and pantoprazole MOVE text reaches the chat", async () => {
    write((s) => {
      s.filled[`${DAY}/morning-teeth`] = iso("06:00");
    });
    for (const text of ["move pill to 9am", "MOVE pills 09:00", "move pantoprazole 9:30"])
      expect((await say(user(text))).action).toBe("forward");
  });

  test("F2: cancel is a 404 and skip is refused, and neither writes state", async () => {
    write(() => {});
    const before = readFileSync(process.env.HYGIENE_GATE_STATE!, "utf8");
    const cancel = await route("items/morning-pantoprazole/cancel", { reason: "no longer required" });
    expect(cancel.status).toBe(404);
    expect(await cancel.json()).toEqual({ error: "unknown recurring item" });
    const skip = await route("skip", { target: "2026-10-09/morning-pantoprazole", by: "chat:x", reason: "travel" });
    expect(skip.status).toBe(400);
    expect(await skip.json()).toEqual({
      ok: false,
      error:
        "target must be gym/<plan id> or YYYY-MM-DD/<item> with item one of morning-teeth, night-teeth, shower, morning-weight, morning-creatine, morning-walk",
    });
    expect(readFileSync(process.env.HYGIENE_GATE_STATE!, "utf8")).toBe(before);
  });

  test("F4: status carries no pantoprazole field", () => {
    write(() => {});
    expect("pantoprazoleStartsAt" in gateStatus()).toBe(false);
  });
});

describe("pantoprazoleStartsAt set", () => {
  test("F1: MOVE pill moves it", async () => {
    write((s) => {
      s.pantoprazoleStartsAt = iso("05:00");
      s.filled[`${DAY}/morning-teeth`] = iso("06:00");
    });
    const reply = await say(user("MOVE pill 09:00"));
    expect(reply.action).toBe("respond");
    expect(stored().moves?.map((m) => m.slot)).toEqual([`${DAY}/morning-pantoprazole`]);
  });

  test("F2: cancel and skip work once it is configured", async () => {
    write((s) => {
      s.pantoprazoleStartsAt = iso("05:00");
    });
    expect((await route("skip", { target: "2026-10-09/morning-pantoprazole", by: "chat:x", reason: "travel" })).status).toBe(200);
    expect(stored().skips?.map((s) => s.item)).toEqual(["morning-pantoprazole"]);
    expect((await route("items/morning-pantoprazole/cancel", { reason: "stopped" })).status).toBe(200);
    expect(stored().cancellations?.["morning-pantoprazole"]?.reason).toBe("stopped");
  });

  test("F3: the DELAY note names pantoprazole first when it was delayed", async () => {
    write((s) => {
      s.pantoprazoleStartsAt = iso("05:00");
    });
    clock = at("07:45");
    expect((await say(user("DELAY"))).action).toBe("respond");
    const next = await say(user("DELAY"), assistant("⏰"), user("summarise the agenda"));
    expect(next.action).toBe("forward");
    const sent = JSON.stringify(next.action === "forward" ? next.request.input : []);
    expect(sent).toContain(
      "Alex used DELAY to postpone his morning photos (pantoprazole and teeth, plus the weigh-in, creatine and outdoor walk when due) until 09:45.",
    );
  });

  test("F4: status carries the field", () => {
    write((s) => {
      s.pantoprazoleStartsAt = iso("05:00");
    });
    expect((gateStatus() as Record<string, unknown>).pantoprazoleStartsAt).toBe(iso("05:00"));
  });
});
