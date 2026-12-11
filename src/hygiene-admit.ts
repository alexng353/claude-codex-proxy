/**
 * dhg3 M3: the admit routes (design-r5 §1.1, §3.1-3.4). Dispatched in app.ts before
 * `handleNativeRoute`, which answers 404 without PROXY_NATIVE_ENGINE; they keep its loopback
 * and bearer checks. Nothing calls them before M7.
 *
 * - `PUT  /native/v1/admit/image/<sha256>`: one image, idempotent, kept 7 days.
 * - `POST /native/v1/admit`: the decision (A1-A8, hygiene-gate.ts `admitDecision`).
 * - `POST /native/v1/admit/notes/release` and `POST /native/v1/admit/delivered`: the outbox ends a note owner (§10).
 * - `POST /native/v1/admit/plate/commit|release`: the outbox settles this machine's plate block (§11).
 * - `POST /native/v1/admit/permit|permit/commit|permit/abort|probe`: the permit (M2).
 * - `GET  /native/v1/capabilities`: the versions a daemon checks before enabling (§15.1).
 *
 * On a follower (HYGIENE_GATE_REMOTE) every route but plate hops to the authority's same
 * `/native/v1/...` route (§15.2) and keeps nothing; plate is this machine's own and never hops.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  AdmitAmbiguous,
  admitDecision,
  admitNotes,
  permitClose,
  permitProbe,
  permitRequest,
  statePath,
  type AdmitAnswer,
  type AdmitOrigin,
  type PermitBody,
} from "./hygiene-gate";
import { admitHop, gateRouteKey, HOP_HEADER, loopResponse, MACHINE_HEADER, remoteGate, type HopFailure, type HopReply } from "./hygiene-remote";
import { relayThread } from "./hygiene";
import { tryLock, unlock } from "./filelock";
import { refuseNonlocal } from "./pins";
import { admitDispatch, commitAdmitPlate, releaseAdmitPlate, renderAdmitPlate } from "./plate-activity";

export { daemonHeldPath } from "./hygiene-daemon-held";
import { daemonHoldSeq, dropDaemonHold } from "./hygiene-daemon-held";

export type AdmitBody = {
  thread: string;
  engineThread: string;
  dispatch: string;
  generation: number;
  epoch: number;
  origin: AdmitOrigin;
  human: { text: string; images: Array<{ part: number; sha256: string }> };
  sentAtMs?: number;
  reconcile: string[];
  previous?: string;
};
export type AdmitRefusal = { outcome: "admission_refused"; reason: "malformed" | "image_missing" | "not_image" | "too_large" | "sha_mismatch" };

const SHA256 = /^[0-9a-f]{64}$/;
const IMAGE_KEEP_MS = 7 * 86_400_000;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** The store's bound (M3 r2): a new image past it is refused before it is written. */
const IMAGE_STORE = { count: 2_000, bytes: 2 * 1024 * 1024 * 1024 };
let storeLimits = IMAGE_STORE;
const TEXT_MAX = 200_000;

export const imageDir = () => join(dirname(statePath()), "admit-images");
/**
 * The store's own lock (M4, R2-M2): scan, bound check and write/rename are one step across proxy
 * copies (two serve during a handoff). Not the state or permit lock: an upload never waits on a
 * decision. Beside the folder, so a scan never counts it.
 */
const storeLock = () => join(dirname(statePath()), "admit-images.lock");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The image's media type from its first bytes; null for anything that isn't a photo we check. */
function mediaType(bytes: Uint8Array): string | null {
  const b = (i: number) => bytes[i];
  const ascii = (from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString("latin1");
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (b(0) === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 3) === "GIF") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (/^ftyp(heic|heix|mif1|msf1)$/.test(ascii(4, 12))) return "image/heic";
  return null;
}

/** For tests: the store bound; null restores the default. */
export function setImageStoreLimitsForTests(limits: { count: number; bytes: number } | null): void {
  storeLimits = limits ?? IMAGE_STORE;
}

