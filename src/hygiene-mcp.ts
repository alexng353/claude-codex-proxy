/**
 * Hygiene tools for the gym MCP server (gym-mcp.ts): read the gate, and excuse
 * (skip) or un-excuse one day's photo requirement when an agent judges Alex's
 * reason sound. Served by the already registered `gym` server, so no Codex
 * config change is needed.
 *
 * Bedtime approval/denial, the Screen Time settings tools and hygiene_move are restricted
 * to Bubble: the stamped engine must belong to Bubble's Today chat (hygiene-bubble.ts),
 * checked here before any request and again by the local route, never the Cairn
 * API. Other tools cannot mint a bypass or read its words. Status is rebuilt from
 * an allowlist of fields.
 *
 * `by` is the calling chat: Codex stamps `_meta.threadId` on every tools/call,
 * over anything a model writes (the model controls only `arguments`). Codex
 * spawns this process per thread with no thread id in its environment, so the
 * per-call stamp is the only identity there is. Without one, `by` says so.
 */
import { summarizeScreenTime } from "./hygiene-screen-time";
import { bubbleRefusal, isValidEngineId } from "./hygiene-bubble";
import { LOCK_FIELDS, describeLockLog } from "./hygiene-settings-lock";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { proxyBase } from "./gym-client";
import { PANTOPRAZOLE_ITEM, RECURRING_ITEMS } from "./hygiene";
import { dayKey, wallTime } from "./zone";

const ITEMS = RECURRING_ITEMS as readonly string[];
/** Today's items as the gate reports them: pantoprazole first only once it is configured (review r1). */
const itemsOf = (status: any): readonly string[] =>
  typeof status?.pantoprazoleStartsAt === "string" ? [PANTOPRAZOLE_ITEM, ...ITEMS] : ITEMS;
const DAY_TARGET = /^(\d{4}-\d{2}-\d{2})\/([a-z-]+)$/;

/** The only gate routes these tools may reach. */
export const ROUTES = {
  status: { method: "GET", path: "/hygiene/status" },
  askRule: { method: "POST", path: "/hygiene/asks/v1/manual-rule" },
  skip: { method: "POST", path: "/hygiene/skip" },
  unskip: { method: "POST", path: "/hygiene/unskip" },
  bedtimeApprove: { method: "POST", path: "/hygiene/bedtime/approve" },
  bedtimeDeny: { method: "POST", path: "/hygiene/bedtime/deny" },
  lockApprove: { method: "POST", path: "/hygiene/screen-time/change/approve" },
  lockDeny: { method: "POST", path: "/hygiene/screen-time/change/deny" },
  lockSet: { method: "POST", path: "/hygiene/screen-time/set" },
  lockPause: { method: "POST", path: "/hygiene/screen-time/pause" },
  lockReset: { method: "POST", path: "/hygiene/screen-time/passcode/reset" },
  lockStatus: { method: "GET", path: "/hygiene/screen-time/lock" },
  move: { method: "POST", path: "/hygiene/move" },
} as const;
export type Route = keyof typeof ROUTES;

const TARGET_PROPS = {
  target: { type: "string", description: `"YYYY-MM-DD/<item>" for a given gate-local day. Give target or item, not both.` },
  item: { type: "string", enum: [...RECURRING_ITEMS], description: "An item for today (the gate's local day, in the phone's zone)." },
} as const;

