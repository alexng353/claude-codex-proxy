/**
 * Automatic account order for unpinned turns (q proxy-account-auto-order).
 *
 * Alex, Dec 5 2026: "just have it flip automatically at 90% and if both accounts
 * are high usage just have it automatically use the one with lower usage".
 *
 * `CLAUDE_ACCOUNT_ORDER` stays the base order and the tie-breaker. Among the
 * accounts that can take a turn now (caps, rate limits, auth and logins are
 * applied first, in accounts.ts), the first one in the base order leads until
 * its weekly (seven_day) usage reaches the threshold; then the account with the
 * lowest usage leads. Once flipped, the lowest account keeps leading, so a reset
 * on the base account brings it back. Only new unpinned turns follow the lead;
 * a pinned chat keeps its account (sessions.ts) unless that account can't serve.
 *
 * Hysteresis, so readings near the line don't flap:
 * - HYSTERESIS_POINTS: an account takes over only when it is at least 5
 *   percentage points below the current lead. The usage probe reports whole
 *   percents every 12 minutes and Claude's own reports move by a point or two
 *   between readings, so 5 points is well clear of that noise, while still far
 *   below the 10-point headroom left at the 90% threshold.
 * - MIN_DWELL_MS: after a flip, no usage-driven flip for 30 minutes: at least
 *   two probe cycles, so one odd reading can't flip and flip back. Losing the
 *   lead (rate limit, cap, logout) moves at once: that is availability, not
 *   preference.
 *
 * Unknown usage (no reading yet, or none in USAGE_FRESH_MS: five missed probes)
 * is never trusted: if the base account or the current lead is unknown, the base
 * order applies, and an unknown account is never chosen to lead. A weekly window
 * whose reset time has passed counts as 0%.
 *
 * The lead and its time live in `<state>/account-order.json`, shared by both
 * handoff slots under a file lock, so a flip is decided and reported once. Each
 * flip queues one notice; `startOrderNotices` delivers it to Bubble through
 * Today's `today` target, the same path as the account auth warnings, keyed
 * with `--client-message-id` so a retry never posts twice.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { tryLock, unlock, withLock } from "./filelock";
import { stateDir } from "./sessions";

export const AUTO_ORDER_AT = 90;
export const HYSTERESIS_POINTS = 5;
export const MIN_DWELL_MS = 30 * 60_000;
export const USAGE_FRESH_MS = 60 * 60_000;
/** Undelivered notices older than this are dropped: stale news, not a flip now. */
const NOTICE_TTL_MS = 24 * 60 * 60_000;
const MAX_NOTICES = 20;

/** An account that can take a turn now, in base order; weeklyPercent undefined = unknown or stale. */
export type Candidate = { name: string; weeklyPercent?: number };
/** `lead` is the account that went first after the last flip; `base` the base account then. */
export type OrderState = { lead?: string; since?: number; base?: string; reason?: string; from?: string };
export type FlipReason = "threshold" | "lower" | "unknown" | "unavailable";
export type Flip = { from: string; to: string; reason: FlipReason };
export type Decision = { lead: string; flip?: Flip };
/** Red-commit shim: the round-2 test API over the round-1 rule (replaced in the fix). */
export const HIGH_MARGIN_POINTS = HYSTERESIS_POINTS;
export type Part = { name: string; canLead: boolean; min: number; max: number; hasReading: boolean };
export function decideLead(parts: Part[], state: OrderState, now: number, threshold = AUTO_ORDER_AT): Decision {
  return decideLeadR1(parts.map((p) => ({ name: p.name, weeklyPercent: p.hasReading && p.min === p.max ? p.min : undefined })), state, now, threshold);
}
export type OrderNotice = { id: string; at: number; text: string };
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

const known = (c: Candidate): c is Candidate & { weeklyPercent: number } => c.weeklyPercent !== undefined;