/** For tests: `listed` sees (and may change) the names a scan read; `scanned` runs after the bound check's scan, before the write. */
type ImageStoreHooks = { listed?: (names: string[]) => void; scanned?: () => void };
let storeHooks: ImageStoreHooks = {};
export function setImageStoreTestHooks(hooks: ImageStoreHooks): void {
  storeHooks = hooks;
}

/**
 * Drops stored images past 7 days; the survivors' count and bytes. Run under the store lock.
 * Throws when the store can't be read whole: an unknown total is never spare room (R2-M2). A
 * file gone between the listing and its stat or unlink (another copy pruned it) is skipped; an
 * expired file that can't be unlinked still counts.
 */
function pruneImages(now = Date.now()): { count: number; bytes: number } {
  const kept = { count: 0, bytes: 0 };
  let names: string[];
  try {
    names = readdirSync(imageDir());
  } catch (error) {
    if (missing(error)) return kept;
    throw error;
  }
  storeHooks.listed?.(names);
  for (const name of names) {
    const path = join(imageDir(), name);
    let stat;
    try {
      stat = statSync(path);
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    if (now - stat.mtimeMs >= IMAGE_KEEP_MS)
      try {
        unlinkSync(path);
        continue;
      } catch (error) {
        if (missing(error)) continue;
        console.error("native: could not prune an expired admit image:", (error as Error).message);
      }
    kept.count++;
    kept.bytes += stat.size;
  }
  return kept;
}

/** Expiry without an upload: best effort, and skipped while another copy holds the store (it is pruning). Never throws. */
function pruneIdle(): void {
  try {
    mkdirSync(dirname(storeLock()), { recursive: true, mode: 0o700 });
    if (!tryLock(storeLock(), false).held) return;
    try {
      pruneImages();
    } finally {
      unlock(storeLock());
    }
  } catch (error) {
    console.error("native: admit image prune failed:", (error as Error).message);
  }
}

/**
 * Stores one image under its sha256 (§3.1); idempotent, and a resend restarts its 7 days. Throws
 * (the route's 503 "Image store unavailable") when a scan fails. Another copy holding the store
 * is `busy` (the same 503) at once: the serving thread never waits for the lock (design-r5 P-19).
 */
export function admitImage(sha: string, bytes: Uint8Array): { ok: true } | { full: true } | { busy: true } | AdmitRefusal {
  if (!SHA256.test(sha)) return { outcome: "admission_refused", reason: "malformed" };
  if (bytes.length > IMAGE_MAX_BYTES) return { outcome: "admission_refused", reason: "too_large" };
  if (sha256(bytes) !== sha) return { outcome: "admission_refused", reason: "sha_mismatch" };
  if (!mediaType(bytes)) return { outcome: "admission_refused", reason: "not_image" };
  mkdirSync(imageDir(), { recursive: true, mode: 0o700 });
  if (!tryLock(storeLock(), false).held) return { busy: true };
  try {
    const path = join(imageDir(), sha);
    // The scan first, for a resend too: an unreadable store answers 503 and renews nothing.
    const kept = pruneImages();
    if (existsSync(path)) {
      const now = new Date();
      utimesSync(path, now, now);
      return { ok: true };
    }
    // A new image (or one the scan just expired): the bound, before anything is written.
    storeHooks.scanned?.();
    if (kept.count + 1 > storeLimits.count || kept.bytes + bytes.length > storeLimits.bytes) return { full: true };
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, bytes, { mode: 0o600 });
    renameSync(temporary, path);
    return { ok: true };
  } finally {
    unlock(storeLock());
  }
}

