/**
 * Hygiene API for Cairn: submit a proof photo, read status, list and fetch
 * the daily photos. Contract: docs/hygiene-api.md.
 *
 * Auth is the Cairn relay's own: the caller's bearer token is checked with
 * the relay's GET /v1/whoami, so the proxy holds no Cairn secret. Phone,
 * admin and plate devices are allowed; agent devices are not, so no agent
 * can submit proofs. Results are cached by token hash for five minutes.
 */
import { weightReviews } from "./weight-worker";
import { proofReceiptTime } from "./hygiene-gate";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { addDays, localTime, parseMoveItems, type ProofKind } from "./hygiene";
import { adultFilterBypass, screenTimeReport, bedtimeAction, chargeMoves, refreshFaults, gateDisabled, gateStatus, moveRequest, noteDeviceZone, proofDays, proofFile, screenTimeLockStatus, settingsLockAction, shieldBypass, submitProof, type ProofTarget } from "./hygiene-gate";
import { parseScreenTime } from "./hygiene-screen-time";
import { passThrough, remoteGate } from "./hygiene-remote";

export const API_PREFIX = "/hygiene/api/v1";

const ALLOWED_ROLES = new Set(["phone", "admin", "plate"]);
const AUTH_TTL_MS = 5 * 60 * 1000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

export type Device = { id: string; name: string; role: string };
export type Authenticator = (token: string) => Promise<Device | null>;

function relayUrls(): string[] {
  const configured = process.env.HYGIENE_CAIRN_RELAYS;
  if (configured) return configured.split(",").map((u) => u.trim()).filter(Boolean);
  return ["https://truenas-scale.taildf19.ts.net:8787", "https://cairn.alexng.dev"];
}

