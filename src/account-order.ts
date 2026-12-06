/**
 * Automatic account order for unpinned turns (q proxy-account-auto-order).
 *
 * Alex, Dec 5 2026: "just have it flip automatically at 90% and if both accounts
 * are high usage just have it automatically use the one with lower usage".
 *
 * Only the accounts named in `CLAUDE_ACCOUNT_ORDER` take part; its first name is
 * the base and the order breaks ties. Unlisted accounts keep their old place
 * behind every listed one (accounts.ts). An account can lead only when it can
 * serve now (caps, rate limits, auth) and, unless it is the base, its login is
 * verifiably present. A chat pinned to an account keeps it (sessions.ts).
 *
 * Usage is a range per account (accounts.ts weeklyRange): a fresh reading is
 * exact; one older than USAGE_FRESH_MS is only a lower bound until its reset,
 * because weekly usage only rises until then; a window past its reset is 0;
 * no reading in the window is 0..100. A challenger takes over only when its
 * highest possible usage plus the margin is at or below the lead's lowest:
 * - the lead at or above the threshold (90%): a 1-point margin, so the lower
 *   account wins (the threshold flip, and "both high, use the lower one"), but
 *   two readings of the same whole percent never flip;
 * - the lead below it: the base stays; any other lead yields only to an account
 *   at least HYSTERESIS_POINTS (5) lower, which is how the base comes back after
 *   its reset. Readings move 1-2 points between 12-minute probes, so 5 points
 *   is clear of that noise and still half the headroom at 90.
 * Every usage-driven move waits MIN_DWELL_MS (30 min, two-plus probe cycles)
 * after the last flip. A lead that can't serve is replaced at once; the account
 * it left for that reason takes its place back once it can serve again and the
 * dwell has passed, so an on/off rate limit can't flap. A lead with no reading
 * at all in its window gives way to the base.
 *
 * The lead lives in `<state>/account-order.json`, shared by both handoff slots.
 * A flip is decided again under a lock (never waited on: a busy lock keeps the
 * recorded lead for this turn and records on a later one) and queues one notice.
 * `startOrderNotices` sends each to Bubble through Today's `today` target, the
 * auth warnings' path, keyed with `--client-message-id`, oldest first.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { tryLock, unlock, withLock } from "./filelock";
import { stateDir } from "./sessions";

export const AUTO_ORDER_AT = 90;
export const HYSTERESIS_POINTS = 5;
export const HIGH_MARGIN_POINTS = 1;
export const MIN_DWELL_MS = 30 * 60_000;
export const USAGE_FRESH_MS = 60 * 60_000;
/** An undelivered notice this old is dropped (and logged), but only after a delivery attempt. */
const NOTICE_TTL_MS = 24 * 60 * 60_000;

/** A listed account, in configured order: whether it may lead now, and its weekly usage range in percent. */
export type Part = { name: string; canLead: boolean; min: number; max: number; hasReading: boolean };
export type FlipReason = "threshold" | "lower" | "unknown" | "unavailable" | "available";
/** The last recorded flip: `lead` went first, `from` before it, under base order `base`. */
export type OrderState = { lead?: string; since?: number; base?: string; reason?: string; from?: string };
export type Flip = { from: string; to: string; reason: FlipReason };
export type Decision = { lead?: string; flip?: Flip };
export type OrderNotice = { id: string; at: number; text: string; attempts?: number };
type Saved = OrderState & { notices?: OrderNotice[] };

/**
 * The threshold from `CLAUDE_ACCOUNT_AUTO_ORDER`: unset means 90; `off` (or 0,
 * false, no) turns the rule off, leaving the base order; a number in (0, 100]
 * sets the threshold.
 */