const str = (v: unknown, max = 256): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const int = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** An admit body, checked; null when malformed. `/` is refused in a dispatch: it splits evalIds. */
function admitBody(raw: any): AdmitBody | null {
  if (!raw || typeof raw !== "object") return null;
  if (!str(raw.thread) || !str(raw.engineThread) || !str(raw.dispatch) || raw.dispatch.includes("/")) return null;
  if (!int(raw.generation) || typeof raw.epoch !== "number" || !Number.isFinite(raw.epoch)) return null;
  const o = raw.origin;
  if (!o || !str(o.client) || !str(o.kind, 64)) return null;
  const rb = o.releasedBy;
  if (rb !== undefined && (typeof rb?.enrolled !== "boolean" || typeof rb?.verifiedPhone !== "boolean")) return null;
  const h = raw.human;
  if (!h || typeof h.text !== "string" || h.text.length > TEXT_MAX || !Array.isArray(h.images) || h.images.length > 16) return null;
  if (!h.images.every((i: any) => int(i?.part) && typeof i?.sha256 === "string" && SHA256.test(i.sha256))) return null;
  if (!Array.isArray(raw.reconcile) || raw.reconcile.length > 64 || !raw.reconcile.every((id: unknown) => str(id, 1024))) return null;
  if (raw.previous !== undefined && !str(raw.previous, 1024)) return null;
  if (raw.sentAtMs !== undefined && (typeof raw.sentAtMs !== "number" || !Number.isFinite(raw.sentAtMs))) return null;
  return {
    thread: raw.thread,
    engineThread: raw.engineThread,
    dispatch: raw.dispatch,
    generation: raw.generation,
    epoch: raw.epoch,
    origin: { client: o.client, kind: o.kind, ...(rb ? { releasedBy: { enrolled: rb.enrolled, verifiedPhone: rb.verifiedPhone } } : {}) },
    human: { text: h.text, images: h.images.map((i: any) => ({ part: i.part, sha256: i.sha256 })) },
    reconcile: raw.reconcile,
    ...(raw.previous !== undefined ? { previous: raw.previous } : {}),
    ...(raw.sentAtMs !== undefined ? { sentAtMs: raw.sentAtMs } : {}),
  };
}

/** The authority refused a hopped admission; the follower answers the same refusal. */
class HopRefused extends Error {
  constructor(readonly refusal: AdmitRefusal) {
    super(`authority refused: ${refusal.reason}`);
  }
}
/**
 * The authority answered a status the daemon classifies itself (design A-4: 401/403/404/405
 * capability lost, 408 ambiguous, 429 retry); the follower answers the same status and body.
 */
export class HopStatus extends Error {
  constructor(readonly hop: HopReply) {
    super(`authority answered ${hop.status}`);
  }
  response(): Response {
    return new Response(this.hop.body, { status: this.hop.status, headers: { "content-type": this.hop.contentType, ...(this.hop.retryAfter ? { "retry-after": this.hop.retryAfter } : {}) } });
  }
}
const REFUSALS = new Set(["malformed", "image_missing", "not_image", "too_large", "sha_mismatch"]);
const MACHINE = /^[A-Za-z0-9._-]{1,64}$/;

const parsed = (hop: HopReply): any => {
  try {
    return JSON.parse(new TextDecoder().decode(hop.body));
  } catch {
    return undefined;
  }
};

/** A3 on a follower: the normalized body to the authority; its answer, typed (§15.2). */
async function followAdmit(remote: string, body: AdmitBody): Promise<AdmitAnswer> {
  const hop = await admitHop(remote, "/native/v1/admit", { body: JSON.stringify(body), contentType: "application/json" });
  if (hop === "authority_misconfigured") {
    throw new HopStatus({
      status: 403,
      contentType: "application/json",
      body: new TextEncoder().encode(JSON.stringify({ error: "Gate authority origin misconfigured" })),
    });
  }
  if (typeof hop === "string") return { outcome: hop };
  const answer = parsed(hop);
  if (hop.status === 200) return typeof answer?.outcome === "string" ? (answer as AdmitAnswer) : { outcome: "authority_unknown" };
  if (answer?.outcome === "admission_refused" && REFUSALS.has(answer.reason)) throw new HopRefused({ outcome: "admission_refused", reason: answer.reason });
  if (hop.status === 500) throw new AdmitAmbiguous("authority: admission outcome unknown");
  if (hop.status >= 400 && hop.status < 500) throw new HopStatus(hop);
  throw new Error(`authority answered ${hop.status}`);
}

/**
 * `POST /native/v1/admit`: the typed answer (§3.4). Throws `AdmitAmbiguous` for a 500.
 * `hopped`: a follower sent it; its plate is the follower's, so none is rendered here.
 */