/** The known candidate with the lowest usage; ties go to the base order. */
function lowest(candidates: Candidate[]): Candidate | undefined {
  let best: Candidate | undefined;
  for (const c of candidates) if (known(c) && (!best || c.weeklyPercent < best.weeklyPercent!)) best = c;
  return best;
}

/** Who leads when `current` leads now, ignoring the dwell. */
function preferred(candidates: Candidate[], current: Candidate, threshold: number): Candidate {
  const base = candidates[0];
  if (current === base && base.weeklyPercent! < threshold) return base;
  const best = lowest(candidates)!;
  return best !== current && best.weeklyPercent! + HYSTERESIS_POINTS <= current.weeklyPercent! ? best : current;
}

/**
 * The account that leads now, and the flip when it differs from the last lead.
 * `candidates` is non-empty, in base order, and holds only available accounts.
 */
export function decideLeadR1(
  candidates: Candidate[],
  state: OrderState,
  now: number,
  threshold = AUTO_ORDER_AT,
): Decision {
  const base = candidates[0];
  const from = state.lead ?? base.name;
  const current = candidates.find((c) => c.name === state.lead);
  let next: Candidate;
  let reason: FlipReason;
  if (state.lead !== undefined && !current) {
    reason = "unavailable";
    next = known(base) ? preferred(candidates, base, threshold) : base;
  } else if (!known(base) || (current && !known(current))) {
    reason = "unknown";
    next = base;
  } else {
    const lead = current ?? base;
    reason = lead === base ? "threshold" : "lower";
    const settled = state.since === undefined || now - state.since >= MIN_DWELL_MS;
    next = settled ? preferred(candidates, lead, threshold) : lead;
  }
  return next.name === from ? { lead: next.name } : { lead: next.name, flip: { from, to: next.name, reason } };
}

function orderFile(): string {
  return join(stateDir(), "account-order.json");
}