/** Asks the relay who owns this token. Null for unknown or revoked tokens. */
export const relayAuthenticator: Authenticator = async (token) => {
  let lastError: unknown;
  for (const base of relayUrls()) {
    try {
      const reply = await fetch(new URL("/v1/whoami", base), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (reply.status === 401 || reply.status === 403) return null;
      if (!reply.ok) throw new Error(`relay answered ${reply.status}`);
      const body = (await reply.json()) as { device?: Device };
      return body.device ?? null;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no relay configured");
};

let authenticate: Authenticator = relayAuthenticator;
const authCache = new Map<string, { device: Device | null; until: number }>();

/** For tests. */
export function setAuthenticator(next: Authenticator = relayAuthenticator): void {
  authenticate = next;
  authCache.clear();
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function device(request: Request): Promise<Device | Response> {
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (!token) return json({ error: "unauthorized" }, 401);
  const key = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  let cached = authCache.get(key);
  if (!cached || cached.until <= now) {
    try {
      cached = { device: await authenticate(token), until: now + AUTH_TTL_MS };
    } catch {
      return json({ error: "relay unreachable; cannot check the token" }, 503);
    }
    // Unknown tokens are not cached, so a newly added device works at once.
    if (cached.device) authCache.set(key, cached);
  }
  if (!cached.device) return json({ error: "unauthorized" }, 401);
  if (!ALLOWED_ROLES.has(cached.device.role)) return json({ error: "forbidden for this device role" }, 403);
  return cached.device;
}

const TARGETS: Record<string, ProofTarget> = {
  shower: { kind: "shower" as ProofKind, slot: (s) => s.endsWith("/shower") },
  teeth_night: { kind: "teeth" as ProofKind, slot: (s) => s.endsWith("/night-teeth") },
  teeth_morning: { kind: "teeth" as ProofKind, slot: (s) => s.endsWith("/morning-teeth") },
  weight_morning: { kind: "weight" as ProofKind, slot: (s) => s.endsWith("/morning-weight") },
  creatine_morning: { kind: "creatine" as ProofKind, slot: (s) => s.endsWith("/morning-creatine") },
  // Either photo of the walk: the first starts it, one 15+ min later finishes it.
  walk_morning: { kind: "walk" as ProofKind, slot: (s) => s.endsWith("/morning-walk-start") || s.endsWith("/morning-walk") },
  // An unpaid penance's photo, judged against its description (Nov 3: Cairn had no way to
  // send one, only "send it in a chat").
  penance: { kind: "penance" as ProofKind, slot: (s) => s.startsWith("penance/") },
};

function decodeImage(body: { image?: unknown; media_type?: unknown }): { mediaType: string; bytes: Buffer } | null {
  if (typeof body.image !== "string" || !body.image) return null;
  const dataUrl = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(body.image);
  const mediaType = dataUrl?.[1] ?? (typeof body.media_type === "string" ? body.media_type : "image/jpeg");
  if (!/^image\/[a-zA-Z0-9.+-]+$/.test(mediaType)) return null;
  const bytes = Buffer.from(dataUrl?.[2] ?? body.image, "base64");
  return bytes.length ? { mediaType, bytes } : null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function status(who: Device) {
  const s = gateStatus();
  return {
    ...(s.adult_filter_unlock_until ? { adult_filter_unlock_until: s.adult_filter_unlock_until } : {}),
    ...(s.bedtime_unlock_until ? { bedtime_unlock_until: s.bedtime_unlock_until } : {}),
    ...(s.bedtime_full_from ? { bedtime_full_from: s.bedtime_full_from } : {}),
    bedtime_free: s.bedtime_free,
    enabled: s.enabled,
    state: s.state,
    badge: s.badge,
    now: s.now,
    zone: s.zone,
    // Absent outside a travel day and on older proxies; older Cairn builds ignore it.
    ...(s.travelDayUntil ? { travel_day_until: s.travelDayUntil } : {}),
    today: localTime(Date.parse(s.now)).day,
    outstanding: s.outstanding,
    due_today: s.dueToday,
    bypass: { count: s.bypass.count, active_until: s.bypass.activeUntil },
    delay: s.delay,
    moves: s.moves,
    max_moves_per_day: s.maxMovesPerDay,
    open_debts: s.openDebts,
    suspensions: s.suspensions,
    cancellations: s.cancellations,
    skips: s.skips,
    // Absent on proxies before the settings lock; older Cairn builds ignore it.
    // The passcode's hash goes only to phones, the devices that check it.
    screen_time_lock: screenTimeLockStatus(who.role === "phone"),
  };
}

/** Stop before buffering more than `limit` bytes, including on followers and chunked requests. */
async function boundedConfigBody(request: Request, limit = 4096): Promise<string | Response> {
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "body must be JSON" }, 400);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return json({ error: `body exceeds ${limit / 1024} KiB` }, 413);
      }
      chunks.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return json({ error: "body must be UTF-8 JSON" }, 400);
  } finally {
    reader.releaseLock();
  }
}

/** Cairn's settings-lock routes (hygiene-settings-lock.ts), each with its own body limit. */
const LOCK_ROUTES: Record<string, { action: "request" | "result" | "uses"; limit: number }> = {
  "/screen-time/change": { action: "request", limit: 4096 },
  "/screen-time/change/result": { action: "result", limit: 4096 },
  // Cairn keeps a report under 48 KiB; the largest the parser takes (50 full uses) still fits.
  "/screen-time/passcode-uses": { action: "uses", limit: 256 * 1024 },
};

/** Routes under /hygiene/api/v1. Null for other paths. */
export async function handleHygieneApi(request: Request, url: URL): Promise<Response | null> {
  if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) return null;
  const receivedAt = proofReceiptTime();
  const path = url.pathname.slice(API_PREFIX.length);
  let configBody: string | undefined;
  const lockRoute = request.method === "POST" ? LOCK_ROUTES[path] : undefined;
  if (request.method === "POST" && (path === "/screen-time/status" || path === "/adult-filter/bypass" || lockRoute)) {
    const bounded = await boundedConfigBody(request, lockRoute?.limit);
    if (bounded instanceof Response) return bounded;
    configBody = bounded;
    request = new Request(request, { body: bounded });
  }
  // Another machine holds the gate: it checks the token and keeps the proofs.
  const remote = remoteGate();
  if (remote) return passThrough(remote, request, url);
  const who = await device(request);
  if (who instanceof Response) return who;

  if (configBody !== undefined) {
    let body;
    try { body = JSON.parse(configBody); } catch { return json({ error: "body must be JSON" }, 400); }
    if (lockRoute) {
      // The kill switch stops new requests, never the record of what the phone did.
      if (gateDisabled() && lockRoute.action === "request") return json({ error: "hygiene gate is disabled" }, 503);
      const result = await settingsLockAction(lockRoute.action, body, `cairn:${who.id}`, who.role);
      return result.ok ? json({ ...result, gate: status(who) }) : json({ error: result.error }, result.statusCode);
    }
    if (path === "/screen-time/status") {
      const report = parseScreenTime(body);
      if (!report) return json({ error: "invalid Screen Time v1 report: required config fields only" }, 400);
      await screenTimeReport(report, who.id);
      return json({ ok: true });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "phrase"))
      return json({ error: "body must contain only phrase" }, 400);
    const result = await adultFilterBypass(body.phrase);
    return result.ok ? json({ ...result, gate: status(who) }) : json({ error: result.error }, result.statusCode);
  }

  if (path === "/weight-reviews" && request.method === "GET") return json(weightReviews());

  if (path === "/status" && request.method === "GET") {
    // Cairn sends the phone's IANA zone; the gate's days follow it (Alex travels).
    const zone = request.headers.get("x-device-time-zone");
    if (zone) await noteDeviceZone(zone);
    await refreshFaults();
    await chargeMoves();
    return json(status(who));
  }

  if ((path === "/bedtime/free" || path === "/bedtime/request" || path === "/bedtime/bypass") && request.method === "POST") {
    if (gateDisabled()) return json({ error: "hygiene gate is disabled" }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: "body must be JSON" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "body must be an object" }, 400);
    // The free unlock's day follows the phone's zone, as a status read does.
    const zone = path === "/bedtime/free" ? request.headers.get("x-device-time-zone") : null;
    if (zone) await noteDeviceZone(zone);
    const result = await bedtimeAction(path === "/bedtime/free" ? "free" : path === "/bedtime/request" ? "request" : "bypass", body, `cairn:${who.id}`);
    return result.ok ? json({ ...result, gate: status(who) }) : json({ error: result.error }, result.statusCode);
  }

  // Cairn's app-shield "Emergency" button (see shieldBypass).
  if (path === "/bypass" && request.method === "POST") {
    if (gateDisabled()) return json({ error: "hygiene gate is disabled" }, 503);
    let body: { minutes?: unknown; source?: unknown; at?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    if (typeof body?.minutes !== "number" || typeof body.source !== "string" || typeof body.at !== "string")
      return json({ error: "minutes (number), source and at (strings) are required" }, 400);
    const result = await shieldBypass({ minutes: body.minutes, source: body.source, at: body.at });
    if (!result.ok) return json({ error: result.error }, result.status);
    return json({ ...result, gate: status(who) });
  }

  // Cairn's Move button: the chat's MOVE/LATER (docs/hygiene-api.md). Never a bypass.
  if (path === "/move" && request.method === "POST") {
    if (gateDisabled()) return json({ error: "hygiene gate is disabled" }, 503);
    let body: { item?: unknown; to?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    if (typeof body?.to !== "string" || (body.item !== undefined && body.item !== null && typeof body.item !== "string"))
      return json({ error: "to (string) is required; item is an optional string" }, 400);
    const items = parseMoveItems(typeof body.item === "string" ? body.item.trim().split(/\s+/) : []);
    if (!items)
      return json({ error: "item must be teeth, morning teeth, night teeth, shower, weight, creatine, walk, morning, gym or all" }, 400);
    const result = await moveRequest({ ...items, time: body.to.slice(0, 40), otherDay: false }, `cairn:${who.name}`.slice(0, 80));
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ok: true, message: result.message, moved: result.moved, ...(result.plan ? { plan: result.plan } : {}), gate: status(who) });
  }

  if (path === "/proofs" && request.method === "POST") {
    if (gateDisabled()) return json({ error: "hygiene gate is disabled" }, 503);
    let body: { kind?: unknown; image?: unknown; media_type?: unknown; sent_at?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const target = typeof body.kind === "string" ? TARGETS[body.kind] : undefined;
    if (!target) return json({ error: "kind must be shower, teeth_night, teeth_morning, weight_morning, creatine_morning, walk_morning or penance" }, 400);
    const image = decodeImage(body);
    if (!image) return json({ error: "image must be base64 or a data: URL" }, 400);
    if (image.bytes.length > MAX_IMAGE_BYTES) return json({ error: "image is larger than 25 MB" }, 413);
    // When Alex pressed send: Cairn's queue may deliver a proof well after (the gate bounds it).
    let sentAt: number | undefined;
    if (body.sent_at !== undefined && body.sent_at !== null) {
      sentAt = parseSentAt(body.sent_at);
      if (sentAt === undefined)
        return json({ error: "sent_at must be an ISO time with Z or an offset, or epoch milliseconds as a number" }, 400);
    }
    const result = await submitProof(image, target, sentAt, receivedAt);
    return json({ ...result, gate: status(who) });
  }

  if (path === "/photos" && request.method === "GET") {
    const today = localTime(Date.now()).day;
    const to = url.searchParams.get("to") ?? today;
    const from = url.searchParams.get("from") ?? addDays(to, -29);
    if (!DAY.test(from) || !DAY.test(to) || from > to) return json({ error: "from and to must be YYYY-MM-DD, from <= to" }, 400);
    const days = proofDays(from, to).map(({ day, photos }) => ({
      day,
      photos: photos.map((p) => ({ ...p, url: `${API_PREFIX}/photos/${p.sha256}` })),
    }));
    return json({ from, to, days });
  }

  const photo = /^\/photos\/([0-9a-f]{64})$/.exec(path);
  if (photo && request.method === "GET") {
    const file = proofFile(photo[1]);
    if (!file) return json({ error: "not found" }, 404);
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return json({ error: "photo file is missing" }, 404);
    }
    const ext = file.split(".").pop()?.toLowerCase();
    const type = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic" }[ext ?? ""] ?? "application/octet-stream";
    return new Response(new Uint8Array(bytes), {
      headers: { "content-type": type, "cache-control": "private, max-age=31536000, immutable" },
    });
  }

  return json({ error: "not found" }, 404);
}

/** ISO 8601 with an explicit zone (what Cairn sends), so no reading depends on this machine's zone. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
/** Below this a number is epoch seconds (or nonsense), not milliseconds: refused, not misread as 1970. */
const MIN_EPOCH_MS = 1e11;

function parseSentAt(value: unknown): number | undefined {
  const ms =
    typeof value === "string" && ISO_WITH_ZONE.test(value)
      ? Date.parse(value)
      : typeof value === "number" && value >= MIN_EPOCH_MS
        ? value
        : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}
