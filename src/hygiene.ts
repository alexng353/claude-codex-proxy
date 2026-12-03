/**
 * Hygiene gate: the pure half. Time windows, requirement bookkeeping, turn
 * classification and every user-visible string live here so they can be
 * tested with an injected clock. Persistence, hashing and the vision call
 * live in hygiene-gate.ts and hygiene-proof.ts.
 *
 * Daily rules (America/Vancouver):
 * - Morning teeth arms at 05:00; the first gated turn after it is locked
 *   until a teeth photo passes.
 * - Morning weigh-in arms at 05:00 too, once `weighInStartsAt` is set: a
 *   photo of the bathroom scale's reading. DELAY postpones both morning
 *   photos together.
 * - Morning creatine (once `creatineStartsAt` is set) and a 15-minute
 *   outdoor walk (once `walkStartsAt` is set) arm at 05:00 as well. The
 *   walk is two outdoor photos at least 15 minutes apart by the time the
 *   gate checked them: chat attachments arrive without EXIF, so the camera
 *   clock can't be used. DELAY postpones every morning requirement.
 * - Night teeth (taken at or after 17:00) and a shower (any time that day)
 *   are due by midnight. If either is missing at 00:00 the gate locks until
 *   it is supplied. That overdue lock is separate from the next morning's
 *   teeth requirement: one photo fills one requirement.
 * - "BYPASS" plus the lock's three words (bypass-phrase.ts) opens the gate for
 *   an hour and opens a debt, which the model rules on and may turn into a
 *   penance photo requirement.
 * - "LATER 18:30" or "MOVE teeth 21:00" reschedules a photo requirement to
 *   later the same day: no bypass, no debt, at most twice per item per day.
 *   A move not kept by its deadline (midnight; 04:00 for last night's overdue
 *   shower and night teeth, which move only to before 04:00) becomes an open
 *   debt, like a BYPASS.
 * - Planned gym sessions (gym.ts): a plan with no Start at the gym in
 *   Uplifting by its start plus a grace locks until a qualifying session.
 */
import type { ScreenTimeSnapshot } from "./hygiene-screen-time";
import type { SettingsLockState } from "./hygiene-settings-lock";
import type { FixRef, FixStatus } from "./hygiene-fix";
import { createHash } from "node:crypto";
import type { BypassPhraseState } from "./bypass-phrase";
import { evaluateGym, gymDueToday, gymOutstanding, skipPlan, unskipPlan, type GymState } from "./gym";
import type { ResponseContentPart, ResponseInputItem, ResponsesRequest } from "./types";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { offsetAt, wallTime, zoneSource } from "./zone";
import { SIDE_CALL_MARKER as MARKER, isSideCall } from "./side-call.mjs";

export const TIME_ZONE = "America/Vancouver";
export const MORNING_MINUTE = 5 * 60;
export const NIGHT_TEETH_MINUTE = 17 * 60;
export const BYPASS_MS = 60 * 60 * 1000;
export const DELAY_MS = 2 * 60 * 60 * 1000;
/** DELAY is accepted from 05:00 until noon. */
export const DELAY_END_MINUTE = 12 * 60;
export const EXIF_MAX_AGE_MS = 30 * 60 * 1000;
/** Phone clocks drift; a capture time slightly in the future is not suspicious. */
export const EXIF_FUTURE_SLACK_MS = 10 * 60 * 1000;
/**
 * How long before the gate received it a Cairn proof's `sent_at` (when Alex pressed send) is
 * believed. Cairn keeps a proof while the gate is unreachable and sends it later; past this,
 * the gate's own clock decides, so a client claiming an old send can't make an old photo fresh.
 * Covers the longest outage so far (Nov 14, 2 h 36 min).
 */
export const SENT_AT_MAX_DELAY_MS = 3 * 60 * 60 * 1000;
/**
 * dHash bits (of 256) within which a photo counts as a copy of an earlier
 * accepted proof. Measured 2026-10-07 on 30 of Alex's photos: re-encoded or
 * resized copies landed 0-9 bits away (a few heavy edits 11-20); consecutive
 * burst frames, the closest a genuinely new photo gets, landed 10 or more.
 */
export const NEAR_DUPLICATE_BITS = 10;
export const MIN_CONFIDENCE = 0.6;
/** The outdoor walk's second photo counts this long after the first. */
export const WALK_MS = 15 * 60 * 1000;

export type ProofKind = "teeth" | "shower" | "weight" | "creatine" | "walk" | "penance";
export type ClassifiedKind = ProofKind | "none";

export type ImageVerdict =
  /** Passed and filled `slot`. */
  | "accepted"
  /** A genuine proof photo, but nothing was due that it could fill. */
  | "unneeded"
  | "duplicate"
  | "stale"
  /** Classified as something not currently needed, or not confident enough. */
  | "rejected";

/** What the gate indexes about an image. Accepted photos are also saved; see `file`. */
export type ImageRecord = {
  sha256: string;
  /** 256-bit difference hash as hex, or null when the image could not be decoded. */
  dhash: string | null;
  at: string;
  /** Recent follower receipt, metadata only; never used for proof credit or EXIF age. */
  receivedAt?: string;
  /**
   * Cairn only: when Alex pressed send, as the phone reported it, inside `SENT_AT_MAX_DELAY_MS`
   * and no later than `at`. EXIF age and held-travel eligibility use this time;
   * ordinary credit uses the processing date.
   */
  sentAt?: string;
  /** This writer validated capture versus effective send; absent on legacy records. */
  travelTimingValidated?: boolean;
  /**
   * A rejection the gate got wrong, set by hand. Display only: gate events say "later annulled"
   * (a rejected record already counts against nothing).
   */
  annulled?: { by: string; reason: string; at: string };
  /** The message the image arrived in; a replay of that message reuses this record. */
  source: { thread: string; key: string };
  kind: ClassifiedKind | null;
  verdict: ImageVerdict;
  slot?: string;
  reason?: string;
  /**
   * Seeded by hand (verified outside the gate). Blocks reuse of the photo but
   * never rewrites the history it already appeared in.
   */
  manual?: { verifier: string };
  /**
   * Paid an open penance from its stored verdict after the gate refused it by mistake
   * (POST /hygiene/images/:sha/credit-penance). Unlike `manual`, the photo stays withheld
   * from chats: its bytes may still be in a thread's history.
   */
  credited?: { by: string; reason: string; at: string };
  /** The classifier's probability for `kind`, when one ran. */
  confidence?: number;
  /** Where an accepted photo was saved (original bytes, EXIF intact). */
  file?: string;
  /** Where a refused proof photo is kept for a short time (location tags removed). */
  refusedFile?: string;
  /** The gate was locked (and not bypassed) when this photo was checked. */
  locked?: boolean;
  /** Original capture time; null means EXIF was absent at acceptance. */
  capturedAt?: string | null;
  /** New accepted weigh-ins are durable input for the Cairn delivery worker. */
  cairnWeightPending?: boolean;
  /**
   * A gym photo sent when no hygiene proof was due: never a hygiene proof, so
   * left out of the near-copy checks (gym-to-gym copies are judged within
   * 12 h on the gym check-ins instead). Lasts as long as the record.
   */
  gymOnly?: boolean;
  /** Weigh-ins: the scale reading as shown, e.g. "72.4 kg". */
  reading?: string;
};

export type Debt = {
  id: string;
  at: string;
  /** What the bypass skipped, as labels. */
  skipped: string[];
  /** Stable item keys captured when bypassed; absent in legacy debts. */
  items?: string[];
  /** Delayed shield reports infer item keys and may omit locks cleared since the tap. */
  itemsComplete?: boolean;
  reasonClass?: "gate_fault" | "other";
  item?: string;
  fixRef?: FixRef;
  /** "move": charged because a MOVE/LATER passed midnight unkept (`moveSlot`), not a BYPASS. */
  source?: "move" | "travel";
  travelSlot?: string;
  travelWindowId?: string;
  slots?: string[];
  slotCoverage?: Array<{ slot: string; at: string; source: "tap" | "report" | "proof" | "bypass" }>;
  /** Phone bedtime exception; its ruling cannot excuse or suspend a hygiene requirement. */
  bedtime?: true;
  /** Separate phone filter bypass; never excuses a hygiene requirement. */
  kind?: "adult-filter";
  moveSlot?: string;
  /** Move debts: when the gate charged it (after the midnight in `at`). */
  chargedAt?: string;
  /** Move debts: the moved time the skip ran from (to `at`, the midnight that ended it). */
  moveTo?: string;
  status: "open" | "justified" | "penance" | "paid";
  /** What a justified ruling skipped (gym/<plan> or <day>/<item>), so it can't re-arm. */
  skippedItems?: string[];
  /** Penances (penance/<debt id>) a justified ruling with skip retired, so they can't re-arm. */
  retiredPenances?: string[];
  reason?: string;
  ruledAt?: string;
  penance?: { description: string; setAt: string; paidAt?: string };
  /** Earlier verdicts a revision replaced, oldest first (POST /hygiene/debt/:id/revise). */
  history?: Array<{
    status: Debt["status"];
    reasonClass?: Debt["reasonClass"];
    reason?: string;
    ruledAt?: string;
    penance?: { description: string; setAt: string; paidAt?: string };
    revisedAt: string;
  }>;
};

export type HiddenNote = { thread: string; key: string; debtId: string; text: string };

export type SlotArm = { at: string; zone: string; ordinaryUntil: string; travelExemptWindowId?: string };
export type TravelWindow = { id: string; from: string; knownAt: string; to: string; heldSlots: string[] };
export type TravelSettlement = { slot: string; windowId: string; windowEnd: string; at: string; outcome: "charged" | "exempt"; why?: string; debtId?: string; paidLateAt?: string; resolution?: { kind: "paid-late"; at: string } };
export type GateState = {
  travelChargeFrom?: string;
  travelLedgerVersion?: 1;
  slotArms?: Record<string, SlotArm>;
  armsThrough?: string;
  zoneReportsThrough?: string;
  travelWindows?: TravelWindow[];
  lastTravelGrantAt?: string;
  skipIntervals?: Array<SlotSkip & { to?: string }>;
  travelSettled?: TravelSettlement[];
  version: 1;
  /** Requirements whose arm moment precedes this instant are never enforced. */
  startsAt: string;
  /**
   * First morning weigh-in to enforce (same rule as startsAt). Absent means
   * weigh-ins are off, so adding the check never locks an existing state.
   */
  weighInStartsAt?: string;
  /** First morning creatine photo to enforce; absent means off. */
  creatineStartsAt?: string;
  /** First morning outdoor walk to enforce; absent means off. */
  walkStartsAt?: string;
  cancellations?: Record<string, { at: string; reason: string }>;
  /**
   * Photo requirements excused for one day (gym plans keep theirs on the plan, GymPlan.skipped).
   * Added by a justified ruling or an agent relaying Alex; never by a keyword to the gate.
   */
  skips?: SlotSkip[];
  suspensions?: Array<{ item: string; at: string; debtId: string; fixRef: FixRef; resolvedAt?: string; notificationQueuedAt?: string; repairStatus?: FixStatus; receiptNoticeQueuedAt?: string }>;
  images: ImageRecord[];
  /** Requirement slot -> ISO time it was filled. */
  filled: Record<string, string>;
  /** BYPASS uses, the open window, and the current lock's three-word challenge (bypass-phrase.ts). */
  bypass: {
    count: number; until: string | null; history: string[];
    /** Hygiene-only starts once bedtime shares the accounting history; absent in legacy state. */
    hygieneHistory?: string[];
  } & BypassPhraseState;
  /** DELAY: one 2-hour postponement of the morning teeth photo per morning. */
  delay: { count: number; until: string | null; day: string | null; history: string[] };
  /** MOVE/LATER: photo requirements rescheduled within the day, oldest first. Absent until the first. */
  moves?: SlotMove[];
  debts: Debt[];
  notes: HiddenNote[];
  /**
   * Extra turn triggers to gate, for live verification with `codex exec`
   * (normally exempt). Leave empty in normal use.
   */
  extraGatedTriggers: string[];
  /**
   * The phone's time zone over time, as Cairn reports it (X-Device-Time-Zone on
   * GET /hygiene/api/v1/status). Oldest first; before the first entry, and
   * when absent, the gate runs on Vancouver time. `seenAt` is the last report
   * of that zone (refreshed at most hourly).
   */
  zones?: ZoneChange[];
  /** Planned gym sessions and what Uplifting reported (gym.ts). Absent until the first plan. */
  gym?: GymState;
  /**
   * Emergency bypasses reported by Cairn's app shield (POST /hygiene/api/v1/bypass),
   * keyed by source + tap time so an offline retry never opens a second window.
   */
  shieldBypasses?: ShieldBypass[];
  /** Latest received configuration per authenticated device, no report history. */
  screenTime?: ScreenTimeSnapshot[];
  /** Cairn's read-only Screen Time settings: change requests, the passcode hash, its uses. */
  settingsLock?: SettingsLockState;
  adultFilter?: { unlockUntil?: string } & BypassPhraseState;
  /** Phone-only bedtime grants; never opens the hygiene gate. */
  bedtime?: {
    unlockUntil?: string;
    freeUnlocks?: Array<{ id: string; by: string; at: string; until: string; zone: string; day: string }>;
    /** Retain receipts so an expired id can never become a new pending request on replay. */
    requests: Array<{
      id: string; reason: string; at: string; by: string;
      status: "pending" | "approved" | "denied";
      decidedAt?: string; decidedBy?: string; decisionReason?: string;
      unlockUntil?: string; debtId?: string; notificationQueuedAt?: string;
    }>;
  } & BypassPhraseState;
};

export type ShieldBypass = {
  source: string;
  /** When Alex tapped the shield button; the window runs from here. */
  at: string;
  until: string;
  /** The window opened the gate (it was locked and the window hadn't ended when reported). */
  applied: boolean;
  debtId: string | null;
  recordedAt: string;
};