function readSaved(): Saved {
  try {
    const data = JSON.parse(readFileSync(orderFile(), "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeSaved(saved: Saved): void {
  const file = orderFile();
  mkdirSync(stateDir(), { recursive: true });
  const next = `${file}.${process.pid}.next`;
  writeFileSync(next, JSON.stringify(saved));
  renameSync(next, file);
}

let cache: { mtime: number; saved: Saved; file: string } | undefined;

/** The saved lead, re-read only when the file changes (pickAccount runs on every turn). */
export function readOrderState(): OrderState {
  const file = orderFile();
  let mtime = -1;
  try { mtime = statSync(file).mtimeMs; } catch {}
  if (!cache || cache.file !== file || cache.mtime !== mtime) cache = { file, mtime, saved: readSaved() };
  const { lead, since, base } = cache.saved;
  return {
    ...(typeof lead === "string" ? { lead } : {}),
    ...(typeof since === "number" ? { since } : {}),
    ...(typeof base === "string" ? { base } : {}),
  };
}

/** For tests and recovery: replace the saved lead, keeping queued notices. */
export function writeOrderState(state: OrderState): void {
  withLock(`${orderFile()}.lock`, () => writeSaved({ ...state, notices: readSaved().notices ?? [] }), 2000, false);
}

/** Flip notices not yet delivered, oldest first. */
export function orderNotices(): OrderNotice[] {
  return (readSaved().notices ?? []).filter((n) => n && typeof n.id === "string" && typeof n.text === "string");
}

const pct = (value: number | undefined) => (value === undefined ? "unknown" : `${value.toFixed(1)}%`);

function noticeText(flip: Flip, candidates: Candidate[], threshold: number): string {
  const usage = (name: string) => candidates.find((c) => c.name === name)?.weeklyPercent;
  const why = {
    threshold: `${flip.from} is at ${pct(usage(flip.from))} weekly (the auto order flips at ${threshold}%) and ${flip.to} is lower at ${pct(usage(flip.to))}`,
    lower: `${flip.to} is now at least ${HYSTERESIS_POINTS} points lower: ${flip.to} ${pct(usage(flip.to))} weekly, ${flip.from} ${pct(usage(flip.from))}`,
    unknown: `weekly usage for ${candidates[0].name}${flip.from !== candidates[0].name ? ` or ${flip.from}` : ""} is unknown or older than ${USAGE_FRESH_MS / 60_000} min, so the configured order applies`,
    unavailable: `${flip.from} can't take turns now (rate limited, over its cap, or signed out); ${flip.to} is at ${pct(usage(flip.to))} weekly`,
  }[flip.reason];
  const machine = hostname();
  return `[from claude-codex-proxy, ${machine}] Claude proxy on ${machine}: new unpinned chats now start on account ${flip.to} instead of ${flip.from}. Why: ${why}. Pinned chats keep their accounts. Nothing needed.`;
}

let lockFailureLogged = false;

/**
 * The account that leads among `candidates` now. A flip is decided again under
 * the lock against the file, so two slots seeing the same readings record it
 * once, with one notice. When the lock or the disk fails, the turn still gets
 * the decision; the flip is recorded on a later turn.
 */
export function chooseLead(candidates: Candidate[], now: number, threshold: number): string {
  const baseName = candidates[0].name;
  const current = (): OrderState => {
    const state = readOrderState();
    // An edit to CLAUDE_ACCOUNT_ORDER (by Alex or Bubble) starts over from the new base.
    return state.base !== undefined && state.base !== baseName ? {} : state;
  };
  const first = decideLeadR1(candidates, current(), now, threshold);
  const saved0 = readOrderState();
  // Nothing to record: no flip, and no lead saved against an older base order.
  if (!first.flip && (saved0.lead === undefined || saved0.base === baseName)) return first.lead;
  try {
    return withLock(`${orderFile()}.lock`, () => {
      cache = undefined;
      const decision = decideLeadR1(candidates, current(), now, threshold);
      const saved = readSaved();
      if (!decision.flip) {
        // The base order was edited: start over from it, quietly (a person chose it).
        if (saved.lead !== undefined && saved.base !== baseName)
          writeSaved({ lead: decision.lead, base: baseName, notices: saved.notices ?? [] });
        return decision.lead;
      }
      const notices = [...(saved.notices ?? []), { id: randomUUID(), at: now, text: noticeText(decision.flip, candidates, threshold) }]
        .filter((n) => now - n.at < NOTICE_TTL_MS)
        .slice(-MAX_NOTICES);
      writeSaved({ lead: decision.lead, since: now, base: baseName, notices });
      console.error(`Claude account order: ${decision.flip.from} -> ${decision.flip.to} (${decision.flip.reason})`);
      return decision.lead;
    }, 2000, false);
  } catch (error) {
    if (!lockFailureLogged) {
      lockFailureLogged = true;
      console.error("Unable to record Claude account order:", (error as Error).message);
    }
    return first.lead;
  }
}

/** `(text, clientMessageId)`; true once Today accepted it (or already had it). */
export type NoticeSender = (text: string, clientMessageId: string) => Promise<boolean>;

/** Deliver each queued flip notice once; failed sends stay queued for the next tick. */
export async function flushOrderNotices(send: NoticeSender): Promise<void> {
  const lease = `${orderFile()}.sender.lock`;
  try { mkdirSync(stateDir(), { recursive: true }); } catch {}
  if (!tryLock(lease, false).held) return;
  try {
    for (const notice of orderNotices()) {
      if (Date.now() - notice.at >= NOTICE_TTL_MS) {
        drop(notice.id);
        continue;
      }
      let sent = false;
      try { sent = await send(notice.text, `claude-codex-proxy-order-${notice.id}`); } catch {}
      if (sent) drop(notice.id);
    }
  } finally {
    unlock(lease);
  }
}

function drop(id: string): void {
  try {
    withLock(`${orderFile()}.lock`, () => {
      const saved = readSaved();
      writeSaved({ ...saved, notices: (saved.notices ?? []).filter((n) => n?.id !== id) });
    }, 2000, false);
  } catch (error) {
    console.error("Unable to clear a delivered account order notice:", (error as Error).message);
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
  lockFailureLogged = false;
}