export function autoOrderThreshold(): number | undefined {
  const raw = (process.env.CLAUDE_ACCOUNT_AUTO_ORDER ?? "").trim().toLowerCase();
  if (!raw) return AUTO_ORDER_AT;
  if (["off", "0", "false", "no"].includes(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 100 ? value : AUTO_ORDER_AT;
}

/** The account names in `CLAUDE_ACCOUNT_ORDER`, first occurrence kept. */
export function configuredOrder(): string[] {
  const names = (process.env.CLAUDE_ACCOUNT_ORDER ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  return [...new Set(names)];
}

/** Who leads when `lead` leads now, ignoring the dwell. */
function prefer(lead: Part, parts: Part[], threshold: number): Part {
  let best: Part | undefined;
  for (const part of parts) if (part !== lead && part.canLead && (!best || part.max < best.max)) best = part;
  if (!best) return lead;
  if (lead.min >= threshold) return best.max + HIGH_MARGIN_POINTS <= lead.min ? best : lead;
  if (lead === parts[0]) return lead;
  return best.max + HYSTERESIS_POINTS <= lead.min ? best : lead;
}

/** The lead as recorded: a flipped lead while it is listed, else the base. */
function recordedLead(parts: Part[], state: OrderState): Part {
  const flipped = state.lead !== undefined && state.lead !== state.base
    ? parts.find((part) => part.name === state.lead)
    : undefined;
  return flipped ?? parts[0];
}

/**
 * The account that leads now and the flip when it differs from the recorded
 * lead. `parts` is in configured order, `parts[0]` the base. No lead when no
 * listed account can lead (accounts.ts then uses the plain order).
 */
export function decideLead(parts: Part[], state: OrderState, now: number, threshold = AUTO_ORDER_AT): Decision {
  if (!parts.length) return {};
  const base = parts[0];
  const current = recordedLead(parts, state);
  const anchor = parts.find((part) => part.canLead);
  const settled = state.since === undefined || now - state.since >= MIN_DWELL_MS;
  let next: Part | undefined;
  let reason: FlipReason;
  if (!current.canLead) {
    reason = "unavailable";
    next = anchor && prefer(anchor, parts, threshold);
  } else if (current !== base && state.reason === "unavailable" && state.from !== undefined
    && parts.find((part) => part.name === state.from)?.canLead) {
    // The lead only took over because `from` couldn't serve; it can again. The
    // dwell applies, so an on/off rate limit can't flap with two notices a cycle.
    reason = "available";
    next = settled ? prefer(anchor!, parts, threshold) : current;
  } else if (current !== base && !current.hasReading && base.canLead) {
    reason = "unknown";
    next = base;
  } else {
    reason = current === base ? "threshold" : "lower";
    next = settled ? prefer(current, parts, threshold) : current;
  }
  if (!next) return {};
  return next === current ? { lead: next.name } : { lead: next.name, flip: { from: current.name, to: next.name, reason } };
}

function orderFile(): string {
  return join(stateDir(), "account-order.json");
}

/** The saved document; `bad` when the file exists but is not a JSON object. */
function load(): { saved: Saved; bad: boolean } {
  let text: string;
  try {
    text = readFileSync(orderFile(), "utf8");
  } catch {
    return { saved: {}, bad: false };
  }
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return { saved: data, bad: false };
  } catch {}
  return { saved: {}, bad: true };
}

function stateOf(saved: Saved): OrderState {
  const { lead, since, base, reason, from } = saved;
  return {
    ...(typeof lead === "string" ? { lead } : {}),
    ...(typeof since === "number" ? { since } : {}),
    ...(typeof base === "string" ? { base } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof from === "string" ? { from } : {}),
  };
}

function noticesOf(saved: Saved): OrderNotice[] {
  return Array.isArray(saved.notices)
    ? saved.notices.filter((n) => n && typeof n.id === "string" && typeof n.text === "string" && typeof n.at === "number")
    : [];
}

function writeSaved(saved: Saved): void {
  const file = orderFile();
  mkdirSync(stateDir(), { recursive: true });
  const next = `${file}.${process.pid}.next`;
  writeFileSync(next, JSON.stringify(saved));
  renameSync(next, file);
  cache = undefined;
}

/** A file we can't parse is kept for a person to read, never written over. */
function moveAside(now: number): void {
  const file = orderFile();
  const aside = `${file}.bad-${now}`;
  renameSync(file, aside);
  console.error(`Claude account order: ${file} was not valid JSON; moved it to ${aside}`);
}

let cache: { file: string; mtime: number; state: OrderState } | undefined;

/** The recorded lead; one stat per call, re-read only when the file changes. */
export function readOrderState(): OrderState {
  const file = orderFile();
  let mtime = -1;
  try { mtime = statSync(file).mtimeMs; } catch {}
  if (!cache || cache.file !== file || cache.mtime !== mtime) cache = { file, mtime, state: stateOf(load().saved) };
  return cache.state;
}

/** For tests and recovery: replace the recorded lead, keeping queued notices. */
export function writeOrderState(state: OrderState): void {
  withLock(`${orderFile()}.lock`, () => writeSaved({ ...state, notices: noticesOf(load().saved) }), 2000, false);
}

/** Flip notices not yet delivered, oldest first. */
export function orderNotices(): OrderNotice[] {
  return noticesOf(load().saved);
}

const pct = (part: Part | undefined) =>
  !part || !part.hasReading ? "unknown" : part.min === part.max ? `${part.min.toFixed(1)}%` : `at least ${part.min.toFixed(1)}%`;

function noticeText(flip: Flip, parts: Part[], threshold: number, at: number): string {
  const part = (name: string) => parts.find((p) => p.name === name);
  const [from, to] = [part(flip.from), part(flip.to)];
  const why = {
    threshold: `${flip.from} is at ${pct(from)} weekly (the auto order flips at ${threshold}%) and ${flip.to} is lower at ${pct(to)}`,
    lower: `${flip.to} is lower: ${pct(to)} weekly against ${flip.from} ${pct(from)}`,
    unknown: `${flip.from} has no weekly usage reading in its current window, so the configured order applies`,
    unavailable: `${flip.from} can't take new chats now (rate limited, over its cap, or not signed in); ${flip.to} is at ${pct(to)} weekly`,
    available: `${flip.to} can take chats again (${pct(to)} weekly); ${flip.from} only led while it couldn't`,
  }[flip.reason];
  const machine = hostname();
  const when = `${new Date(at).toISOString().slice(0, 16)}Z`;
  return `[from claude-codex-proxy, ${machine}] Claude proxy on ${machine}, ${when}: new unpinned chats now start on account ${flip.to} instead of ${flip.from}. Why: ${why}. Pinned chats keep their accounts. Nothing needed.`;
}

let recordFailureLogged = false;

/**
 * The account that leads among `parts` now. With `record`, a flip is decided
 * again under the lock against the file, recorded once with one notice. The
 * lock is never waited for: when it is busy or the write fails, the turn gets
 * the recorded lead (if it can lead) and a later turn records the flip. Without
 * `record` (`/accounts`), it only decides.
 */
export function chooseLead(parts: Part[], now: number, threshold: number, record = true): string | undefined {
  const state = readOrderState();
  const first = decideLead(parts, state, now, threshold);
  if (!first.flip || !record) return first.lead;
  const fallback = () => {
    const recorded = recordedLead(parts, state);
    return recorded.canLead ? recorded.name : first.lead;
  };
  const lock = `${orderFile()}.lock`;
  let held = false;
  try {
    mkdirSync(stateDir(), { recursive: true });
    held = tryLock(lock, false).held;
  } catch {}
  if (!held) return fallback();
  try {
    const loaded = load();
    if (loaded.bad) moveAside(now);
    const decision = decideLead(parts, stateOf(loaded.saved), now, threshold);
    if (!decision.flip) return decision.lead;
    const notice: OrderNotice = { id: randomUUID(), at: now, text: noticeText(decision.flip, parts, threshold, now) };
    writeSaved({
      lead: decision.lead,
      base: parts[0].name,
      since: now,
      reason: decision.flip.reason,
      from: decision.flip.from,
      notices: [...noticesOf(loaded.saved), notice],
    });
    console.error(`Claude account order: ${decision.flip.from} -> ${decision.flip.to} (${decision.flip.reason})`);
    return decision.lead;
  } catch (error) {
    if (!recordFailureLogged) {
      recordFailureLogged = true;
      console.error("Unable to record Claude account order:", (error as Error).message);
    }
    return fallback();
  } finally {
    unlock(lock);
  }
}

/** `(text, clientMessageId)`; true once Today accepted it (or already had it). */
export type NoticeSender = (text: string, clientMessageId: string) => Promise<boolean>;

/** Change the queue under the lock; a file we can't parse is left alone. */
function editNotices(edit: (notices: OrderNotice[]) => OrderNotice[]): void {
  try {
    withLock(`${orderFile()}.lock`, () => {
      const loaded = load();
      if (loaded.bad) return;
      writeSaved({ ...loaded.saved, notices: edit(noticesOf(loaded.saved)) });
    }, 500, false);
  } catch (error) {
    console.error("Unable to update account order notices:", (error as Error).message);
  }
}

/**
 * Deliver queued flip notices oldest first, each under its own fixed key. The
 * first failure stops the batch, so they never arrive out of order. A notice is
 * dropped only after at least one attempt and a day in the queue, and the drop
 * is logged with its text.
 */
export async function flushOrderNotices(send: NoticeSender): Promise<void> {
  const lease = `${orderFile()}.sender.lock`;
  try { mkdirSync(stateDir(), { recursive: true }); } catch {}
  if (!tryLock(lease, false).held) return;
  try {
    for (const notice of orderNotices()) {
      const attempts = notice.attempts ?? 0;
      if (attempts >= 1 && Date.now() - notice.at >= NOTICE_TTL_MS) {
        console.error(`Dropping account order notice ${notice.id} from ${new Date(notice.at).toISOString()} after ${attempts} failed attempts: ${notice.text}`);
        editNotices((all) => all.filter((n) => n.id !== notice.id));
        continue;
      }
      let sent = false;
      try { sent = await send(notice.text, `claude-codex-proxy-order-${notice.id}`); } catch {}
      if (sent) {
        editNotices((all) => all.filter((n) => n.id !== notice.id));
        continue;
      }
      editNotices((all) => all.map((n) => (n.id === notice.id ? { ...n, attempts: (n.attempts ?? 0) + 1 } : n)));
      break;
    }
  } finally {
    unlock(lease);
  }
}

/** One flush at a time; stopping waits for the one in flight. */
export function startOrderNotices(send: NoticeSender, intervalMs = 15_000): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> = Promise.resolve();
  const tick = () => {
    pending = flushOrderNotices(send).catch(() => {
      console.error("Unable to deliver account order notices");
    }).finally(() => {
      if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref(); }
    });
  };
  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); return pending; };
}

/** For tests. */
export function resetOrderCache(): void {
  cache = undefined;
  recordFailureLogged = false;
}