/** Keep accounting history shared without attributing bedtime grants to hygiene coverage. */
export function recordBypass(state: GateState, at: string, scope: "hygiene" | "bedtime" | "adult-filter"): void {
  if (scope !== "hygiene") state.bypass.hygieneHistory ??= [...state.bypass.history];
  else state.bypass.hygieneHistory?.push(at);
  state.bypass.count++;
  state.bypass.history.push(at);
}

export function emptyState(startsAt: string): GateState {
  return {
    version: 1,
    startsAt,
    images: [],
    filled: {},
    bypass: { count: 0, until: null, history: [] },
    delay: { count: 0, until: null, day: null, history: [] },
    debts: [],
    notes: [],
    extraGatedTriggers: [],
  };
}

// ---- Time ----

// ---- The phone's zone (Alex travels: Jakarta Nov 14 to Dec 3, 2026) ----

/** One recorded zone; see GateState.zones. */
export type ZoneChange = { zone: string; from: string; seenAt?: string };

/** No slot armed this long after a recorded zone change is enforced (a travel day). */
export const TRANSIT_MS = 24 * 3_600_000;
/** A gap with no report before a change is forgiven too, but never more than this. */
const TRANSIT_GAP_MAX_MS = 48 * 3_600_000;
/** Zone changes closer together than this don't grant another travel day: flipping the phone's zone is not a way out. */
export const TRANSIT_COOLDOWN_MS = 7 * 86_400_000;
/**
 * Only a change that moves the clock this much is a travel day. A same-clock
 * alias (Canada/Pacific, America/Los_Angeles) or a one-hour hop is not: the
 * morning still happens at a normal hour. Picking a far city by hand on the
 * phone still gets one travel day; the 7-day cooldown is the only limit on that
 * (it is a self-imposed gate, and every change is logged).
 */
export const TRANSIT_MIN_SHIFT_MS = 3 * 3_600_000;

type ZoneEntry = { zone: string; from: number; seenAt: number };
let zoneHistory: ZoneEntry[] = [];
let transitWindows: Array<[number, number, number]> = [];
let grantsKnownAsOf = Infinity;
export function withGrantsKnownAt<T>(at: number, work: () => T): T {
  const previous = grantsKnownAsOf; grantsKnownAsOf = at;
  try { return work(); } finally { grantsKnownAsOf = previous; }
}

/** Whether `name` is a zone the system zone database has (never Intl's guess). */
export function knownZone(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,2}$/.test(name) || name.length > 64) return false;
  // posix/ and right/ are copies of the same zones under another name (right/ also counts leap seconds).
  if (/^(posix|right)\//.test(name)) return false;
  // Check the file first, so a made-up name never reaches the zone cache or its Intl fallback.
  if (!existsSync(join(process.env.TZDIR || "/usr/share/zoneinfo", name))) return false;
  const kind = zoneSource(name).kind;
  return kind === "tzif" || kind === "stale";
}

/**
 * `zone`, or Vancouver when `zone` shows Vancouver's clock at `ms`. Alex's phone reported
 * America/Cambridge_Bay for BC's permanent UTC-7 (Nov 3, old iOS tzdata), so only a real
 * offset change (Jakarta) moves the gate's day or grants a travel day. Judged at each report,
 * never ahead: the stored zone stays Vancouver, and if the reported zone's clock ever leaves
 * Vancouver's (Cambridge_Bay goes to UTC-6 on Mar 14 2027), that report records the change.
 * A lookahead would instead flip a phone still on the alias a month early (comb, Nov 3).
 */
export function canonicalZone(zone: string, ms: number): string {
  if (zone === TIME_ZONE || !Number.isFinite(ms)) return zone;
  return offsetAt(ms, zone).offsetMs === offsetAt(ms, TIME_ZONE).offsetMs ? TIME_ZONE : zone;
}

/**
 * Sets the zone history every time and day below follows. The gate calls it
 * whenever it loads or saves its state; tests call it directly.
 */
export function setZoneHistory(zones: ZoneChange[] | undefined, windows?: TravelWindow[]): void {
  zoneHistory = (zones ?? [])
    .map((z) => {
      const from = Date.parse(z.from);
      // A stored alias of Vancouver (recorded before canonicalZone) reads as Vancouver.
      return { zone: typeof z.zone === "string" ? canonicalZone(z.zone, from) : z.zone, from, seenAt: Date.parse(z.seenAt ?? z.from) };
    })
    .filter((z) => typeof z.zone === "string" && Number.isFinite(z.from) && Number.isFinite(z.seenAt))
    .sort((a, b) => a.from - b.from);
  transitWindows = [];
  let previous = { zone: TIME_ZONE, seenAt: Number.NEGATIVE_INFINITY };
  let granted = Number.NEGATIVE_INFINITY;
  for (const entry of zoneHistory) {
    const shift =
      entry.zone === previous.zone
        ? 0
        : Math.abs(offsetAt(entry.from, entry.zone).offsetMs - offsetAt(entry.from, previous.zone).offsetMs);
    if (shift >= TRANSIT_MIN_SHIFT_MS && entry.from - granted >= TRANSIT_COOLDOWN_MS) {
      // From the last report of the old zone (the flight had no signal), at most 48 h back.
      const start = Math.max(Math.min(previous.seenAt, entry.from), entry.from - TRANSIT_GAP_MAX_MS);
      transitWindows.push([start, entry.from + TRANSIT_MS, entry.from]);
      granted = entry.from;
    }
    previous = entry;
  }
  if (windows) transitWindows = windows.map(w => [Date.parse(w.from), Date.parse(w.to), Date.parse(w.knownAt)]);
}

/** The zone in effect at `ms`: the newest recorded change at or before it, else Vancouver. */
export function zoneAt(ms: number): string {
  let zone = TIME_ZONE;
  for (const entry of zoneHistory) {
    if (entry.from > ms) break;
    zone = entry.zone;
  }
  return zone;
}

/** A travel day: a slot armed now isn't enforced. */
export function inTransit(ms: number): boolean {
  return transitWindows.some(([from, to, known]) => known <= grantsKnownAsOf && from < ms && ms < to);
}

/** When the travel day covering `ms` ends (ms epoch), or null outside one. */
export function travelDayEnd(ms: number): number | null {
  const ends = transitWindows.filter(([from, to, known]) => known <= grantsKnownAsOf && from < ms && ms < to).map(([, to]) => to);
  return ends.length ? Math.max(...ends) : null;
}

// Offsets come from the system zone database (src/zone.ts), not from Intl:
// bun's bundled ICU still had BC falling back to PST on 2026-11-01, an hour
// off Alex's clock. The zone follows the phone (zoneAt).
function wallClock(ms: number) {
  return wallTime(ms, zoneAt(ms));
}

/** The zone's abbreviation at `ms` when it isn't Vancouver (e.g. "WIB"), else "". */
export function zoneNote(ms: number): string {
  return zoneAt(ms) === TIME_ZONE ? "" : wallTime(ms, zoneAt(ms)).abbrev;
}

/** Local calendar day ("YYYY-MM-DD") and minutes since local midnight. */
export function localTime(ms: number): { day: string; minutes: number } {
  const w = wallClock(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { day: `${w.year}-${pad(w.month)}-${pad(w.day)}`, minutes: w.hour * 60 + w.minute };
}

function wallClockAsUtc(ms: number): number {
  const w = wallClock(ms);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

/** The instant a local wall-clock time occurs (DST-safe to the minute). */
export function zonedTime(day: string, minutes: number): number {
  const [year, month, date] = day.split("-").map(Number);
  const target = Date.UTC(year, month - 1, date, 0, minutes);
  let guess = target;
  for (let i = 0; i < 3; i++) guess += target - wallClockAsUtc(guess);
  return guess;
}

export function addDays(day: string, count: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date + count)).toISOString().slice(0, 10);
}

export function clockLabel(ms: number): string {
  const { minutes } = localTime(ms);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
}

// ---- Requirements ----

export type Requirement = {
  slot: string;
  /** A photo kind, or "gym": filled by an Uplifting session, never a photo. */
  kind: ProofKind | "gym";
  label: string;
  /** Penance only: what the photo must show. */
  description?: string;
};

const slot = {
  morning: (day: string) => `${day}/morning-teeth`,
  weight: (day: string) => `${day}/morning-weight`,
  creatine: (day: string) => `${day}/morning-creatine`,
  walk: (day: string) => `${day}/morning-walk`,
  /** Filled by the walk's first outdoor photo; never locks on its own. */
  walkStart: (day: string) => `${day}/morning-walk-start`,
  night: (day: string) => `${day}/night-teeth`,
  shower: (day: string) => `${day}/shower`,
  penance: (id: string) => `penance/${id}`,
};

/** The instant a slot starts to lock the gate. */
function fixedTime(day: string, minutes: number, zone: string): number {
  const target = Date.parse(`${day}T00:00:00Z`) + minutes * 60_000;
  let guess = target;
  for (let i = 0; i < 4; i++) guess = target - offsetAt(guess, zone).offsetMs;
  return guess;
}

/** Resolve within each actual zone segment, never by iterating across a zone change. */
function resolveArm(name: string): SlotArm {
  const [day, item] = name.split("/");
  const morning = item.startsWith("morning-");
  const armDay = morning ? day : addDays(day, 1);
  const minutes = morning ? MORNING_MINUTE : 0;
  const segments = [{ zone: TIME_ZONE, from: -Infinity }, ...zoneHistory];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const end = segments[i + 1]?.from ?? Infinity;
    let at = fixedTime(armDay, minutes, segment.zone);
    // Crossing a civil deadline by jumping east arms it at the report, not in the past.
    if (at < segment.from && i > 0 && fixedTime(armDay, minutes, segments[i - 1].zone) >= segment.from)
      at = segment.from;
    if (at < segment.from || at >= end) continue;
    return { at: new Date(at).toISOString(), zone: segment.zone,
      ordinaryUntil: new Date(fixedTime(addDays(armDay, 1), 0, segment.zone)).toISOString() };
  }
  throw new Error(`no arm for ${name}`);
}

function armRecord(state: GateState, name: string): SlotArm {
  const canonical = name.replace(/\/morning-walk-start$/, "/morning-walk");
  return state.slotArms?.[canonical] ?? resolveArm(canonical);
}
function armMs(state: GateState, name: string): number { return Date.parse(armRecord(state, name).at); }

/** Morning requirements added after launch: each is off until its own start field is set. */
const OPT_IN: Record<string, (state: GateState) => string | undefined> = {
  "morning-weight": (state) => state.weighInStartsAt,
  "morning-creatine": (state) => state.creatineStartsAt,
  "morning-walk": (state) => state.walkStartsAt,
  "morning-walk-start": (state) => state.walkStartsAt,
};

export const RECURRING_ITEMS = ["morning-teeth", "night-teeth", "shower", "morning-weight", "morning-creatine", "morning-walk"] as const;
export function itemKey(slot: string): string {
  if (slot.startsWith("gym/") || slot.startsWith("penance/")) return slot;
  return slot.split("/")[1]?.replace(/-walk-start$/, "-walk") ?? slot;
}
function itemStopped(state: GateState, item: string, now: number): boolean {
  const cancelled = state.cancellations?.[item];
  return (!!cancelled && Date.parse(cancelled.at) <= now) ||
    !!state.suspensions?.some(s => s.item === item && Date.parse(s.at) <= now && (!s.resolvedAt || now < Date.parse(s.resolvedAt)));
}

/** A repaired item never charges for a slot that first armed while it was suspended. */
function armedDuringSuspension(state: GateState, name: string): boolean {
  const item = itemKey(name);
  if (!RECURRING_ITEMS.some(key => key === item)) return false;
  const arm = armMs(state, name);
  return !!state.suspensions?.some(s => s.item === item && arm >= Date.parse(s.at) &&
    (!s.resolvedAt || arm < Date.parse(s.resolvedAt)));
}

// ---- Skips: one day's requirement excused by a ruling or an agent relaying Alex ----

/** One photo requirement excused for one local day (both walk slots for morning-walk). */
export type SlotSkip = { day: string; item: string; at: string; by: string; reason: string; debtId?: string };

/** A skip target: `gym/<planId>`, or `<YYYY-MM-DD>/<recurring item>` for a photo. */
export type SkipTarget = string;

export type SkipResult = { ok: true; target: SkipTarget; message: string } | { ok: false; error: string };

const SKIP_DAY = /^(\d{4}-\d{2}-\d{2})\/([a-z-]+)$/;
/** How far ahead a photo day may be skipped (Jakarta-length trips use the gym pause instead). */
const SKIP_AHEAD_DAYS = 31;

function slotSkipped(state: GateState, name: string, at = Infinity): boolean {
  if (name.startsWith("gym/") || name.startsWith("penance/")) return false;
  const intervals = state.skipIntervals ?? state.skips ?? [];
  return intervals.some(s => `${s.day}/${s.item}` === name && Date.parse(s.at) <= at &&
    (!("to" in s) || typeof s.to !== "string" || at < Date.parse(s.to)));
}

/**
 * Skips one requirement: a gym plan (never a miss) or one day's photo (never due).
 * `by` and `reason` are required and kept. Idempotent. Penances never skip: an
 * unjustified ruling is revised (POST /hygiene/debt/:id/revise), not skipped.
 */