export async function admitRequest(raw: unknown, opts: { hopped?: boolean; machine?: string } = {}): Promise<AdmitAnswer | AdmitRefusal> {
  const body = admitBody(raw);
  if (!body) return { outcome: "admission_refused", reason: "malformed" };
  const remote = remoteGate();
  // Expiry without an upload (M3 r2): every admission on the authority prunes; at most 2000 entries, human rate.
  if (!remote) pruneIdle();
  const images: Array<{ part: number; sha256: string; url: string }> = [];
  // A follower stores no images: the authority reads its own store (A1-A2 need only the shas).
  if (remote) for (const image of body.human.images) images.push({ ...image, url: "" });
  else for (const image of body.human.images) {
    const path = join(imageDir(), image.sha256);
    if (!existsSync(path)) return { outcome: "admission_refused", reason: "image_missing" };
    const bytes = readFileSync(path);
    const type = mediaType(bytes);
    if (!type) return { outcome: "admission_refused", reason: "not_image" };
    images.push({ ...image, url: `data:${type};base64,${bytes.toString("base64")}` });
  }
  // R2-M1: read before deciding, so a hold written while this admission ran outlives its answer.
  const holdSeq = daemonHoldSeq(statePath());
  let answer: AdmitAnswer;
  try {
    answer = await admitDecision(
      {
        thread: body.thread,
        engineThread: body.engineThread,
        dispatch: body.dispatch,
        generation: body.generation,
        epoch: body.epoch,
        origin: body.origin,
        text: body.human.text,
        images,
        reconcile: body.reconcile,
        ...(body.previous !== undefined ? { previous: body.previous } : {}),
        ...(body.sentAtMs !== undefined ? { sentAtMs: body.sentAtMs } : {}),
        ...(opts.machine && MACHINE.test(opts.machine) ? { machine: opts.machine } : {}),
      },
      remote ? () => followAdmit(remote, body) : undefined,
    );
  } catch (error) {
    if (error instanceof HopRefused) return error.refusal;
    throw error;
  }
  // §9.2: the message was admitted and answered without a hold, so its release hint ends (M3 r2),
  // unless a newer generation, or a hold that raced this decision, holds it now (M4, R2-M1).
  if ((answer.outcome === "decision" && !answer.held) || answer.outcome === "superseded")
    dropDaemonHold(statePath(), body.thread, `cm:${body.dispatch}`, { generation: body.generation, seq: holdSeq });
  if (answer.outcome !== "decision" || answer.action !== "forward" || opts.hopped) return answer;
  // §11: plate is this machine's own, rendered after the decision (which may hop), never hopped.
  const plate = await renderAdmitPlate({
    thread: body.thread,
    dispatch: body.dispatch,
    evalId: `${body.thread}/${body.dispatch}/${body.generation}`,
    ...(body.previous !== undefined ? { previous: body.previous } : {}),
  });
  return plate === undefined ? answer : { ...answer, plate };
}

/** A permit request's body, checked; null when malformed (dhg3 §4.2). */
function permitBody(body: any): PermitBody | null {
  if (!body || (body.kind !== "release" && body.kind !== "lookup")) return null;
  if (body.thread !== undefined && (typeof body.thread !== "string" || !body.thread || body.thread.length > 256)) return null;
  const members = body.members ?? [];
  const shas = body.shas ?? [];
  if (!Array.isArray(members) || members.length > 64 || !Array.isArray(shas) || shas.length > 64) return null;
  if (!members.every((m: any) => typeof m?.evalId === "string" && m.evalId.length > 0 && m.evalId.length <= 1024)) return null;
  if (!shas.every((s: unknown) => typeof s === "string" && SHA256.test(s))) return null;
  return {
    kind: body.kind,
    ...(body.thread ? { thread: body.thread } : {}),
    ...(typeof body.epoch === "number" ? { epoch: body.epoch } : {}),
    members: members.map((m: any) => ({ evalId: m.evalId, outageForward: m.outageForward === true })),
    shas,
  };
}