export const HYGIENE_TOOLS = [
  {
    name: "hygiene_ask_rule",
    description: "Bubble only: excuse or refuse one immutable held item ask. Uses its exact stored occurrence; never reschedules, creates a bypass or excuses siblings.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, verdict: { type: "string", enum: ["excuse", "refuse"] }, reason: { type: "string", minLength: 1, maxLength: 300 } }, required: ["id", "verdict", "reason"], additionalProperties: false },
  },
  ...["approve", "deny"].map(action => ({
    name: `bedtime_unlock_${action}`,
    description: `Bubble only: ${action} a pending Cairn bedtime permission request by id. Approval grants 15 minutes from now and is logged as a bypass with an open debt; denial grants nothing. Requests expire after 15 minutes.`,
    inputSchema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string", description: "Your reason for this decision." } }, required: ["id", "reason"], additionalProperties: false },
  })),
  ...["approve", "deny"].map(action => ({
    name: `screen_time_change_${action}`,
    description: `Bubble only: ${action} a pending Cairn Screen Time settings change request by id (Cairn's settings are read-only; Alex asks for one change at a time). Approval lets the phone make exactly that change within 15 minutes; it unlocks nothing and is not a bypass. Requests expire after 15 minutes.`,
    inputSchema: { type: "object", properties: { id: { type: "string" }, reason: { type: "string", description: "Your reason for this decision." } }, required: ["id", "reason"], additionalProperties: false },
  })),
  {
    name: "screen_time_set",
    description: "Bubble only: change one of Cairn's read-only Screen Time settings from here. Switches (bedtime_enabled, gate_enabled, adult_filter_enabled) take true/false, wake_minute takes 15-1365 (minutes after midnight). App picks are opaque to everyone but the phone, so late_apps, bedtime_allowlist and gate_keeps take \"pick\": Alex may choose those apps once on the phone. The phone applies it the next time Cairn is open or wakes, within 24 hours; a newer value for the same field replaces this one.",
    inputSchema: {
      type: "object",
      properties: {
        field: { type: "string", enum: [...LOCK_FIELDS] },
        value: { type: ["boolean", "integer", "string"], description: "true/false, a wake minute, or \"pick\"." },
        reason: { type: "string", description: "Why, in one line; logged." },
      },
      required: ["field", "value", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "screen_time_passcode_reset",
    description: "Bubble only: Cairn turns its offline Screen Time passcode off after 10 failed tries. This turns it back on (the phone clears its count on its next status read). Logged with your reason.",
    inputSchema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false },
  },
  {
    name: "screen_time_pause",
    description: "Bubble only: pause (paused: true) or resume (false) every Cairn Screen Time lock. While paused, bedtime unlocks (BYPASS, the bedtime shield's Emergency, an approved request, the free unlock) and the adult-filter BYPASS count no bypass and no debt, and screen_time_set or an approval cannot turn bedtime_enabled, gate_enabled or adult_filter_enabled back on; pausing withdraws such a turn-on the phone has not applied. It changes no switch on the phone (use screen_time_set for that) and does not pause the hygiene photo gate. Logged with your reason.",
    inputSchema: { type: "object", properties: { paused: { type: "boolean" }, reason: { type: "string", description: "Why, in one line; logged." } }, required: ["paused", "reason"], additionalProperties: false },
  },
  {
    name: "screen_time_lock_status",
    description: "Cairn's Screen Time settings lock: whether the locks are paused, recent change requests and their outcomes, whether the offline passcode is set (never the code or its hash), resets, and the passcode uses and failed tries the phone reported. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hygiene_status",
    description:
      "Alex's hygiene gate today: its state, each photo item's status (outstanding, due later, excused, paused, credited or not due), what locks now, skips, the bypass count and how many debts are open. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hygiene_skip",
    description:
      "Excuse one day's photo requirement so it never locks the gate. Use it only when you judge Alex's reason sound (sick, injured, an emergency, no shower where he is), the same standard as a justified BYPASS ruling; a later time today is Cairn's Move, not a skip. Logged with your chat and reason, and shown in gate status. Gym plans: gym_plan_skip.",
    inputSchema: {
      type: "object",
      properties: {
        ...TARGET_PROPS,
        reason: { type: "string", description: "Why, in one line, e.g. 'Alex has a fever, no shower tonight'." },
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "hygiene_unskip",
    description: "Undo a skip made by mistake: the requirement is due again.",
    inputSchema: {
      type: "object",
      properties: { ...TARGET_PROPS, reason: { type: "string", description: "Optional, logged only." } },
      additionalProperties: false,
    },
  },
  {
    name: "hygiene_move",
    description:
      "Bubble only, at Alex's request: move one of today's hygiene photo requirements (or today's gym plan) to later today, exactly like his Cairn Move button or a LATER reply. Same limits: each item moves at most twice a day, counting his own moves; the time must be later than now and than the item's current due time, before midnight (last night's shower and night teeth: before 04:00); penances and missed gym plans never move. Only while the gate is clear: a photo that locks now, or an open BYPASS, is Alex's. Never a bypass: a move not kept by its deadline is charged as a debt. Logged with your chat and reason.",
    inputSchema: {
      type: "object",
      properties: {
        item: { type: "string", maxLength: 40, description: "pantoprazole (or pill), teeth, morning teeth, night teeth, shower, weight, creatine, walk, morning or gym." },
        to: { type: "string", maxLength: 40, description: "24-hour HH:MM on the gate's local day (hygiene_status shows its zone), 6:30pm, or ISO 8601 with an offset." },
        reason: { type: "string", description: "Alex's request, in one line; logged." },
      },
      required: ["item", "to", "reason"],
      additionalProperties: false,
    },
  },
] as const;

export const HYGIENE_TOOL_NAMES: readonly string[] = HYGIENE_TOOLS.map((t) => t.name);

type Reply = { status: number; body: any };
export type Fetcher = (route: Route, body?: Record<string, unknown>) => Promise<Reply>;

/** Talks to the local proxy exactly like gymCall: loopback, PROXY_API_KEY when set. */
export const gateFetch: Fetcher = async (route, body) => {
  const { method, path } = ROUTES[route];
  const key = process.env.PROXY_API_KEY;
  const reply = await fetch(`${proxyBase()}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await reply.text();
  try {
    return { status: reply.status, body: JSON.parse(text) };
  } catch {
    return { status: reply.status, body: { error: text.slice(0, 300) } };
  }
};

let fetcher: Fetcher = gateFetch;
/** For tests. */
export function setHygieneFetcher(next: Fetcher = gateFetch): void {
  fetcher = next;
}

/** The calling chat as stamped on this call (Codex `_meta.threadId` or bound Antigravity engine), or null. */
export function callingChat(meta: unknown): string | null {
  const id = (meta as { threadId?: unknown } | null | undefined)?.threadId;
  if (typeof id !== "string") return null;
  const t = id.trim();
  return isValidEngineId(t) ? t : null;
}

/** What the gate records as `by`: the chat when Codex stamped one, else a label marked unattributed. */
export function byLabel(chat: string | null): string {
  return chat ? `chat:${chat}` : `${(process.env.GYM_BY || "mcp").slice(0, 60)} (unattributed)`;
}

export function logPath(): string {
  const dir =
    process.env.PROXY_STATE_DIR ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "claude-codex-proxy");
  return join(dir, "hygiene-mcp.jsonl");
}

function log(entry: Record<string, unknown>): void {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    mkdirSync(dirname(logPath()), { recursive: true });
    appendFileSync(logPath(), `${line}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`hygiene-mcp: log write failed: ${(error as Error).message}`);
  }
  // Codex keeps MCP stderr in its own log.
  console.error(`hygiene-mcp: ${line}`);
}

/** The gate's local day now, from its own status (`now` and `zone`), never this process's clock zone. */
export function gateDay(status: any): string | null {
  const ms = Date.parse(status?.now);
  if (!Number.isFinite(ms) || typeof status?.zone !== "string") return null;
  return dayKey(ms, status.zone);
}

type Item = { item: string; status: string; at?: string; by?: string; reason?: string; label?: string };

const slotItem = (slot: string) => slot.split("/")[1]?.replace(/-walk-start$/, "-walk") ?? slot;
const slotDay = (slot: string) => slot.split("/")[0];
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** Today's view, rebuilt from allowlisted fields only. */
export function summarize(status: any) {
  const day = gateDay(status) ?? "unknown";
  const outstanding = list(status?.outstanding);
  const dueToday = list(status?.dueToday);
  const skips = list(status?.skips);
  const proofs = list(status?.lastProofs);
  const cancellations = status?.cancellations && typeof status.cancellations === "object" ? status.cancellations : {};
  const suspensions = list(status?.suspensions);
  const onDay = (r: any, item: string) => typeof r?.slot === "string" && slotDay(r.slot) === day && slotItem(r.slot) === item;
  const items: Item[] = itemsOf(status).map((item) => {
    const skip = skips.find((s) => s?.day === day && s?.item === item);
    if (skip) return { item, status: "excused", at: str(skip.at), by: str(skip.by), reason: str(skip.reason) };
    if (cancellations[item] || suspensions.some((s) => s?.item === item)) return { item, status: "paused" };
    const now = outstanding.find((r) => onDay(r, item));
    if (now) return { item, status: "outstanding", label: str(now.label) };
    const later = dueToday.find((r) => onDay(r, item));
    if (later) return { item, status: "due later", label: str(later.label) };
    // lastProofs keeps the newest five accepted photos, so an older credit reads as "not due".
    const proof = [...proofs].reverse().find((p) => onDay(p, item));
    if (proof) return { item, status: "credited", at: str(proof.at) };
    return { item, status: "not due" };
  });
  const labels = (rs: any[]) => rs.map((r) => `${str(r?.label) ?? "?"} [${str(r?.slot) ?? "?"}]`);
  return {
    screen_time: summarizeScreenTime(status?.screen_time),
    day,
    zone: str(status?.zone) ?? null,
    now: str(status?.now) ?? null,
    state: str(status?.state) ?? "unknown",
    items,
    locksNow: labels(outstanding),
    dueLater: labels(dueToday),
    skips: skips.map((s) => ({ target: str(s?.target), by: str(s?.by), reason: str(s?.reason), at: str(s?.at) })),
    bypassCount: typeof status?.bypass?.count === "number" ? status.bypass.count : null,
    openDebts: Array.isArray(status?.openDebts) ? status.openDebts.length : null,
  };
}

export function describeSummary(s: ReturnType<typeof summarize>): string {
  let clock = "";
  const ms = s.now ? Date.parse(s.now) : NaN;
  if (Number.isFinite(ms) && s.zone) {
    const w = wallTime(ms, s.zone);
    clock = ` ${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
  }
  const lines = [`Gate ${s.state}; ${s.day}${clock} ${s.zone ?? ""}`.trimEnd()];
  for (const i of s.items)
    lines.push(
      `${i.item}: ${i.status}${i.label ? ` (${i.label})` : ""}${i.by ? ` by ${i.by}` : ""}${i.reason ? `: ${i.reason}` : ""}${i.status === "credited" && i.at ? ` at ${i.at}` : ""}`,
    );
  lines.push(`Locks now: ${s.locksNow.length ? s.locksNow.join("; ") : "nothing"}`);
  if (s.dueLater.length) lines.push(`Due later today: ${s.dueLater.join("; ")}`);
  lines.push(`Bypasses: ${s.bypassCount ?? "?"}; open debts: ${s.openDebts ?? "?"}`);
  if (s.screen_time) {
    const t = s.screen_time;
    lines.push(`Screen Time ${t.stale ? "stale" : "current"}; device ${t.device_id}; build ${JSON.stringify(t.build)}; received ${t.received_at}; authorization ${t.authorization}; zone ${t.time_zone}; bedtime ${t.bedtime_enabled}; late/full/wake minutes ${t.late_start_minute}/${t.full_start_minute}/${t.wake_minute}; late app/category/web counts ${t.late_app_count}/${t.late_category_count}/${t.late_web_count}; allowlist app/category/web counts ${t.allowlist_app_count}/${t.allowlist_category_count}/${t.allowlist_web_count}; scheduled ${t.scheduled_at ?? "never"}; adult filter enabled ${t.adult_filter_enabled}, applied ${t.adult_filter_applied}; phone-reported unlock ${t.adult_filter_unlock_until ?? "none"}.`);
  }
  return lines.join("\n");
}

type Result = { text: string; isError: boolean; structuredContent?: Record<string, unknown> };

async function resolveTarget(args: Record<string, unknown>): Promise<{ target: string } | { error: string }> {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  const item = typeof args.item === "string" ? args.item.trim() : "";
  if (target && item) return { error: "give target or item, not both" };
  // Pantoprazole is an item only once the gate reports it configured; until then it is refused
  // exactly as main refused it, after a read-only status check.
  const named = target ? DAY_TARGET.exec(target)?.[2] : item;
  let known = ITEMS;
  let status: Awaited<ReturnType<Fetcher>> | undefined;
  if (named === PANTOPRAZOLE_ITEM) {
    status = await fetcher("status");
    if (status.status < 400) known = itemsOf(status.body);
  }
  if (target) {
    const m = DAY_TARGET.exec(target);
    if (!m || !known.includes(m[2]))
      return { error: `target must be YYYY-MM-DD/<item> with item one of ${known.join(", ")} (gym plans: gym_plan_skip)` };
    return { target };
  }
  if (!item) return { error: "give target or item" };
  if (!known.includes(item)) return { error: `item must be one of ${known.join(", ")}` };
  status ??= await fetcher("status");
  if (status.status >= 400) return { error: status.body?.error ?? `gate status failed (${status.status})` };
  const day = gateDay(status.body);
  if (!day) return { error: "the gate did not report its local day" };
  return { target: `${day}/${item}` };
}

export async function callHygieneTool(name: string, args: Record<string, unknown>, meta?: unknown): Promise<Result> {
  const chat = callingChat(meta);
  const by = byLabel(chat);
  const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 300) : "";
  // The target once known, so a call that throws is still logged with it.
  let target: string | undefined;
  const done = (r: Result, extra: Record<string, unknown> = {}) => {
    log({
      tool: name, chat, by, ...(target ? { target } : {}), ...(reason ? { reason: reason.slice(0, 120) } : {}), ...extra,
      ok: !r.isError, ...(r.isError ? { error: r.text.slice(0, 200) } : {}),
    });
    return r;
  };
  try {
    switch (name) {
      case "hygiene_ask_rule": {
        if (!chat || typeof args.id !== "string" || !/^[a-zA-Z0-9_-]{1,96}$/.test(args.id) || !["excuse", "refuse"].includes(String(args.verdict)) || typeof args.reason !== "string" || !args.reason.trim() || args.reason.trim().length > 300)
          return done({ text: "A calling chat, ask id, excuse/refuse and reason (1–300 chars) are required", isError: true });
        target = args.id;
        // The authority resolves the stamped engine to its stable Today owner, never an argument.
        const r = await fetcher("askRule", { id: args.id, verdict: args.verdict, reason: args.reason.trim(), by });
        return done({ text: r.body?.receipt ?? r.body?.error ?? "Item ruling unavailable", isError: r.status !== 200 });
      }
      case "bedtime_unlock_approve":
      case "bedtime_unlock_deny": {
        const refused = bubbleRefusal(by, "only Bubble may decide a bedtime request");
        if (refused) return done({ text: refused.error, isError: true });
        if (typeof args.id !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(args.id) || !reason)
          return done({ text: "id and reason are required", isError: true });
        target = args.id;
        const r = await fetcher(name === "bedtime_unlock_approve" ? "bedtimeApprove" : "bedtimeDeny", { id: target, reason, by });
        if (r.status >= 400 || r.body?.ok === false) return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true });
        return done({ text: r.body?.message ?? "done", isError: false });
      }
      case "screen_time_change_approve":
      case "screen_time_change_deny":
      case "screen_time_set":
      case "screen_time_passcode_reset":
      case "screen_time_pause": {
        const refused = bubbleRefusal(by, "only Bubble may change Cairn's Screen Time settings");
        if (refused) return done({ text: refused.error, isError: true });
        if (!reason) return done({ text: "a reason is required", isError: true });
        let route: Route;
        let body: Record<string, unknown>;
        if (name === "screen_time_set") {
          target = typeof args.field === "string" ? args.field : undefined;
          route = "lockSet";
          body = { field: args.field, value: args.value, reason, by };
        } else if (name === "screen_time_passcode_reset") {
          route = "lockReset";
          body = { reason, by };
        } else if (name === "screen_time_pause") {
          if (typeof args.paused !== "boolean") return done({ text: "paused must be true or false", isError: true });
          target = args.paused ? "pause" : "resume";
          route = "lockPause";
          body = { paused: args.paused, reason, by };
        } else {
          if (typeof args.id !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(args.id)) return done({ text: "id is required", isError: true });
          target = args.id;
          route = name === "screen_time_change_approve" ? "lockApprove" : "lockDeny";
          body = { id: target, reason, by };
        }
        const r = await fetcher(route, body);
        if (r.status >= 400 || r.body?.ok === false) return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true }, { status: r.status });
        return done({ text: r.body?.message ?? "done", isError: false }, { status: r.status });
      }
      case "screen_time_lock_status": {
        const r = await fetcher("lockStatus");
        if (r.status >= 400) return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true });
        return done({ text: describeLockLog(r.body), isError: false, structuredContent: r.body });
      }
      case "hygiene_status": {
        const r = await fetcher("status");
        if (r.status >= 400) return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true });
        const s = summarize(r.body);
        return done({ text: describeSummary(s), isError: false, structuredContent: s });
      }
      case "hygiene_skip":
      case "hygiene_unskip": {
        const undo = name === "hygiene_unskip";
        // Refused before any gate call: a skip is a judgement, and its reason is the record.
        if (!undo && !reason) return done({ text: "a skip needs a reason", isError: true });
        const resolved = await resolveTarget(args);
        if ("error" in resolved) return done({ text: resolved.error, isError: true });
        target = resolved.target;
        const r = await fetcher(undo ? "unskip" : "skip", { target, by, ...(reason ? { reason } : {}) });
        if (r.status >= 400 || r.body?.ok === false)
          return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true }, { status: r.status });
        return done({ text: `${r.body?.message ?? "done"} (gate ${r.body?.gate?.state ?? "?"})`, isError: false }, { status: r.status });
      }
      case "hygiene_move": {
        const refused = bubbleRefusal(by, "only Bubble may move a hygiene item");
        if (refused) return done({ text: refused.error, isError: true });
        const item = typeof args.item === "string" ? args.item.trim() : "";
        const to = typeof args.to === "string" ? args.to.trim() : "";
        if (!item || !to || item.length > 40 || to.length > 40 || !reason) return done({ text: "item, to and a reason are required", isError: true });
        target = `${item}@${to}`;
        // The body names only the stamped chat: a `by` in the model's arguments is never read.
        const r = await fetcher("move", { item, to, reason, by });
        if (r.status >= 400 || r.body?.ok === false) return done({ text: r.body?.error ?? `failed (${r.status})`, isError: true }, { status: r.status });
        return done({ text: r.body?.message ?? "moved", isError: false }, { status: r.status });
      }
      default:
        return done({ text: `unknown tool ${name}`, isError: true });
    }
  } catch (error) {
    // Refused, timed out: still one audit line with the calling chat (message only, no stack).
    return done({ text: `gate unreachable: ${String((error as Error)?.message ?? error).slice(0, 180)}`, isError: true });
  }
}