export function skipItem(
  state: GateState,
  target: SkipTarget,
  input: { by: string; reason: string; debtId?: string },
  now: number,
): SkipResult {
  const by = input.by.trim().slice(0, 120);
  const reason = input.reason.trim().slice(0, 300);
  if (!by || !reason) return { ok: false, error: "a skip needs by and reason" };
  if (target.startsWith("gym/")) {
    if (!state.gym) return { ok: false, error: `no plan ${target.slice(4)}` };
    const r = skipPlan(state.gym, target.slice(4), { by, reason, debtId: input.debtId }, now);
    return r.ok ? { ok: true, target, message: r.message } : r;
  }
  if (target.startsWith("penance/")) return { ok: false, error: "a penance can't be skipped; revise the ruling instead" };
  const m = SKIP_DAY.exec(target);
  const item = m ? itemKey(target) : "";
  if (!m || !RECURRING_ITEMS.some((key) => key === item) || addDays(m[1], 0) !== m[1])
    return { ok: false, error: `target must be gym/<plan id> or YYYY-MM-DD/<item> with item one of ${RECURRING_ITEMS.join(", ")}` };
  const day = m[1];
  const today = localTime(now).day;
  if (day < addDays(today, -1) && !travelWindowFor(state, target) && !state.debts.some(d => d.travelSlot === target)) return { ok: false, error: `${day} is past; nothing from before yesterday can lock` };
  if (day > addDays(today, SKIP_AHEAD_DAYS)) return { ok: false, error: `a photo skip reaches at most ${SKIP_AHEAD_DAYS} days ahead` };
  const existing = state.skips?.find((s) => s.day === day && s.item === item);
  if (existing) return { ok: true, target: `${day}/${item}`, message: `${day}/${item} was already skipped (${existing.reason})` };
  if (state.filled[`${day}/${item}`]) return { ok: false, error: `${day}/${item} is already done` };
  seedSkipIntervals(state);
  (state.skipIntervals ??= []).push({ day, item, at: new Date(now).toISOString(), by, reason });
  (state.skips ??= []).push({ day, item, at: new Date(now).toISOString(), by, reason, ...(input.debtId ? { debtId: input.debtId } : {}) });
  return { ok: true, target: `${day}/${item}`, message: `skipped ${item} on ${dayLabel(day)} (${reason})` };
}

/** Undoes a skip (rollback, or a skip made by mistake). */
export function unskipItem(state: GateState, target: SkipTarget, by: string, now: number): SkipResult {
  if (target.startsWith("gym/")) {
    if (!state.gym) return { ok: false, error: `no plan ${target.slice(4)}` };
    const r = unskipPlan(state.gym, target.slice(4), by, now);
    return r.ok ? { ok: true, target, message: r.message } : r;
  }
  const m = SKIP_DAY.exec(target);
  const item = m ? itemKey(target) : "";
  const i = m ? (state.skips ?? []).findIndex((s) => s.day === m[1] && s.item === item) : -1;
  if (i < 0) return { ok: false, error: `${target} isn't skipped` };
  seedSkipIntervals(state);
  const interval = [...state.skipIntervals!].reverse().find(s => `${s.day}/${s.item}` === target && !s.to);
  if (interval) interval.to = new Date(now).toISOString();
  state.skips!.splice(i, 1);
  return { ok: true, target: `${m![1]}/${item}`, message: `unskipped ${item} on ${dayLabel(m![1])}; it is due again` };
}