const PERMIT_PATHS = ["/native/v1/admit/permit", "/native/v1/admit/permit/commit", "/native/v1/admit/permit/abort", "/native/v1/admit/probe"];
const NOTES_PATHS: Record<string, "release" | "delivered"> = {
  "/native/v1/admit/notes/release": "release",
  "/native/v1/admit/delivered": "delivered",
};
const PLATE_PATHS: Record<string, "commit" | "release"> = {
  "/native/v1/admit/plate/commit": "commit",
  "/native/v1/admit/plate/release": "release",
};
const shortText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 1024;
const IMAGE_PATH = /^\/native\/v1\/admit\/image\/([0-9a-f]{64})$/;
const refusalStatus = (r: AdmitRefusal) => (r.reason === "malformed" ? 400 : r.reason === "too_large" ? 413 : 422);

/** §15.1: the gate's versions; `plate` is always this machine's own. */
const GATE_VERSIONS = { admit: 4, permit: 3, probe: 1, journal: 3, notes: 4 } as const;
const PLATE_VERSION = 3;
const CAPABILITIES_TIMEOUT_MS = 10_000;

async function capabilities(): Promise<Record<string, unknown>> {
  const remote = remoteGate();
  if (!remote) return { ...GATE_VERSIONS, plate: PLATE_VERSION, dthreadRelayThread: relayThread() };
  // A follower takes the gate fields from the authority; without them a daemon cannot enable.
  const hop = await admitHop(remote, "/native/v1/capabilities", { method: "GET" }, CAPABILITIES_TIMEOUT_MS);
  const caps = typeof hop === "string" || hop.status !== 200 ? undefined : parsed(hop);
  const out: Record<string, unknown> = {};
  if (caps && typeof caps === "object")
    for (const key of [...Object.keys(GATE_VERSIONS), "dthreadRelayThread"]) if (Object.hasOwn(caps, key)) out[key] = caps[key];
  return { ...out, plate: PLATE_VERSION };
}

/** An authority answer, passed through unchanged (§15.2). */
const passed = (hop: HopReply) => new Response(hop.body, { status: hop.status, headers: { "content-type": hop.contentType } });
/** A route with no typed body of its own: the outbox retries a 503. */
const unavailable = (reason: HopFailure) => Response.json({ error: "Gate authority unavailable", reason }, { status: 503 });