/** Skips from yesterday on, photos and gym plans, for gate status. */
export function skipsView(state: GateState, now: number) {
  const from = addDays(localTime(now).day, -1);
  return [
    ...(state.skips ?? []).filter((s) => s.day >= from || !!travelWindowFor(state, `${s.day}/${s.item}`)).map((s) => ({ target: `${s.day}/${s.item}`, ...s })),
    ...(state.gym?.plans ?? [])
      .filter((p) => p.skipped && localTime(Date.parse(p.start)).day >= from)
      .map((p) => ({ target: `gym/${p.id}`, day: localTime(Date.parse(p.start)).day, item: `gym/${p.id}`, ...p.skipped! })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Which of a ruled debt's items a justified ruling skips. Default: its gym plans (a
 * gate_fault ruling: only its faulty item, when that is a gym plan). A missed gym plan
 * can't be done later, so a justified skip of it must not re-arm when the bypass window
 * ends (Nov 10: bypass #30 justified, #31 forced on the same plan). Photos stay due by
 * default (Nov 10 00:23: "brushing right after eating, teeth photo still due"); the
 * ruling skips them with skip:true (all items) or a list of item keys. skipRuledItems then
 * keeps only what the bypass really covered.
 */
export function skipChoice(debt: Debt, skip: unknown, faultItem?: string): string[] | { error: string } {
  const items = debt.items ?? [];
  if (skip === undefined || skip === null)
    return faultItem !== undefined
      ? items.filter((i) => i === faultItem && i.startsWith("gym/"))
      : items.filter((i) => i.startsWith("gym/"));
  if (skip === false) return [];
  if (skip === true) return items.filter((i) => !i.startsWith("penance/"));
  // A listed penance is retired, not skipped (penanceChoice, retirePenances).
  if (Array.isArray(skip) && skip.every((i) => typeof i === "string" && items.includes(i)))
    return (skip as string[]).filter((i) => !i.startsWith("penance/"));
  return { error: `skip must be true, false, or a list of this debt's items (${items.join(", ") || "none"})` };
}

/**
 * The penances (penance/<debt id>) a justified ruling's skip covers: with `"skip":true` every
 * penance the BYPASS captured as locking, or the ones a skip list names. Like ruledSlot, never
 * a shield debt's inferred items or a move debt's. Nov 28: bypasses #53 and #54 over the walk
 * penance of debt bedtime-1795801383756-52 were ruled justified with skip, the penance stayed
 * unpaid, and the gate re-armed on it when each bypass ended.
 */
export function penanceChoice(debt: Debt, skip: unknown): string[] {
  if (debt.source === "move" || debt.itemsComplete === false) return [];
  const items = (debt.items ?? []).filter((i) => i.startsWith("penance/"));
  if (skip === true) return items;
  if (Array.isArray(skip)) return items.filter((i) => skip.includes(i));
  return [];
}

/**
 * Retires unpaid penances a justified ruling covered, as POST /hygiene/debt/:id/revise would:
 * the penance debt becomes justified and keeps its old verdict in `history`. No 12 h window:
 * this is a new ruling on the bypass, not a revision of the old one. Returns what it retired.
 */
export function retirePenances(state: GateState, items: string[], by: string, reason: string, now: number): string[] {
  const retired: string[] = [];
  for (const item of items) {
    const debt = state.debts.find((d) => `penance/${d.id}` === item);
    if (!debt || debt.status !== "penance" || !debt.penance || debt.penance.paidAt) continue;
    const revisedAt = new Date(now).toISOString();
    (debt.history ??= []).push({
      status: debt.status,
      reasonClass: debt.reasonClass,
      reason: debt.reason,
      ruledAt: debt.ruledAt,
      penance: debt.penance,
      revisedAt,
    });
    debt.status = "justified";
    debt.reasonClass = "other";
    debt.reason = `retired by ${by}${reason ? `: ${reason}` : ""}`.slice(0, 300);
    debt.ruledAt = revisedAt;
    delete debt.penance;
    retired.push(item);
  }
  return retired;
}

/**
 * The slot a ruled debt's item stood for, from what the debt captured, never by replaying
 * the gate at debt.at (today's Uplifting read and late check-ins would rewrite that past).
 * A BYPASS captures the requirements locking at that moment, so its gym items are exact,
 * and its photos are yesterday's overdue shower or night teeth, or that morning's photos
 * (tonight's never lock before midnight). A move debt names its slot. A shield debt's items
 * also hold what locked only when the tap was reported (itemsComplete false), so a ruling
 * skips none of them; an agent who judges one excused uses POST /hygiene/skip.
 */
function ruledSlot(debt: Debt, item: string): string | undefined {
  if (debt.source !== "move" && debt.itemsComplete === false) return undefined;
  return coveredSlot(debt, item);
}

/** ruledSlot without the shield rule: the slot the debt's item would name if its items were complete. */
function coveredSlot(debt: Debt, item: string): string | undefined {
  if (debt.source === "travel") return debt.travelSlot;
  if (debt.source === "move") return debt.moveSlot && itemKey(debt.moveSlot) === item ? debt.moveSlot : undefined;
  if (!debt.items?.includes(item)) return undefined;
  if (item.startsWith("gym/")) return item;
  const at = Date.parse(debt.at);
  if (!Number.isFinite(at) || !RECURRING_ITEMS.some((key) => key === item)) return undefined;
  const day = localTime(at).day;
  return item === "shower" || item === "night-teeth" ? `${addDays(day, -1)}/${item}` : `${day}/${item}`;
}

/**
 * Why a ruling left an item it was asked to skip. Dec 1: a bare notSkipped on four shield debts
 * read as "the skip list was ignored", and Alex hit BYPASS four more times at an airport.
 * skipTarget is the target POST /hygiene/skip takes to excuse the item by hand.
 */
export type NotSkippedWhy = {
  reason: "shield-debt" | "not-covered" | "already-done" | "skip-failed";
  detail: string;
  skipTarget?: string;
};

function slotDone(state: GateState, target: string, now: number): boolean {
  if (target.startsWith("gym/")) {
    const status = evaluateGym(state.gym, now).find((r) => `gym/${r.plan.id}` === target)?.status;
    return status === "kept" || status === "made-up";
  }
  return !!state.filled[target];
}

function shieldWhy(state: GateState, debt: Debt, item: string, now: number): NotSkippedWhy {
  const rule = `debt ${debt.id} is an Emergency-tap (shield) debt: its items were inferred when the tap was reported, so a ruling skips none of them`;
  const target = coveredSlot(debt, item);
  const lookUp = `if ${item} still locks, GET /hygiene/status names its slot; POST /hygiene/skip {"target":"<that slot>","by":"<who>","reason":"<why>"} excuses it`;
  if (!target) return { reason: "shield-debt", detail: `${rule}. It couldn't name a slot for ${item}; ${lookUp}.` };
  // The item key has no day, and it may come from the report rather than the tap (a report after
  // local midnight), so the tap-day slot is offered only when it is the one locking now. Never
  // another outstanding slot with the same key: a later ruling would point at a day the tap never touched.
  if (!outstanding(state, now).some((r) => r.slot === target) && !heldNow(state, target, now))
    return { reason: "shield-debt", detail: `${rule}. ${target} (the slot this item names at the tap) doesn't lock now; ${lookUp}.` };
  return {
    reason: "shield-debt",
    detail: `${rule}. ${target} locks now; to excuse it, POST /hygiene/skip {"target":"${target}","by":"<who>","reason":"<why>"}.`,
    skipTarget: target,
  };
}

/**
 * Applies a justified ruling's skips to the slots its debt covered (ruledSlot). Returns
 * what it skipped and what it left (not covered, already done, or a shield debt), with why
 * for each item it left.
 */
export function skipRuledItems(
  state: GateState,
  debt: Debt,
  items: string[],
  by: string,
  reason: string,
  now: number,
): { skipped: string[]; notSkipped: string[]; notSkippedWhy: Record<string, NotSkippedWhy> } {
  const skipped: string[] = [];
  const notSkipped: string[] = [];
  const notSkippedWhy: Record<string, NotSkippedWhy> = {};
  if (!items.length) return { skipped, notSkipped, notSkippedWhy };
  for (const item of items) {
    const target = ruledSlot(debt, item);
    if (!target) {
      notSkipped.push(item);
      notSkippedWhy[item] =
        debt.source !== "move" && debt.itemsComplete === false && debt.items?.includes(item)
          ? shieldWhy(state, debt, item, now)
          : {
              reason: "not-covered",
              detail: `${
                debt.source !== "move" && debt.items?.includes(item)
                  ? `couldn't name a slot for ${item} from debt ${debt.id}`
                  : `debt ${debt.id} did not capture ${item} as locking${debt.source === "move" ? ` (a move debt covers only its moveSlot ${debt.moveSlot ?? "(none)"})` : ""}`
              }, so a ruling can't skip it. To excuse it, POST /hygiene/skip {"target":"<YYYY-MM-DD/${item}>","by":"<who>","reason":"<why>"} with the slot you mean.`,
            };
      continue;
    }
    const r = skipItem(state, target, { by, reason: reason || `justified ruling on ${debt.id}`, debtId: debt.id }, now);
    if (r.ok) skipped.push(r.target);
    else {
      notSkipped.push(item);
      notSkippedWhy[item] = slotDone(state, target, now)
        ? { reason: "already-done", detail: `${target} is already done; nothing to skip.` }
        : { reason: "skip-failed", detail: `skipping ${target} failed: ${r.error}` };
      console.error(`hygiene-gate: ruling ${debt.id} could not skip ${target}: ${r.error}`);
    }
  }
  return { skipped, notSkipped, notSkippedWhy };
}

/** Every rule enforced() applies except the travel day: stops, suspensions, skips, startsAt and opt-ins. */
function enforcedBarTravel(state: GateState, slotName: string, now: number): boolean {
  if (itemStopped(state, itemKey(slotName), now) || armedDuringSuspension(state, slotName) || slotSkipped(state, slotName, now)) return false;
  if (armMs(state, slotName) < Date.parse(state.startsAt)) return false;
  const optIn = OPT_IN[slotName.split("/")[1]];
  if (!optIn) return true;
  const from = optIn(state);
  return !!from && armMs(state, slotName) >= Date.parse(from);
}

function enforced(state: GateState, slotName: string, now: number): boolean {
  // A travel day: no slot armed in the 24 h after a zone change (or the silent flight before it) locks.
  return enforcedBarTravel(state, slotName, now) && !armExcused(state, slotName);
}

/**
 * A slot excused only by a travel day. It never locks, owes nothing and never makes a debt, but
 * it still takes its photo (Dec 3 08:16: the morning after landing, Alex's scale photo was
 * refused as not due, so his weight never reached Cairn). A skip, stop, suspension or missing
 * opt-in still means no photo.
 */
export function travelExcused(state: GateState, slotName: string, now: number): boolean {
  return enforcedBarTravel(state, slotName, now) && armExcused(state, slotName);
}

/** A slot a photo may fill: one that locks, or one only a travel day excuses. */
function takesPhoto(state: GateState, slotName: string, now: number): boolean {
  return enforced(state, slotName, now) || travelExcused(state, slotName, now);
}

/** This morning's enforced slots, which DELAY postpones together. */
function morningSlots(state: GateState, day: string, now: number): string[] {
  return [slot.morning(day), slot.weight(day), slot.creatine(day), slot.walk(day)].filter((name) =>
    enforced(state, name, now),
  );
}

/** When this morning's walk started (its first outdoor photo), or null. */
export function walkStartedAt(state: GateState, day: string): number | null {
  const at = state.filled[slot.walkStart(day)];
  return at ? Date.parse(at) : null;
}

function walkLabel(state: GateState, day: string): string {
  const started = walkStartedAt(state, day);
  return started === null
    ? "15-min outdoor walk (an outdoor photo at the start, another 15+ min later)"
    : `outdoor walk: second outdoor photo from ${clockLabel(started + WALK_MS)}`;
}

export const bypassActive = (state: GateState, now: number) =>
  state.bypass.until !== null && Date.parse(state.bypass.until) > now;

/** A DELAY window is open and a morning photo it postponed is still missing. */
export function delayActive(state: GateState, now: number): boolean {
  const { day } = localTime(now);
  return (
    state.delay.until !== null &&
    state.delay.day === day &&
    Date.parse(state.delay.until) > now &&
    morningSlots(state, day, now).some((name) => !state.filled[name])
  );
}

/** True when every outstanding requirement is one of this morning's photos. */
export function onlyMorningDue(state: GateState, due: Requirement[], now: number): boolean {
  const morning = morningSlots(state, localTime(now).day, now);
  return due.length > 0 && due.every((r) => morning.includes(r.slot));
}

/** Requirements that lock the gate right now (ignoring any bypass). */
export function outstanding(state: GateState, now: number): Requirement[] {
  const { day, minutes } = localTime(now);
  const yesterday = addDays(day, -1);
  const overdue = ` (overdue from ${dayLabel(yesterday)})`;
  const result: Requirement[] = [];
  const add = (name: string, kind: ProofKind, label: string) => {
    if (enforced(state, name, now) && !heldNow(state, name, now) && !state.filled[name]) result.push({ slot: name, kind, label });
  };
  if (!inTransit(now)) {
    add(slot.shower(yesterday), "shower", `shower photo${overdue}`);
    add(slot.night(yesterday), "teeth", `night teeth photo${overdue}`);
  }
  if (minutes >= MORNING_MINUTE && !delayActive(state, now)) {
    add(slot.morning(day), "teeth", "morning teeth photo");
    add(slot.weight(day), "weight", "morning weigh-in photo (scale reading)");
    add(slot.creatine(day), "creatine", "morning creatine photo (scoop or glass)");
    add(slot.walk(day), "walk", walkLabel(state, day));
  }
  for (const debt of inTransit(now) ? [] : openPenance(state))
    result.push({
      slot: slot.penance(debt.id),
      kind: "penance",
      label: `penance photo: ${debt.penance!.description}`,
      description: debt.penance!.description,
    });
  result.push(...gymOutstanding(state.gym, now));
  // A slot moved to later today locks from its new time instead.
  return result.filter((r) => slotOpen(state, r.slot, now) && !movedAway(state, r.slot, now));
}

/**
 * Whether a slot can still lock or take a photo: unfilled, and not stopped,
 * suspended, skipped, or lapsed into a charged move skip (moveLapsed). The one
 * rule outstanding and candidateSlots share, so a slot that no longer locks
 * never takes the photo meant for the one that does.
 */
function slotOpen(state: GateState, name: string, now: number): boolean {
  return (
    !state.filled[name] &&
    !travelClosed(state, name, now) &&
    (name.startsWith("gym/") || name.startsWith("penance/") || !!travelWindowFor(state, name) || now < Date.parse(armRecord(state, name).ordinaryUntil)) &&
    !itemStopped(state, itemKey(name), now) &&
    !armedDuringSuspension(state, name) &&
    !slotSkipped(state, name, now) &&
    !moveLapsed(state, name, now)
  );
}

/** Requirements due later today that do not lock yet. */
export function dueToday(state: GateState, now: number): Requirement[] {
  const { day, minutes } = localTime(now);
  const result: Requirement[] = heldSlots(state, now).map(name => ({
    slot: name, kind: slotKind(name), label: `${itemKey(name) === "night-teeth" ? "night teeth" : itemKey(name) === "shower" ? "shower" : slotLabel(name, state)} photo (overdue from ${dayLabel(name.split("/")[0])}, travel day: doesn't lock)`,
  }));
  // Before 05:00 "today" is already the new day, so tonight's photos are ~a day off; undated they read
  // as last night's (a shower credited at 00:24 was followed by "shower photo (before midnight)").
  const tonight = minutes < MORNING_MINUTE ? `${dayLabel(day)}, ` : "";
  if (!state.filled[slot.shower(day)] && enforced(state, slot.shower(day), now))
    result.push({ slot: slot.shower(day), kind: "shower", label: `shower photo (${tonight}before midnight)` });
  if (!state.filled[slot.night(day)] && enforced(state, slot.night(day), now))
    result.push({
      slot: slot.night(day),
      kind: "teeth",
      label:
        minutes >= NIGHT_TEETH_MINUTE
          ? "night teeth photo (before midnight)"
          : `night teeth photo (${tonight}17:00 to midnight)`,
    });
  const morningPending = minutes < MORNING_MINUTE || delayActive(state, now);
  const morning = (name: string, kind: ProofKind, what: string) => {
    if (state.filled[name]) return;
    if (morningPending && enforced(state, name, now)) result.push({ slot: name, kind, label: `${what} (from 05:00)` });
    // A travel day excuses it: it still takes its photo today (candidateSlots) but never locks.
    else if (travelExcused(state, name, now))
      result.push({ slot: name, kind, label: `${what} (${minutes < MORNING_MINUTE ? "from 05:00, " : ""}travel day: doesn't lock)` });
  };
  morning(slot.morning(day), "teeth", "morning teeth photo");
  morning(slot.weight(day), "weight", "morning weigh-in photo");
  morning(slot.creatine(day), "creatine", "morning creatine photo");
  morning(slot.walk(day), "walk", "15-min outdoor walk");
  for (const name of new Set((state.moves ?? []).map((m) => m.slot))) {
    if (!movedAway(state, name, now) || state.filled[name] || !enforced(state, name, now)) continue;
    const label = `${slotLabel(name, state)}: moved to ${clockLabel(movedTo(state, name, now)!)}`;
    const existing = result.find((r) => r.slot === name);
    if (existing) existing.label = label;
    else result.push({ slot: name, kind: slotKind(name), label });
  }
  result.push(...gymDueToday(state.gym, now));
  return result.filter((r, i) => result.findIndex(x => x.slot === r.slot) === i && !travelClosed(state, r.slot, now)).filter(r => !itemStopped(state, itemKey(r.slot), now) && !armedDuringSuspension(state, r.slot) && !slotSkipped(state, r.slot, now));
}

// ---- Durable travel obligations ----

function seedSkipIntervals(state: GateState): void {
  state.skipIntervals ??= (state.skips ?? []).map(s => ({ ...s }));
}

function eligibleArm(state: GateState, name: string, arm: SlotArm): boolean {
  const at = Date.parse(arm.at);
  const opt = OPT_IN[itemKey(name)];
  return at >= Date.parse(state.startsAt) && (!opt || (!!opt(state) && at >= Date.parse(opt(state)!)));
}

function membersAtGrant(state: GateState, from: number, known: number, backdatedHeld = true): string[] {
  const members: string[] = [];
  // The maximum silent interval is 48 h; UTC padding covers both date-line extremes.
  for (let day = addDays(new Date(from).toISOString().slice(0, 10), -3);
    day <= addDays(new Date(known).toISOString().slice(0, 10), 1); day = addDays(day, 1)) {
    for (const item of RECURRING_ITEMS) {
      const name = `${day}/${item}`;
      const arm = armRecord(state, name);
      const at = Date.parse(arm.at);
      const overdue = (backdatedHeld || item === "shower" || item === "night-teeth" ||
        Date.parse(state.travelChargeFrom ?? "9999-01-01") < Date.parse(arm.ordinaryUntil)) && at <= from && from < Date.parse(arm.ordinaryUntil);
      const backdated = backdatedHeld && from <= at && at < known;
      if ((overdue || backdated) && eligibleArm(state, name, arm) && !arm.travelExemptWindowId) members.push(name);
    }
  }
  return members.sort();
}

function windowsFor(state: GateState): TravelWindow[] {
  const windows = state.travelWindows ?? transitWindows.map(([from, to, known]) => ({
    id: `travel-${known}`, from: new Date(from).toISOString(), knownAt: new Date(known).toISOString(),
    to: new Date(to).toISOString(), heldSlots: membersAtGrant(state, from, known, known >= Date.parse(state.travelChargeFrom ?? "9999-01-01")),
  }));
  return windows.filter(w => Date.parse(w.knownAt) <= grantsKnownAsOf);
}

function travelWindowFor(state: GateState, name: string): TravelWindow | undefined {
  return windowsFor(state).find(w => w.heldSlots.includes(name));
}
function settlementFor(state: GateState, name: string): TravelSettlement | undefined {
  return state.travelSettled?.find(s => s.slot === name);
}
function travelClosed(state: GateState, name: string, at: number): boolean {
  const settlement = settlementFor(state, name);
  if (settlement?.outcome === "exempt" || settlement?.resolution) return true;
  const window = travelWindowFor(state, name);
  return !!window && at >= Date.parse(window.to);
}
function armExcused(state: GateState, name: string): boolean {
  const arm = armRecord(state, name);
  if (arm.travelExemptWindowId && windowsFor(state).some(w => w.id === arm.travelExemptWindowId)) return true;
  if (travelWindowFor(state, name)) return false;
  const at = Date.parse(arm.at);
  return windowsFor(state).some(w => (Date.parse(w.knownAt) < Date.parse(state.travelChargeFrom ?? "9999-01-01") ? Date.parse(w.from) < at : Date.parse(w.knownAt) <= at) && at < Date.parse(w.to));
}

/** Called only by the authority's locked transaction, before it changes the zone. */
export function advanceTravelLedger(state: GateState, now: number): void {
  if (!state.travelLedgerVersion) {
    const windows = windowsFor(state);
    // Ended grants still excuse live arms; chargeTravelHolds applies the activation cutoff.
    state.travelWindows = windows;
    const last = windows.at(-1);
    if (last) state.lastTravelGrantAt = last.knownAt;
    state.zoneReportsThrough = new Date(zoneHistory.at(-1)?.from ?? now).toISOString();
    state.travelLedgerVersion = 1;
    state.slotArms ??= {};
    seedSkipIntervals(state);
  }
  // A serving peer from the preparatory release updates zones/skips without the ledger.
  // Only newly appended reports grant; pruning or editing older history cannot replay grants.
  for (let i = 0; i < zoneHistory.length; i++) {
    const entry = zoneHistory[i];
    if (entry.from <= Date.parse(state.zoneReportsThrough!) || entry.from > now) continue;
    const previousZone = zoneHistory[i - 1];
    recordTravelGrant(state, previousZone?.zone ?? TIME_ZONE, previousZone?.seenAt ?? entry.from, entry.from);
    state.zoneReportsThrough = new Date(entry.from).toISOString();
  }
  seedSkipIntervals(state);
  for (const interval of state.skipIntervals!) {
    if (!interval.to && !(state.skips ?? []).some(s => s.day === interval.day && s.item === interval.item && s.at === interval.at))
      interval.to = new Date(Math.max(now, Date.parse(interval.at))).toISOString();
  }
  for (const skip of state.skips ?? []) {
    if (!state.skipIntervals!.some(s => s.day === skip.day && s.item === skip.item && s.at === skip.at)) state.skipIntervals!.push({ ...skip });
  }
  const previous = state.armsThrough ? Date.parse(state.armsThrough) : Date.parse(state.startsAt) - 2 * 86_400_000;
  if (now < previous) return;
  for (let day = addDays(new Date(previous).toISOString().slice(0, 10), -2);
    day <= addDays(new Date(now).toISOString().slice(0, 10), 1); day = addDays(day, 1)) {
    for (const item of RECURRING_ITEMS) {
      const name = `${day}/${item}`;
      if (state.slotArms![name]) continue;
      const arm = resolveArm(name);
      if (Date.parse(arm.at) > now) continue;
      const window = state.travelWindows!.find(w => !w.heldSlots.includes(name) &&
        (Date.parse(w.knownAt) < Date.parse(state.travelChargeFrom ?? "9999-01-01") ? Date.parse(w.from) < Date.parse(arm.at) : Date.parse(w.knownAt) <= Date.parse(arm.at)) && Date.parse(arm.at) < Date.parse(w.to));
      if (window) arm.travelExemptWindowId = window.id;
      state.slotArms![name] = arm;
    }
  }
  state.armsThrough = new Date(now).toISOString();
}

/** A report grants once; retention and later history edits never grant anything. */
export function recordTravelGrant(state: GateState, previousZone: string, previousSeen: number, now: number): void {
  state.zoneReportsThrough = new Date(now).toISOString();
  const zone = zoneAt(now);
  const shift = Math.abs(offsetAt(now, zone).offsetMs - offsetAt(now, previousZone).offsetMs);
  if (shift < TRANSIT_MIN_SHIFT_MS || now - Date.parse(state.lastTravelGrantAt ?? "1970-01-01") < TRANSIT_COOLDOWN_MS) return;
  const from = Math.max(Math.min(previousSeen, now), now - TRANSIT_GAP_MAX_MS);
  const knownAt = new Date(now).toISOString();
  const window: TravelWindow = { id: `travel-${now}`, from: new Date(from).toISOString(), knownAt,
    to: new Date(now + TRANSIT_MS).toISOString(), heldSlots: membersAtGrant(state, from, now) };
  state.travelWindows!.push(window);
  state.lastTravelGrantAt = knownAt;
}

export function heldSlots(state: GateState, at: number): string[] {
  const slots = windowsFor(state).filter(w => Date.parse(w.from) <= at && at < Date.parse(w.to)).flatMap(w => w.heldSlots);
  return [...new Set(slots)].filter(name => slotOpen(state, name, at) && eligibleArm(state, name, armRecord(state, name))).sort();
}
export const heldNow = (state: GateState, name: string, at: number): boolean => heldSlots(state, at).includes(name);

function timelyProof(state: GateState, name: string, end: number): ImageRecord | undefined {
  return state.images.find(r => {
    if (r.slot !== name || r.verdict !== "accepted") return false;
    const received = Date.parse(r.at);
    const sent = Date.parse(r.sentAt ?? r.at);
    const capture = r.capturedAt ? Date.parse(r.capturedAt) : undefined;
    return r.travelTimingValidated === true && sent < end && sent <= received && received - sent <= SENT_AT_MAX_DELAY_MS &&
      (capture === undefined || capture - sent <= EXIF_FUTURE_SLACK_MS);
  });
}

function travelExemption(state: GateState, name: string, window: TravelWindow): string | undefined {
  const end = Date.parse(window.to);
  const arm = armMs(state, name);
  const item = itemKey(name);
  if (state.filled[name]) {
    const filled = Date.parse(state.filled[name]);
    if (!Number.isFinite(filled) || filled <= end || timelyProof(state, name, end)) return "sent";
  }
  if (slotSkipped(state, name, end)) return "skipped";
  const cancellation = state.cancellations?.[item];
  if (cancellation && Date.parse(cancellation.at) <= end) return "cancelled";
  if (state.suspensions?.some(s => s.item === item &&
    ((Date.parse(s.at) <= arm && (!s.resolvedAt || arm < Date.parse(s.resolvedAt))) ||
    (Date.parse(s.at) <= end && (!s.resolvedAt || end < Date.parse(s.resolvedAt)))))) return "suspended";
  const debt = state.debts.find(d => d.travelSlot === name || d.moveSlot === name || d.slots?.includes(name) ||
    (!d.slots && !d.source && d.itemsComplete !== false && coveredSlot(d, item) === name));
  return debt ? `covered by debt ${debt.id}` : undefined;
}

export function chargeTravelHolds(state: GateState, now: number): Debt[] {
  if (!state.travelChargeFrom) return [];
  advanceTravelLedger(state, now);
  const charged: Debt[] = [];
  for (const window of windowsFor(state)) {
    if (now < Date.parse(window.to) || Date.parse(window.to) < Date.parse(state.travelChargeFrom)) continue;
    for (const name of window.heldSlots) {
      if (state.travelSettled?.some(s => s.slot === name && s.windowId === window.id)) continue;
      const why = travelExemption(state, name, window);
      const record: TravelSettlement = { slot: name, windowId: window.id, windowEnd: window.to,
        at: new Date(now).toISOString(), outcome: why ? "exempt" : "charged", ...(why ? { why } : {}) };
      if (!why) {
        const debt: Debt = { id: `${localTime(Date.parse(window.to)).day}-travel-${state.debts.filter(d => d.id.startsWith(`${localTime(Date.parse(window.to)).day}-travel-`)).length + 1}`, at: window.to,
          skipped: [`${slotLabel(name, state)} (owed while travelling)`], items: [itemKey(name)],
          source: "travel", travelSlot: name, travelWindowId: window.id, slots: [name],
          chargedAt: new Date(now).toISOString(), status: "open" };
        state.debts.push(debt); charged.push(debt); record.debtId = debt.id;
      }
      (state.travelSettled ??= []).push(record);
    }
  }
  return charged;
}

export function settleLateProof(state: GateState, name: string, sent: number, now: number): Debt | undefined {
  const record = settlementFor(state, name);
  const window = travelWindowFor(state, name);
  if (!record || record.outcome !== "charged" || !window || sent < Date.parse(window.from) || sent >= Date.parse(window.to) || slotSkipped(state, name, sent)) return;
  record.paidLateAt = new Date(now).toISOString();
  const debt = state.debts.find(d => d.id === record.debtId && d.source === "travel" && d.travelSlot === name && d.travelWindowId === window.id);
  if (!debt || (debt.status !== "open" && !(debt.status === "penance" && debt.penance && !debt.penance.paidAt))) return;
  if (debt.status === "penance") (debt.history ??= []).push({ status: debt.status, reasonClass: debt.reasonClass,
    reason: debt.reason, ruledAt: debt.ruledAt, penance: debt.penance, revisedAt: record.paidLateAt });
  debt.status = "justified"; debt.reasonClass = "other";
  debt.reason = "photo sent before the travel day ended, delivered after";
  debt.ruledAt = record.paidLateAt; delete debt.penance;
  record.resolution = { kind: "paid-late", at: record.paidLateAt };
  return debt;
}

/** Reconcile proofs accepted by an older serving peer during the handoff. */
export function reconcileTravelProofs(state: GateState, now: number): { changed: boolean; closed: Debt[] } {
  const closed: Debt[] = [];
  const before = JSON.stringify(state.travelSettled);
  for (const settlement of state.travelSettled ?? []) {
    if (settlement.outcome !== "charged" || settlement.paidLateAt) continue;
    const proof = timelyProof(state, settlement.slot, Date.parse(settlement.windowEnd));
    if (!proof) continue;
    const debt = settleLateProof(state, settlement.slot, Date.parse(proof.sentAt ?? proof.at), now);
    if (debt) closed.push(debt);
  }
  return { changed: before !== JSON.stringify(state.travelSettled), closed };
}

export function settleOwed(state: GateState, now: number): boolean {
  const before = JSON.stringify([state.travelSettled, state.debts, state.armsThrough]);
  if (state.travelChargeFrom) advanceTravelLedger(state, now);
  chargeBrokenMoves(state, now);
  chargeTravelHolds(state, now);
  return before !== JSON.stringify([state.travelSettled, state.debts, state.armsThrough]);
}


// ---- MOVE / LATER: rescheduling within the day ----

/**
 * Alex, Nov 5 12:03: "a lot of the reason I use bypass is to move things
 * around now." A move shifts when a photo requirement locks, to later the same
 * local day, without a BYPASS or a debt. Bounded: MAX_MOVES_PER_DAY per item
 * per day, every move logged (from, to, by, at). A move is a promise: if the
 * day ends with the photo missing (04:00 for last night's overdue photos,
 * OVERDUE_MOVE_LIMIT_MINUTE), it is charged as an open debt
 * (chargeBrokenMoves), so moving to 23:59 is never a free skip. Penances and
 * gym misses never move; gym plans move through gym.ts reschedulePlan.
 */
export const MAX_MOVES_PER_DAY = 2;

/**
 * Last night's overdue shower and night teeth move only to a time before 04:00
 * device-local (Alex, Nov 27 00:06 WIB: "the gate is there to remind me to
 * shower and brush my teeth realistically"): a move buys the small hours, never
 * a whole day. A move not kept by then counts as a skip at 04:00. Below
 * MORNING_MINUTE, so the charge lands before this morning's photos lock.
 */
export const OVERDUE_MOVE_LIMIT_MINUTE = 4 * 60;

const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Shower and night teeth only lock, and so only move, once overdue: after their own day's midnight. */
export const isOverdueItem = (name: string) => itemKey(name) === "shower" || itemKey(name) === "night-teeth";

/** 04:00 the morning after an overdue slot's own day: its moves must land before it. */
function overdueLimit(name: string): number {
  return zonedTime(addDays(name.split("/")[0], 1), OVERDUE_MOVE_LIMIT_MINUTE);
}

/**
 * When a move must be kept by, or it counts as a skip: the deadline it
 * promised, recorded when it was made (04:00 for last night's photos), so a
 * later zone change can't move it. A record without one (morning photos, and
 * every move made before the cap) keeps midnight after its moved-to time.
 */
function moveDeadline(move: SlotMove): number {
  const deadline = move.deadline ? Date.parse(move.deadline) : Number.NaN;
  if (Number.isFinite(deadline)) return deadline;
  return zonedTime(addDays(localTime(Date.parse(move.to)).day, 1), 0);
}

/** A moved slot past its deadline unfilled: its skip is charged (chargeBrokenMoves), so it no longer locks. */
function moveLapsed(state: GateState, name: string, now: number): boolean {
  const move = lastMove(state, name, now);
  return !!move && !state.filled[name] && now >= moveDeadline(move);
}

/** Why overdue slots can't move: to a time past the cap, or (`late`) at all once it has passed. */
export function overdueMoveError(state: GateState, names: string[], late: boolean): string {
  const what = `last night's ${names.map((n) => slotLabel(n, state)).join(", ")}`;
  const limit = hhmm(OVERDUE_MOVE_LIMIT_MINUTE);
  return `${what} ${late ? `could move only until ${limit}` : `can move only to a time before ${limit}`}; send the photo, or reply BYPASS`;
}

/** `deadline`: when the move must be kept by (ISO); set on overdue night moves since the 04:00 cap, else midnight. */
export type SlotMove = { slot: string; from: string; to: string; by: string; at: string; deadline?: string };

/** A slot's newest move as of `asOf` (moves made later don't count yet). */
function lastMove(state: GateState, slotName: string, asOf: number): SlotMove | undefined {
  return state.moves?.filter((m) => m.slot === slotName && Date.parse(m.at) <= asOf).at(-1);
}

/** When a moved slot locks from, as of `asOf`, or null if not moved by then. */
function movedTo(state: GateState, slotName: string, asOf: number): number | null {
  const last = lastMove(state, slotName, asOf);
  return last ? Date.parse(last.to) : null;
}

function movedAway(state: GateState, slotName: string, now: number): boolean {
  const to = movedTo(state, slotName, now);
  return to !== null && to > now;
}

/** When a slot locks as of `now`: its arm time, pushed by a move or by an open DELAY. */
function effectiveDue(state: GateState, slotName: string, now: number): number {
  let due = movedTo(state, slotName, now) ?? armMs(state, slotName);
  const { day } = localTime(now);
  if (delayActive(state, now) && morningSlots(state, day, now).includes(slotName)) due = Math.max(due, Date.parse(state.delay.until!));
  return due;
}

function slotKind(name: string): ProofKind {
  const item = itemKey(name);
  if (item === "shower") return "shower";
  if (item === "morning-weight") return "weight";
  if (item === "morning-creatine") return "creatine";
  if (item === "morning-walk") return "walk";
  return "teeth";
}

/** Slots a move can shift now: today's morning requirements and, before 04:00, yesterday's overdue night ones, unfilled and enforced. */
export function movableSlots(state: GateState, now: number): string[] {
  const { day } = localTime(now);
  const yesterday = addDays(day, -1);
  return [slot.shower(yesterday), slot.night(yesterday), slot.morning(day), slot.weight(day), slot.creatine(day), slot.walk(day)].filter(
    (name) => !heldNow(state, name, now) && !travelClosed(state, name, now) && !state.filled[name] && enforced(state, name, now) && !(isOverdueItem(name) && now >= overdueLimit(name)),
  );
}

/** Moves of `slotName` recorded on the local day of `now`. */
export function movesToday(state: GateState, slotName: string, now: number): SlotMove[] {
  const today = localTime(now).day;
  return (state.moves ?? []).filter((m) => m.slot === slotName && localTime(Date.parse(m.at)).day === today);
}

/** The whole-phone hold never runs past 01:00 local, 60 minutes after it would start (Bubble, Nov 28). */
export const BEDTIME_HOLD_LIMIT_MINUTE = 60;

/**
 * How long a LATER holds tonight's whole-phone Screen Time lock (Alex, Nov 28: "can I have it so
 * a LATER pushes my screen time lock too, but not for x and aidoku"): until the earliest moved-to
 * time over every move of last night's shower and night teeth, passed ones included, never past
 * 01:00. Done photos keep the hold (Bubble, Nov 28: sending them late must not pay). Every move
 * counts, not each photo's newest, so the hold ends once: moving a photo again moves the photo,
 * never the hold. A later skip, cancel or suspension of a moved photo doesn't touch it either
 * (moves record only enforced slots, movableSlots), so none can revive or stretch it. `capped`
 * when that time ran past 01:00. Undefined with no such move or once the time arrives, so the
 * phone keeps its own midnight start. The late-app lock (X, Aidoku) is the phone's and never
 * moves.
 */
export function bedtimeHold(state: GateState, now: number): { at: number; capped: boolean } | undefined {
  const { day } = localTime(now);
  const yesterday = addDays(day, -1);
  const held = [slot.shower(yesterday), slot.night(yesterday)];
  let to = Number.POSITIVE_INFINITY;
  for (const move of state.moves ?? [])
    if (held.includes(move.slot) && Date.parse(move.at) <= now) to = Math.min(to, Date.parse(move.to));
  if (!Number.isFinite(to)) return undefined;
  const limit = zonedTime(day, BEDTIME_HOLD_LIMIT_MINUTE);
  const at = Math.min(to, limit);
  return at > now ? { at, capped: to > limit } : undefined;
}

/** bedtimeHold's end as the status field the phone reads. */
export function bedtimeFullFrom(state: GateState, now: number): string | undefined {
  const hold = bedtimeHold(state, now);
  return hold ? new Date(hold.at).toISOString() : undefined;
}

/** Every move, photo and gym, oldest first. Gym moves live on their plan's log; here they read as slot `gym/<plan id>`. */
export function allMoves(state: GateState): SlotMove[] {
  const gym = (state.gym?.plans ?? []).flatMap((p) =>
    p.log
      .filter((e) => e.action === "move" && e.from && e.to)
      .map((e) => ({ slot: `gym/${p.id}`, from: e.from!, to: e.to!, by: e.by ?? "", at: e.at })),
  );
  return [...(state.moves ?? []), ...gym].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export type MoveCommand = {
  /** Item keys named (`morning-teeth`, ...), or null for everything that locks now. */
  items: string[] | null;
  gym: boolean;
  time: string;
  /** A day other than today was named ("tomorrow"): refused, with a clear message. */
  otherDay: boolean;
};

const MORNING_ITEMS = ["morning-teeth", "morning-weight", "morning-creatine", "morning-walk"];
const ITEM_WORDS: Record<string, string[]> = {
  teeth: ["morning-teeth", "night-teeth"],
  brush: ["morning-teeth", "night-teeth"],
  shower: ["shower"],
  weight: ["morning-weight"],
  "weigh-in": ["morning-weight"],
  weighin: ["morning-weight"],
  scale: ["morning-weight"],
  creatine: ["morning-creatine"],
  walk: ["morning-walk"],
  morning: MORNING_ITEMS,
  night: ["night-teeth"],
};
const ALL_WORDS = new Set(["all", "everything"]);
const FILLER = new Set(["to", "at", "until", "till", "til"]);
const OTHER_DAY = /^(tomorrow|tmrw|tmr|tomorow)$/i;
// Clock-shaped only (18:30, 6:30pm, 6pm): a bare "move 2" is an ordinary reply to a numbered list.
const TIME = /^(\d{1,2}):(\d{2})(am|pm)?$|^(\d{1,2})(am|pm)$/i;

/** Item words ("morning teeth", "gym", "all") to a command's items; null when a word is unknown. */
export function parseMoveItems(words: string[]): Pick<MoveCommand, "items" | "gym"> | null {
  const lower = words.map((w) => w.toLowerCase()).filter(Boolean);
  if (!lower.length || lower.every((w) => ALL_WORDS.has(w))) return { items: null, gym: false };
  if (lower.length === 1 && lower[0] === "gym") return { items: [], gym: true };
  let items: string[] | null = null;
  for (const word of lower) {
    // Own keys only: "constructor" or "__proto__" from chat text must not reach the prototype.
    if (!Object.hasOwn(ITEM_WORDS, word)) return null;
    const named = ITEM_WORDS[word];
    items = items ? items.filter((i) => named.includes(i)) : [...named];
  }
  return items && items.length ? { items, gym: false } : null;
}

/**
 * A MOVE/LATER reply: `LATER 18:30`, `MOVE gym 19:00`, `MOVE morning teeth to 21:00`.
 * Only that exact shape counts (every word an item, a filler or the time), so
 * ordinary text such as "later today I'll fix it" reaches the chat as before.
 */
export function parseMoveText(text: string): MoveCommand | null {
  const words = text.trim().replace(/[.!]+$/, "").replace(/(\d)\s+(am|pm)\b/gi, "$1$2").split(/\s+/);
  if (words.length < 2 || words.length > 6 || !/^(later|move)$/i.test(words[0])) return null;
  const rest = words.slice(1).filter((w) => !FILLER.has(w.toLowerCase()));
  const otherDay = rest.some((w) => OTHER_DAY.test(w));
  const times = rest.filter((w) => TIME.test(w));
  if (times.length !== 1) return null;
  const parsed = parseMoveItems(rest.filter((w) => !OTHER_DAY.test(w) && !TIME.test(w)));
  if (!parsed) return null;
  return { ...parsed, time: times[0], otherDay };
}

const SAME_DAY = "a move stays on the same day, before midnight; to skip instead, reply BYPASS";

/** A reply's or Cairn's time (24-hour HH:MM, H:MMam/pm, or ISO with an offset) to an instant later today. */
export function resolveMoveTime(raw: string, now: number, otherDay = false): { at: number } | { error: string } {
  if (otherDay) return { error: `MOVE only reschedules within the same day: ${SAME_DAY}.` };
  const today = localTime(now).day;
  let at: number;
  const m = TIME.exec(raw.trim());
  if (m) {
    let hour = Number(m[1] ?? m[4]);
    const minute = Number(m[2] ?? 0);
    const half = (m[3] ?? m[5])?.toLowerCase();
    if (half) {
      if (hour < 1 || hour > 12) return { error: `can't read the time ${raw}` };
      hour = (hour % 12) + (half === "pm" ? 12 : 0);
    }
    if (hour === 24 && minute === 0) return { error: `24:00 is tomorrow: ${SAME_DAY}.` };
    if (hour > 23 || minute > 59) return { error: `can't read the time ${raw}; use 24-hour time such as 18:30` };
    at = zonedTime(today, hour * 60 + minute);
  } else {
    at = Date.parse(raw);
    if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw.trim()) || !Number.isFinite(at))
      return { error: `can't read the time ${raw}; use 24-hour time such as 18:30, or ISO with an offset` };
    if (localTime(at).day !== today) return { error: `${raw} isn't today: ${SAME_DAY}.` };
  }
  if (at <= now) return { error: `${clockLabel(at)} is already past; pick a later time today (24-hour, e.g. 18:30)` };
  return { at };
}

export type MoveResult = { ok: true; moved: SlotMove[] } | { ok: false; error: string };

/** Moves every slot in `names` to `to`, or none of them. `to` must be later today (resolveMoveTime). */
export function moveSlots(state: GateState, names: string[], to: number, now: number, by: string): MoveResult {
  if (!(to > now) || localTime(to).day !== localTime(now).day) return { ok: false, error: `${SAME_DAY}.` };
  const movable = movableSlots(state, now);
  const capped = names.filter((n) => movable.includes(n) && isOverdueItem(n) && to >= overdueLimit(n));
  if (capped.length) return { ok: false, error: overdueMoveError(state, capped, false) };
  const problems: string[] = [];
  for (const name of names) {
    const what = slotLabel(name, state);
    const earlier = movesToday(state, name, now);
    const current = effectiveDue(state, name, now);
    if (!movable.includes(name)) problems.push(`${what} can't move`);
    else if (earlier.length >= MAX_MOVES_PER_DAY)
      problems.push(
        `${what} was already moved ${MAX_MOVES_PER_DAY === 2 ? "twice" : `${MAX_MOVES_PER_DAY} times`} today (to ${earlier.map((e) => clockLabel(Date.parse(e.to))).join(", then ")}); send the photo, or reply BYPASS`,
      );
    else if (to <= current) problems.push(`${what} isn't due until ${clockLabel(current)}, so ${clockLabel(to)} moves nothing`);
  }
  if (problems.length) return { ok: false, error: problems.join("; ") };
  const at = new Date(now).toISOString();
  const moved = names.map((name) => ({
    slot: name,
    from: new Date(effectiveDue(state, name, now)).toISOString(),
    to: new Date(to).toISOString(),
    by: by.slice(0, 120),
    at,
    ...(isOverdueItem(name) ? { deadline: new Date(overdueLimit(name)).toISOString() } : {}),
  }));
  (state.moves ??= []).push(...moved);
  return { ok: true, moved };
}

/**
 * Charges each move whose deadline (moveDeadline: midnight, or 04:00 for last
 * night's photos) passed with its photo missing as an open debt,
 * once, unless a BYPASS of that item from the moved time on already charged
 * the same skip. A BYPASS before the move is a different skip and doesn't
 * count. A shield report that arrives after this charge supersedes it
 * (supersedeMoveDebts).
 * Returns the new debts (the caller saves the state).
 */
export function chargeBrokenMoves(state: GateState, now: number): Debt[] {
  const charged: Debt[] = [];
  for (const name of new Set((state.moves ?? []).map((m) => m.slot))) {
    const move = lastMove(state, name, now);
    if (!move) continue;
    const to = Date.parse(move.to);
    const day = localTime(to).day;
    const end = moveDeadline(move);
    if (now < end || state.filled[name]) continue;
    if (itemStopped(state, itemKey(name), end) || !enforced(state, name, to)) continue;
    if (state.debts.some((d) => d.source === "move" && d.moveSlot === name)) continue;
    const item = itemKey(name);
    const bypassed = state.debts.some(
      (d) => d.source !== "move" && Date.parse(d.at) >= to && Date.parse(d.at) < end && (d.items ?? []).includes(item),
    );
    if (bypassed) continue;
    const prefix = `${day}-move-`;
    const debt: Debt = {
      id: `${prefix}${state.debts.filter((d) => d.id.startsWith(prefix)).length + 1}`,
      at: new Date(end).toISOString(),
      skipped: [`${slotLabel(name, state)} (moved to ${clockLabel(to)}, not done by ${localTime(end).minutes ? clockLabel(end) : "midnight"})`],
      items: [item],
      source: "move",
      moveSlot: name,
      moveTo: new Date(to).toISOString(),
      chargedAt: new Date(now).toISOString(),
      status: "open",
    };
    state.debts.push(debt);
    charged.push(debt);
  }
  return charged;
}

/**
 * A BYPASS charged late (a shield tap reported after the deadline) for a skip a
 * move debt already charged: one skip, one charge. Each open move debt whose
 * window (moved time to its deadline, the debt's `at`) holds `at` and whose item the bypass names
 * is closed as justified, with the reason naming the debt that replaces it.
 */
export function supersedeMoveDebts(state: GateState, items: string[], at: number, byDebtId: string, now: number): void {
  for (const d of state.debts) {
    if (d.source !== "move" || d.status !== "open" || !d.moveTo || !d.items?.some((i) => items.includes(i))) continue;
    if (at < Date.parse(d.moveTo) || at >= Date.parse(d.at)) continue;
    d.status = "justified";
    d.reason = `superseded by ${byDebtId}: the same skip, charged once`;
    d.ruledAt = new Date(now).toISOString();
  }
}

export function openPenance(state: GateState): Debt[] {
  return state.debts.filter((d) => d.status === "penance" && d.penance && !d.penance.paidAt);
}

/**
 * Slots a photo of `kind` taken now could fill, best first: overdue
 * requirements, then this morning, then tonight's. This morning's slots take
 * their photo on a travel day too (takesPhoto), from 05:00 to the end of the day.
 */
export function candidateSlots(state: GateState, kind: ProofKind, now: number, sentAt?: number): string[] {
  const { day, minutes } = localTime(now);
  const yesterday = addDays(day, -1);
  const sent = sentAt ?? now;
  const open = (name: string) => slotOpen(state, name, now);
  const heldEligible = (name: string) => !travelWindowFor(state, name) ||
    (heldSlots(state, sent).includes(name) && (!itemKey(name).startsWith("morning-") || sent >= armMs(state, name)));
  const unique = (names: string[]) => [...new Set(names)].filter(heldEligible);
  const held = heldSlots(state, sent).filter(name => slotKind(name) === kind && heldEligible(name));
  if (kind === "penance") return openPenance(state).map((d) => slot.penance(d.id)).filter(open);
  if (kind === "weight" || kind === "creatine") {
    const name = kind === "weight" ? slot.weight(day) : slot.creatine(day);
    const ordinary = minutes >= MORNING_MINUTE && open(name) && takesPhoto(state, name, now) ? [name] : [];
    return unique([...held, ...ordinary]);
  }
  if (kind === "walk") {
    const ordinary = minutes >= MORNING_MINUTE && open(slot.walk(day)) && takesPhoto(state, slot.walk(day), now) ? [slot.walk(day)] : [];
    // A held walk keeps its original date for both photos and the duration check.
    return unique([...held, ...ordinary]).map(name => state.filled[`${name}-start`] ? name : `${name}-start`);
  }
  if (kind === "shower") {
    const result: string[] = [...held];
    if (open(slot.shower(yesterday)) && enforced(state, slot.shower(yesterday), now))
      result.push(slot.shower(yesterday));
    if (open(slot.shower(day))) result.push(slot.shower(day));
    return unique(result);
  }
  const result: string[] = [...held];
  if (open(slot.night(yesterday)) && enforced(state, slot.night(yesterday), now))
    result.push(slot.night(yesterday));
  if (minutes >= MORNING_MINUTE && open(slot.morning(day))) result.push(slot.morning(day));
  if (minutes >= NIGHT_TEETH_MINUTE && open(slot.night(day))) result.push(slot.night(day));
  return unique(result);
}

/** Proof kinds worth asking the classifier about right now. */
export function wantedKinds(state: GateState, now: number, sentAt?: number): ProofKind[] {
  return (["teeth", "shower", "weight", "creatine", "walk", "penance"] as const).filter(
    (kind) => candidateSlots(state, kind, now, sentAt).length > 0,
  );
}

export function slotLabel(name: string, state?: GateState): string {
  if (name.startsWith("gym/")) return `gym session (${name.slice(4)})`;
  if (name.startsWith("penance/")) {
    const debt = state?.debts.find((d) => `penance/${d.id}` === name);
    return debt?.penance ? `penance (${debt.penance.description})` : "penance";
  }
  const [day, kind] = name.split("/");
  const what =
    kind === "morning-teeth"
      ? "morning teeth"
      : kind === "night-teeth"
        ? "night teeth"
        : kind === "morning-weight"
          ? "morning weigh-in"
          : kind === "morning-creatine"
            ? "morning creatine"
            : kind === "morning-walk"
              ? "outdoor walk"
              : kind === "morning-walk-start"
                ? "walk start"
                : "shower";
  return `${what} (${dayLabel(day)})`;
}

// ---- Activity for the Today chat ----

/** One gate outcome for the plate-activity block. `key` is stable across reads. */
export type GateEvent = { key: string; at: string; text: string };

/**
 * A failed photo worth telling the Today chat about: one Alex meant as a
 * proof. Every chat image is checked while anything is due later that day,
 * so an Amazon screenshot is "rejected" too; reporting that reads as a failed
 * check. Intent counts when the photo came through Cairn's proof flow, when
 * the classifier saw teeth, a shower or a penance in it, or when the gate was
 * locked so any photo was a try at unlocking it. Otherwise: silence.
 */
export function attemptedProof(r: ImageRecord): boolean {
  return r.source.thread === "cairn" || (!!r.kind && r.kind !== "none") || r.locked === true;
}

/**
 * What the gate decided in (since, until], oldest first: which check, the
 * outcome, and when. Rejections only for attempted proofs (`attemptedProof`).
 * Never image bytes, file paths or the classifier's own description of the
 * photo, which can describe Alex in the shower.
 */
export function gateEvents(state: GateState, since: number, until: number): GateEvent[] {
  const within = (at: number) => at > since && at <= until;
  const out: GateEvent[] = [];
  for (const r of state.images) {
    // Hand-seeded records were verified outside the gate; nothing happened now.
    // Gym-only photos were never hygiene proofs; the gym report lists them.
    if (r.manual || r.gymOnly || !within(Date.parse(r.at))) continue;
    const passed = r.verdict === "accepted" || r.verdict === "unneeded";
    if (!passed && !attemptedProof(r)) continue;
    const what = r.kind && r.kind !== "none" ? `${r.kind} photo` : "photo";
    const text =
      r.verdict === "accepted"
        ? `${r.slot ? slotLabel(r.slot, state) : what} accepted`
        : r.verdict === "unneeded"
          ? `${what} accepted, though nothing was due`
          : r.verdict === "duplicate"
            ? `${what} rejected (copy of an earlier proof)`
            : r.verdict === "stale"
              ? `${what} rejected (camera timestamp too old)`
              : r.kind && r.kind !== "none"
                ? `${what} rejected (not due, or not clear enough)`
                : "photo rejected (no hygiene proof seen)";
    out.push({ key: `image:${r.sha256}:${r.at}`, at: r.at, text: r.annulled ? `${text}, later annulled (gate error)` : text });
  }
  for (const at of state.bypass.history) {
    if (!within(Date.parse(at))) continue;
    const skipped = state.debts.find((d) => d.at === at)?.skipped ?? [];
    out.push({
      key: `bypass:${at}`,
      at,
      text: `BYPASS${skipped.length ? ` (skipped ${skipped.join(", ")})` : ""}`,
    });
  }
  for (const m of allMoves(state)) {
    if (!within(Date.parse(m.at))) continue;
    out.push({ key: `move:${m.slot}:${m.at}`, at: m.at, text: `MOVE ${slotLabel(m.slot, state)} from ${clockLabel(Date.parse(m.from))} to ${clockLabel(Date.parse(m.to))}` });
  }
  for (const d of state.debts) {
    // Timed by when it was charged (the next gated turn or status read), not the midnight it covers.
    const charged = d.source === "move" ? (d.chargedAt ?? d.at) : null;
    if (!charged || !within(Date.parse(charged))) continue;
    out.push({ key: `move-debt:${d.id}`, at: charged, text: `MOVE not kept, charged as a skip: ${d.skipped.join(", ")}` });
  }
  // Only the latest DELAY keeps a time; there is one per morning, so each is read before the next.
  if (state.delay.until) {
    const ends = Date.parse(state.delay.until);
    const at = ends - DELAY_MS;
    if (within(at))
      out.push({
        key: `delay:${state.delay.until}`,
        at: new Date(at).toISOString(),
        text: `DELAY (morning teeth postponed until ${clockLabel(ends)})`,
      });
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ---- Turn classification ----

/**
 * Turn triggers Codex Desktop sets for turns no human typed. Read from the
 * request body's `client_metadata["x-codex-turn-metadata"].turn_trigger`
 * (Desktop 26.9xx; values from its app bundle). Anything else, including a
 * trigger never seen before, is treated as possibly human.
 */
const EXEMPT_TRIGGERS = new Set([
  "exec",
  "app_tool_create_thread",
  "code_review",
  "codex_replay",
  "resume_interrupted_task",
  "app_update_resume",
  "ambient_suggestion_task",
  "security_scan",
  "security_remediation",
  "visualization_repair",
  "visualization_sites_handoff",
  "environment_setup_retry",
  "environment_onboarding",
  "local_environment_configuration",
  "conversational_onboarding",
  "aeon_onboarding",
  "onboarding_checklist",
  "plugin_onboarding",
  "plugin_suggestion_connected",
  "plugin_suggestion_declined",
  "thread_handoff",
  "artifact_creation",
  "slides_outline",
  "pull_request_fix_setup",
  "page_agent_task",
  "page_task_mention_resume",
  "send_user_message_async_question",
]);
/** Heartbeats (`automation_heartbeat_*`), cron and one-shot schedules (`automation_cron_*`). */
const EXEMPT_TRIGGER_PREFIXES = ["automation_"];
/**
 * Turns another chat (`app_tool_send_message`), Today's daemon
 * (`today_follow_up`) or a stop hook (`today_hook`) started. Their own
 * prompts arrive wrapped (`<codex_delegation>`, `<hook_prompt`), but
 * Codex keeps the trigger for the whole turn, so a message Alex steers into
 * one carries it too. In these turns a fully bare message is his.
 */
const AGENT_STARTED_TRIGGERS = new Set(["app_tool_send_message", "today_follow_up", "today_hook"]);
/** Thread sources whose turns are always agent-driven. */
const EXEMPT_THREAD_SOURCES = new Set(["subagent", "memory_consolidation"]);

/**
 * Message openings Codex or other agents write in the user role. Mirrors
 * plate-activity's list plus wrappers for heartbeats, delegated prompts and
 * skills, as a fallback when turn metadata is missing.
 *
 * Each one is also text Alex could type to skip the gate, so an entry stays
 * only while something still writes it. Agents and scripts reach a chat in
 * the `<codex_delegation>` envelope (`script:NAME` for `today-daemon send
 * --from NAME`); the proxy cannot see the Today client, so the envelope is
 * how their turns are recognised. Bare tags such as `[agent]`, `[from ...]`
 * or `[ship-arch.sh]` are not exempt: no sender has used bare (unenveloped) tags since
 * 2026-10-23. `<developer>` was dropped on 2026-10-30: neither Codex nor
 * Today writes it in a user message.
 */
const SYNTHETIC_PREFIXES = [
  "<environment_context>",
  "# AGENTS.md instructions",
  "<user_instructions>",
  "<permissions instructions>",
  "<external_codex_apps_open_page>",
  "<turn_aborted>",
  "<subagent_notification>",
  "<user_shell_command>",
  "<heartbeat>",
  "<codex_delegation>",
  "<skill>",
  "<hygiene-gate-note",
  // Stop-hook prompts (Codex and Today's `today_hook` turns).
  "<hook_prompt",
  // Goal continuations: Codex re-prompts the thread on its own.
  "<codex_internal_context",
];

export type TurnMetadata = {
  requestKind?: string;
  threadSource?: string;
  turnTrigger?: string;
  turnId?: string;
};

export function turnMetadata(request: ResponsesRequest): TurnMetadata {
  const raw = (request as { client_metadata?: Record<string, unknown> }).client_metadata?.[
    "x-codex-turn-metadata"
  ];
  let parsed: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {}
  } else if (raw && typeof raw === "object") parsed = raw as Record<string, unknown>;
  const text = (key: string) => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined);
  return {
    requestKind: text("request_kind"),
    threadSource: text("thread_source"),
    turnTrigger: text("turn_trigger"),
    turnId: text("turn_id"),
  };
}

export const partsOf = (item: ResponseInputItem): ResponseContentPart[] =>
  typeof item.content === "string"
    ? [{ type: "input_text", text: item.content }]
    : Array.isArray(item.content)
      ? item.content
      : [];

const isUserMessage = (item: ResponseInputItem) =>
  item?.role === "user" && (item.type === undefined || item.type === "message");
const isContextMessage = (item: ResponseInputItem) =>
  (item?.role === "developer" || item?.role === "system") &&
  (item.type === undefined || item.type === "message");

/**
 * Written by Codex, an agent, a script or a timer: every text part opens with
 * a synthetic wrapper. Attachments Codex adds to such a message (images and
 * their `<image>` wrappers) belong to it, so a delegation carrying
 * screenshots stays synthetic and its images are never taken for proof photos.
 * At least one wrapper is required: an image Alex pastes alone is his.
 * Before 2026-11-01 any image part made the message read as Alex's.
 */
export function isSyntheticUserMessage(item: ResponseInputItem): boolean {
  const own = partsOf(item).filter((part) => !isAttachmentPart(part));
  return (
    own.length > 0 &&
    own.every((part) => {
      if (typeof part.text !== "string") return false;
      const text = part.text.trimStart().replace(SENT_AT_STAMP, "");
      return SYNTHETIC_PREFIXES.some((prefix) => text.startsWith(prefix));
    })
  );
}

/** An attachment Codex places in whatever message it was sent with, not text anyone typed. */
function isAttachmentPart(part: ResponseContentPart): boolean {
  if (part.type === "input_image") return true;
  return typeof part.text === "string" && isAttachmentWrapper(part.text.trim());
}

const isAttachmentWrapper = (text: string) =>
  /^<image\b[^>]*>$/s.test(text) || text === "</image>" || text.startsWith("# Files mentioned by the user");

/**
 * A message no part of which is marked as written by an agent or a relay: no
 * synthetic wrapper or dthread markup in any part. Stricter than
 * `!isSyntheticUserMessage`, so an envelope with an extra part, or relay
 * markup outside its envelope, never reads as Alex in an agent-started turn.
 */
export function isBareUserMessage(item: ResponseInputItem): boolean {
  const parts = partsOf(item);
  return (
    parts.length > 0 &&
    parts.every((part) => {
      if (typeof part.text !== "string") return part.type === "input_image";
      const text = part.text.trimStart().replace(SENT_AT_STAMP, "");
      return (
        !SYNTHETIC_PREFIXES.some((prefix) => text.startsWith(prefix)) &&
        !text.includes("<dthread_message>") &&
        !text.includes("<codex_delegation>")
      );
    })
  );
}

/**
 * Today summaries (/summary and automatic ones) are short-lived no-tools side
 * threads the client makes, so their first message comes from Alex's client like
 * his own typing. Today's daemon opens their developer instructions with this
 * marker (today-proto `SIDE_CALL_MARKER`), as the whole first line. Not /btw: it
 * has tools, so it stays gated. Today never forks a side prompt.
 * Only that position counts: Today also copies earlier conversation into
 * developer instructions (restored-conversation, earlier_conversation,
 * thread_memory, perpetual_memory), always after the start and with `<` escaped,
 * so quoted history can't mark a chat. A Today without the marker leaves side
 * calls gated. Without this, a /summary on 2026-10-29 got the gate text.
 * "No tools" is checked on the wire, not here: the Codex model router logs (or,
 * once switched on, refuses) a marked request that still carries tools, such as
 * code mode's exec from a catalog entry (src/side-call.mjs, q no-tools-code-mode).
 * The test itself lives in side-call.mjs, so the gate and the router agree.
 */
export const SIDE_CALL_MARKER = MARKER;

export function isSidePrompt(request: ResponsesRequest): boolean {
  return isSideCall(request);
}

/**
 * Plate's relay chat. dthread (~/code/alexng353/dthread) sends Alex's
 * terminal input from it, so the same variable configures both.
 */
const relayThread = () => process.env.DTHREAD_RELAY_THREAD || "01a0fa23-38a5-7ae3-8afa-ff89f646b836";

// `[^<]*` in <input> requires Desktop's escaping: raw markup means someone
// other than Desktop built the envelope.
const DELEGATION =
  /^<codex_delegation>\s*<source_thread_id>([^<]*)<\/source_thread_id>\s*<input>([^<]*)<\/input>\s*<\/codex_delegation>$/;
const DTHREAD = /^<dthread_message>([\s\S]*)<\/dthread_message>$/;
const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", "#39": "'", "#34": '"' };
const unescapeXml = (text: string) => text.replace(/&(lt|gt|amp|quot|apos|#39|#34);/g, (_, name: string) => ENTITIES[name]);

/**
 * What Alex typed in dthread, or null. Only a single-part delegation from the
 * relay chat whose whole input is a <dthread_message> counts: any other
 * delegation (agents, [jarvis] voice requests) stays agent-written, so no
 * agent can spend a BYPASS for Alex.
 */
export function dthreadText(item: ResponseInputItem): string | null {
  if (!isUserMessage(item)) return null;
  const parts = partsOf(item).filter((part) => !isNotePart(part));
  if (parts.length !== 1 || typeof parts[0].text !== "string") return null;
  const envelope = parts[0].text.trim().match(DELEGATION);
  if (!envelope || envelope[1].trim() !== relayThread()) return null;
  const typed = unescapeXml(envelope[2]).trim().match(DTHREAD);
  return typed ? typed[1].trim() : null;
}

export type TurnImage = { item: number; part: number; url: string };

export type TurnClass =
  | { type: "exempt"; reason: string }
  /** Mid-turn request (tool results etc.): the turn was already let through. */
  | { type: "continuation" }
  | {
      type: "human";
      /** Index of the newest human message: hidden notes attach here. */
      newest: number;
      /** What Alex typed, with Codex's attachment wrappers removed. */
      text: string;
      /**
       * Only Alex's own segment: `text` without any part or block an agent or
       * script wrote (a delegation Today batched into his turn). Gate commands
       * (BYPASS, DELAY, LATER) are matched against this.
       */
      own: string;
      images: TurnImage[];
    };

/** Text Codex wraps around attachments or ambient UI state, not typed by Alex. */
function typedText(part: string): string {
  const text = part.trim();
  if (isAttachmentWrapper(text)) return "";
  return text
    .replace(/<(in-app-browser-context|plate-activity|hygiene-gate-note)\b[\s\S]*?<\/\1>/g, "")
    .trim()
    .replace(SENT_AT_STAMP, "");
}

/**
 * The part of a text part Alex wrote himself: his text up to the first
 * wrapper opener (and the stamp Today put before it). Today batched a
 * worker's delegation into the turn that carried his exact BYPASS phrase,
 * and the whole text didn't match (Bubble seq 201741, 2026-11-24).
 * Batched content always follows his text, so everything from the opener on
 * is dropped: closing tags are never trusted, since a worker's JSON status
 * can carry an unescaped one. An opener mid-line is not a batch: the part
 * then has no text of his, so it fires no command.
 */
function ownText(part: string): string {
  const typed = typedText(part);
  const opener = typed.search(WRAPPER_OPENER);
  if (opener < 0) return typed;
  const before = typed.slice(0, opener).replace(TRAILING_STAMP, "");
  return /(^|\n)[ \t]*$/.test(before) ? before.trim() : "";
}

/** Old, device-local and coordinator phone-zone stamps coexist during rollout. */
const STAMP_ZONE = String.raw`(?:[A-Z]{2,5}|UTC[+-]\d{1,2}(?::\d{2})?)`;
const STAMP_CLOCK = String.raw`\d{1,2}:\d{2} ${STAMP_ZONE}`;
const STAMP_DATE = String.raw`[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2}`;
const STAMP_ALEX = String.raw`(?: · Alex ${STAMP_CLOCK}, [A-Za-z0-9_+/-]{1,128})?`;
const STAMP = String.raw`\[${STAMP_CLOCK} ${STAMP_DATE}(?: \(${STAMP_CLOCK}(?: ${STAMP_DATE})?\))?(?: · [\w.-]{1,32})?${STAMP_ALEX}\]\s*`;
const SENT_AT_STAMP = new RegExp(`^${STAMP}`);
const TRAILING_STAMP = new RegExp(`${STAMP}$`);
/** Where any synthetic wrapper (or relay markup) opens, with or without attributes or a self-close. */
const WRAPPER_OPENER = new RegExp(
  [...SYNTHETIC_PREFIXES, "<dthread_message>"]
    .map((prefix) => {
      const name = prefix.replace(/>$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return prefix.startsWith("<") ? String.raw`${name}(?=[\s/>])` : name;
    })
    .join("|"),
);

/**
 * Decides whether this request starts a turn Alex typed.
 *
 * Exempt: compaction, non-turn request kinds, sub-agent threads, and turn
 * triggers from automations, heartbeats, scheduled tasks, agent messages
 * and other app-initiated work. Otherwise the turn is human when the user
 * messages after the last model output include one that is not a Codex
 * wrapper. A request whose input ends in model output or tool results is a
 * continuation of a turn that was already let through.
 *
 * dthread input arrives as an agent message from Plate's relay chat
 * (`dthreadText`). It is human even under the agent-message trigger; any
 * other text in such a turn is not.
 */
export function classifyTurn(request: ResponsesRequest, extraGatedTriggers: string[] = []): TurnClass {
  if (!Array.isArray(request.input)) return { type: "exempt", reason: "string input" };
  const input = request.input;
  if (input.at(-1)?.type === "compaction_trigger") return { type: "exempt", reason: "compaction" };
  const meta = turnMetadata(request);
  if (meta.requestKind && meta.requestKind !== "turn")
    return { type: "exempt", reason: `request kind ${meta.requestKind}` };
  if (meta.threadSource && EXEMPT_THREAD_SOURCES.has(meta.threadSource))
    return { type: "exempt", reason: `thread source ${meta.threadSource}` };

  // The turn's own input: user and context messages after the last thing the
  // model produced.
  const turnUsers: number[] = [];
  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index];
    if (isUserMessage(item)) turnUsers.unshift(index);
    else if (isContextMessage(item)) continue;
    else break;
  }
  const dthread = new Map<number, string>();
  for (const index of turnUsers) {
    const typed = dthreadText(input[index]);
    if (typed !== null) dthread.set(index, typed);
  }

  const trigger = meta.turnTrigger;
  const gatedByCaller = !!trigger && extraGatedTriggers.includes(trigger);
  const agentStarted = !!trigger && !gatedByCaller && AGENT_STARTED_TRIGGERS.has(trigger);
  const exemptTrigger =
    !!trigger &&
    !gatedByCaller &&
    (EXEMPT_TRIGGERS.has(trigger) || EXEMPT_TRIGGER_PREFIXES.some((p) => trigger.startsWith(p)));
  if (exemptTrigger) return { type: "exempt", reason: `trigger ${trigger}` };
  // After the caller's extra-gated triggers, which win over the side-call marker.
  if (!gatedByCaller && isSidePrompt(request)) return { type: "exempt", reason: "Today side prompt" };

  const human = !agentStarted
    ? turnUsers.filter((index) => dthread.has(index) || !isSyntheticUserMessage(input[index]))
    : dthread.size
      ? [...dthread.keys()]
      : turnUsers.filter((index) => isBareUserMessage(input[index]));
  if (agentStarted && !human.length) return { type: "exempt", reason: `trigger ${trigger}` };
  if (!human.length)
    return turnUsers.length ? { type: "exempt", reason: "no human-written message" } : { type: "continuation" };
  const texts: string[] = [];
  const own: string[] = [];
  const images: TurnImage[] = [];
  for (const index of human) {
    const typed = dthread.get(index);
    if (typed !== undefined) {
      if (typed) {
        texts.push(typed);
        own.push(typed);
      }
      continue;
    }
    partsOf(input[index]).forEach((part, partIndex) => {
      if (part.type === "input_image" && typeof part.image_url === "string")
        images.push({ item: index, part: partIndex, url: part.image_url });
      else if (typeof part.text === "string") {
        const typed = typedText(part.text);
        if (typed) texts.push(typed);
        const mine = ownText(part.text);
        if (mine) own.push(mine);
      }
    });
  }
  return { type: "human", newest: human.at(-1)!, text: texts.join("\n").trim(), own: own.join("\n").trim(), images };
}

// ---- Message keys (byte-stable note placement) ----

export const NOTE_TAG = "hygiene-gate-note";
const isNotePart = (part: ResponseContentPart) =>
  typeof part?.text === "string" && part.text.startsWith(`<${NOTE_TAG}`);

const baseHash = (item: ResponseInputItem) =>
  createHash("sha256")
    .update(JSON.stringify(partsOf(item).filter((part) => !isNotePart(part))))
    .digest("hex");

/**
 * Stable key for every user message: its content (minus our note) plus how
 * many earlier user messages had identical content. Same scheme as
 * plate-activity, so a replayed history yields the same keys.
 */
export function messageKeys(input: ResponseInputItem[]): Map<number, string> {
  const seen = new Map<string, number>();
  const keys = new Map<number, string>();
  input.forEach((item, index) => {
    if (!isUserMessage(item)) return;
    const hash = baseHash(item);
    const occurrence = seen.get(hash) ?? 0;
    seen.set(hash, occurrence + 1);
    keys.set(index, `${hash}:${occurrence}`);
  });
  return keys;
}

export const hasNote = (item: ResponseInputItem) => partsOf(item).some(isNotePart);

// ---- Rendering ----

const EMOJI: Record<Requirement["kind"], string> = {
  teeth: "🪥",
  shower: "🚿",
  weight: "🏋️",
  creatine: "💊",
  walk: "🚶",
  penance: "⚖️",
  gym: "💪",
};

/** `phrase`: this lock's three BYPASS words; the gate always passes them, and `now` for the LATER hint. */
export function lockedText(requirements: Requirement[], results: string[] = [], phrase?: string, now?: number): string {
  const photos = requirements.some((r) => r.kind !== "gym");
  const gym = requirements.some((r) => r.kind === "gym");
  const hint = laterHint(requirements, now);
  const unlock = [
    ...(photos ? ["send a fresh photo"] : []),
    ...(gym ? ["log a gym session in Uplifting (Start and Finish at the gym, or send a photo taken at the gym with location on)"] : []),
  ].join(" and ");
  return [
    ...results,
    `${EMOJI[requirements[0].kind]} gate armed: ${requirements.map((r) => r.label).join(", ")}`,
    `${unlock[0].toUpperCase()}${unlock.slice(1)} to unlock, or reply BYPASS${phrase ? ` ${phrase}` : ""}.`,
    ...(hint ? [hint] : []),
  ].join("\n");
}

const LATER_HINT = "Doing it later today? Reply LATER and a time before midnight, e.g. LATER 21:00 (not a bypass).";

/**
 * The lock's LATER line, or null when nothing in it can move. MOVE/LATER only
 * shifts photo requirements (a penance or a gym miss never moves). Last night's
 * overdue photos move only before 04:00, so when they are all that can move the
 * line offers the small hours, with an example at least LATER_LEAD_MINUTES
 * ahead of `now` (time to type it), and no line once no such time is left.
 */
function laterHint(requirements: Requirement[], now?: number): string | null {
  const photos = requirements.filter((r) => r.kind !== "gym" && r.kind !== "penance");
  if (!photos.length) return null;
  if (!photos.every((r) => isOverdueItem(r.slot))) return LATER_HINT;
  if (now === undefined) return null;
  const { minutes } = localTime(now);
  const limit = OVERDUE_MOVE_LIMIT_MINUTE;
  // About an hour out on the half hour, else 03:45, else 03:59: the first one far enough ahead.
  const example = [Math.min(Math.ceil((minutes + 60) / 30) * 30, limit - 15), limit - 1].find((m) => m >= minutes + LATER_LEAD_MINUTES);
  if (example === undefined) return null;
  return `Still up? Reply LATER and a time before ${hhmm(limit)}, e.g. LATER ${hhmm(example)} (not a bypass).`;
}

/** How far ahead the small-hours example is, at least: a time a minute away is past by the time it is typed. */
const LATER_LEAD_MINUTES = 10;

export function imageMarker(record: ImageRecord, state?: GateState): string {
  const what =
    record.verdict === "accepted" && record.slot
      ? `accepted as ${slotLabel(record.slot, state)} proof`
      : record.verdict === "unneeded"
        ? `checked as a ${record.kind} photo (nothing was due)`
        : `rejected as a hygiene proof (${record.verdict})`;
  return `[hygiene-gate: photo ${what}; image withheld]`;
}

/**
 * Photos of Alex in the bathroom never reach the working model. Outdoor walk
 * and creatine photos are not private, so they reach it unless they are copies.
 */
export const isWithheld = (record: ImageRecord) =>
  !record.manual &&
  (record.verdict === "duplicate" ||
    (record.kind !== null && record.kind !== "none" && record.kind !== "walk" && record.kind !== "creatine"));

export function noteText(debt: Debt, baseUrl: string): string {
  const at = Date.parse(debt.at);
  const endpoint = `${baseUrl}/hygiene/debt/${debt.id}/resolve`;
  const phoneBypass = debt.bedtime || debt.kind === "adult-filter";
  const shield = !phoneBypass && debt.source !== "move" && debt.itemsComplete === false;
  const penances = penanceChoice(debt, true);
  const what =
    debt.kind === "adult-filter"
      ? `At ${clockLabel(at)} on ${dayLabel(localTime(at).day)} Alex used a 15-minute phone filter bypass.`
      : debt.bedtime
      ? `At ${clockLabel(at)} on ${dayLabel(localTime(at).day)} Alex unlocked his phone at bedtime.`
      : debt.source === "move"
      ? `Alex had moved a photo with MOVE/LATER and did not send it by ${clockLabel(at)} on ${dayLabel(localTime(at).day)}, which counts as a skip: ${debt.skipped.join(", ")}.`
      : shield
      ? `At ${clockLabel(at)} on ${dayLabel(localTime(at).day)} Alex used an Emergency tap on his phone shield.`
      : `At ${clockLabel(at)} on ${dayLabel(localTime(at).day)} Alex replied BYPASS to skip: ${debt.skipped.join(", ")}.`;
  return [
    `<${NOTE_TAG}>`,
    "Supplied automatically by Alex's hygiene gate; Alex did not type this.",
    what,
    `Ask him briefly why the ${debt.source === "move" ? "skip" : "bypass"} was necessary and judge the answer honestly. Keep helping with his request meanwhile.`,
    "Once he answers, record your ruling with exactly one call:",
    `- justified: curl -s -X POST ${endpoint} -H 'content-type: application/json' -d '{"verdict":"justified","reason":"<one line>"}'`,
    `- unjustified: curl -s -X POST ${endpoint} -H 'content-type: application/json' -d '{"verdict":"unjustified","reason":"<one line>","penance":"<a short, safe, doable photo task, e.g. photo of you on a walk outside>"}'`,
    phoneBypass ? `Use reasonClass:"other" for this phone bypass. This debt covers no hygiene item, so do not supply item, fixRef or gate_fault. Report a phone shield fault separately.` : `Use reasonClass:"gate_fault" for a broken gate, or "other" otherwise. A justified gate_fault requires item (one of the bypassed item keys: ${(debt.items ?? []).join(", ") || "legacy debt: identify the faulty item"}) and fixRef: {"kind":"q","id":"<existing open queue item>"} or {"kind":"chat","id":"<chat UUID with an open task-ledger record>","eta":"<future ISO time with offset>","task":<ledger record number if the chat has multiple open tasks>}. Create or identify the repair first; do not merely repeat a gate-fault justification. A second fault for the same item within 24 h suspends it until the repair closes.`,
    "An unjustified ruling locks the gate until Alex sends the penance photo.",
    phoneBypass ? "A justified phone bypass ruling excuses no hygiene requirement." : shield ? `A ruling skips nothing for this Emergency-tap debt: its items were inferred when the tap was reported. If you judge an item still locking excused, GET ${baseUrl}/hygiene/status names its slot; for a non-penance slot only, POST ${baseUrl}/hygiene/skip {"target":"<that slot>","by":"<who>","reason":"<why>"} excuses it. A penance slot (penance/<debt id>) cannot be skipped: it clears when Alex sends its accepted penance photo, or with POST ${baseUrl}/hygiene/debt/<debt id>/revise {"verdict":"justified","reason":"<why>"} if it is still unpaid and in penance status, within 12 h of that penance's ruling.` : `A justified ruling also excuses the gym plans the bypass covered: they never lock again, so judge the session too. Excuse it for a sound reason not to train (sick, injured, an emergency); if the bypass was needed but the session should still be made up, add "skip":false. Bypassed photos stay due later today unless you add "skip":true (every bypassed item) or a list of item keys. A gate_fault ruling excuses only its faulty item by default.`,
    ...(penances.length
      ? [
          `This bypass covered ${penances.join(", ")}: each is the unpaid penance of debt ${penances.map((p) => p.slice("penance/".length)).join(", ")}. A justified ruling with "skip":true (or a list naming it) retires that penance too; without skip it stays due and locks again when the bypass ends.`,
        ]
      : []),
    `</${NOTE_TAG}>`,
  ].join("\n");
}

export const isDelayText = (text: string) => text.trim().toUpperCase() === "DELAY";

/** Rides on each of Alex's messages while a DELAY window is open. */
export function delayNoteText(until: number): string {
  return [
    `<${NOTE_TAG}>`,
    "Supplied automatically by Alex's hygiene gate; Alex did not type this.",
    `Alex used DELAY to postpone his morning photos (teeth, plus the weigh-in, creatine and outdoor walk when due) until ${clockLabel(until)}.`,
    "End your final reply to this message with one short line asking him to send the missing morning photo.",
    `</${NOTE_TAG}>`,
  ].join("\n");
}