/** Constant-time bearer check for `/native/v1/capabilities` and `/native/v1/admit*` only. */
function admitAuthorized(request: Request): boolean {
  const key = gateRouteKey();
  if (!key) return false;
  const expected = Buffer.from("Bearer " + key);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Every `/native/v1/admit*` route, or null for any other path. */
export async function handleAdmitRoute(request: Request, url: URL, peer?: string): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/native/v1/admit" && !path.startsWith("/native/v1/admit/") && path !== "/native/v1/capabilities") return null;
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  const image = IMAGE_PATH.exec(path);
  // The image route carries raw bytes, so refuseNonlocal's JSON content-type rule is skipped
  // there (checked as a read); its peer, Origin and Host checks are the same.
  const checked = image && request.method === "PUT" ? new Request(request.url, { method: "GET", headers: request.headers }) : request;
  const refusal = refuseNonlocal(checked, url, peer, "Admit");
  if (refusal) return refusal;
  if (!admitAuthorized(request)) return reply({ error: "Native engine daemon authentication required" }, 401);
  const remote = remoteGate();
  // A follower that receives a hop is pointed at by another follower: fail, never loop.
  if (remote && request.headers.has(HOP_HEADER)) return loopResponse();
  if (path === "/native/v1/capabilities") {
    if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405);
    return reply(await capabilities());
  }
  if (image) {
    if (request.method !== "PUT") return reply({ error: "Method not allowed" }, 405);
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/octet-stream") return reply({ error: "content-type must be application/octet-stream" }, 415);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (remote) {
      const hop = await admitHop(remote, path, { method: "PUT", body: bytes, contentType: "application/octet-stream" });
      return typeof hop === "string" ? unavailable(hop) : passed(hop);
    }
    try {
      const stored = admitImage(image[1], bytes);
      if ("full" in stored) return reply({ error: "Image store full" }, 503);
      if ("busy" in stored) return reply({ error: "Image store unavailable" }, 503);
      return "ok" in stored ? reply(stored) : reply(stored, refusalStatus(stored));
    } catch (error) {
      console.error("native: admit image failed:", (error as Error).message);
      return reply({ error: "Image store unavailable" }, 503);
    }
  }
  if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const body = await request.json().catch(() => null);
  if (path === "/native/v1/admit") {
    try {
      const answer = await admitRequest(body, {
        hopped: request.headers.has(HOP_HEADER),
        ...(request.headers.has(MACHINE_HEADER) ? { machine: request.headers.get(MACHINE_HEADER)! } : {}),
      });
      return answer.outcome === "admission_refused" ? reply(answer, refusalStatus(answer)) : reply(answer);
    } catch (error) {
      // §6.2: a throw inside the decision's save is ambiguous (500); anything else is untyped too.
      if (error instanceof HopStatus) return error.response();
      console.error("native: admit failed:", (error as Error).message);
      const ambiguous = error instanceof AdmitAmbiguous;
      return reply({ error: ambiguous ? "Admission outcome unknown" : "Admission failed" }, ambiguous ? 500 : 503);
    }
  }
  const notesOp = Object.hasOwn(NOTES_PATHS, path) ? NOTES_PATHS[path] : undefined;
  const plateOp = Object.hasOwn(PLATE_PATHS, path) ? PLATE_PATHS[path] : undefined;
  if (plateOp) {
    if (!shortText(body?.thread) || !shortText(body?.evalId) || !admitDispatch(body.thread, body.evalId))
      return reply({ error: "Invalid plate request" }, 400);
    // Local on every machine, a follower too: plate never hops (§11).
    try {
      return reply({ status: plateOp === "commit" ? commitAdmitPlate(body.thread, body.evalId) : releaseAdmitPlate(body.thread, body.evalId) });
    } catch (error) {
      // The outbox retries a 503 until the store answers.
      console.error(`native: admit plate ${plateOp} failed:`, (error as Error).message);
      return reply({ error: "Plate store unavailable" }, 503);
    }
  }
  if (notesOp) {
    if (!shortText(body?.thread) || !shortText(body?.evalId)) return reply({ error: "Invalid notes request" }, 400);
    // The notes live with the gate authority.
    if (remote) {
      const hop = await admitHop(remote, path, { body: JSON.stringify({ thread: body.thread, evalId: body.evalId }), contentType: "application/json" });
      return typeof hop === "string" ? unavailable(hop) : passed(hop);
    }
    try {
      return reply(await admitNotes(notesOp, body.thread, body.evalId));
    } catch (error) {
      // Release and delivered are idempotent: the daemon's outbox retries a 503.
      console.error(`native: admit ${notesOp} failed:`, (error as Error).message);
      return reply({ error: "Gate state unavailable" }, 503);
    }
  }
  if (!PERMIT_PATHS.includes(path)) return reply({ error: "Not found" }, 404);
  // Q3: a follower hops to the authority. Permit and probe answer a failure in their own
  // typed shape; commit and abort are retried by the daemon on a 503.
  if (remote) {
    const hop = await admitHop(remote, path, { body: JSON.stringify(body), contentType: "application/json" });
    if (typeof hop !== "string") return passed(hop);
    if (path === "/native/v1/admit/permit" && hop === "authority_misconfigured") {
      return reply({ error: "Gate authority origin misconfigured" }, 403);
    }
    return path === "/native/v1/admit/permit" || path === "/native/v1/admit/probe" ? reply({ ok: false, reason: hop }) : unavailable(hop);
  }
  try {
    if (path === "/native/v1/admit/probe") return reply(await permitProbe());
    if (path === "/native/v1/admit/permit") {
      const parsed = permitBody(body);
      return parsed ? reply(await permitRequest(parsed)) : reply({ error: "Invalid permit request" }, 400);
    }
    if (typeof body?.permit !== "string" || !body.permit || body.permit.length > 256) return reply({ error: "Invalid permit id" }, 400);
    return reply(await permitClose(body.permit));
  } catch (error) {
    console.error("native: permit route failed:", (error as Error).message);
    return reply({ error: "Gate state unavailable" }, 503);
  }
}
