import { todayThreadOwner } from "./pins";
import { readAskIndex, registerAskDenial, noteAskIncomplete, forgetAskIncomplete } from "./hygiene-ask-index";
import { ASK_OWNER, isAskSideRequest, admitAsk, askCapability, askDelivery, askEligibility, askInstructions, askIntakeEnabled, askJobs, askPending, askReceipt, askStatusText, authorizeAsk, boundAsk, deliveryResult, finishAsk, parseAsk, recentAskStatus, reconcileAsks, reserveAsk, retryAsk, type AskBinding, type ItemAsk } from "./hygiene-ask";
/**
 * Hygiene gate: state, decisions and HTTP routes. See hygiene.ts for the
 * rules and README "Hygiene gate" for the operator view.
 *
 * One process owns the state: this proxy, or the proxy it follows when
 * HYGIENE_GATE_REMOTE is set (hygiene-remote.ts). The Codex model router asks it
 * about GPT turns through POST /hygiene/gate; Claude turns are gated inline
 * in /v1/responses. Decisions for new human turns are serialized so two
 * chats cannot spend the same photo or bypass.
 */
import { adultFilterUnlockUntil, bypassAdultFilter } from "./hygiene-adult-filter";
import { screenTimeView, storeScreenTime, type ScreenTimeReport } from "./hygiene-screen-time";
import { BEDTIME_MS, BEDTIME_OWNER, bedtimeFreeStatus, freeBedtime, bedtimeUnlockUntil, bypassBedtime, chargeBedtime, decideBedtime, requestBedtime, type BedtimeResult } from "./hygiene-bedtime";
import { bubbleRefusal } from "./hygiene-bubble";
import { LOCK_OWNER, bubbleSet, changeResult, decideChange, lockLog, lockSignature, lockView, noteLockReport, pauseLocks, recordUses, requestChange, resetPasscode, setNoticeRetentionGuard, setPasscode, type LockResult } from "./hygiene-settings-lock";
import { currentRun, inRun, liveRuns, monoMs, newRun, outsideRun, runTestHooks, stage, withSavePolicy, type RunStore } from "./hygiene-run";
import {
  acquirePermitLock,
  closePermit,
  endEpoch,
  ensureMarker,
  grantPermit,
  markerLive,
  openPermits,
  otherCopyLive,
  ownMarker,
  PERMIT_MS,
  prune,
  readPermits,
  registerCopy,
  releasePermitLock,
  remainingMs,
  tryPermitLock,
  unregisterCopy,
  writePermits,
  type Permit,
  type PermitFile,
} from "./hygiene-permits";
import { locksPaused } from "./hygiene-pause";
import { createHash } from "node:crypto";
import { readFixStatus, type FixRef } from "./hygiene-fix";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  passThrough,
  remoteGate,
  remoteGateRequest,
  deliverForOutage,
  preserveDelivered,
  wasDelivered,
  fetchRemoteState,
  rememberVerdicts,
} from "./hygiene-remote";
import {
  itemKey,
  isRecurringItem,
  recurringItems,
  pantoprazoleOn,
  skipChoice,
  skipItem,
  skipRuledItems,
  type NotSkippedWhy,
  skipsView,
  unskipItem,
  BYPASS_MS,
  DELAY_END_MINUTE,
  DELAY_MS,
  EXIF_FUTURE_SLACK_MS,
  EXIF_MAX_AGE_MS,
  MIN_CONFIDENCE,
  MORNING_MINUTE,
  NEAR_DUPLICATE_BITS,
  SENT_AT_MAX_DELAY_MS,
  addDays,
  bypassActive,
  recordBypass,
  candidateSlots,
  classifyTurn,
  clockLabel,
  reportPhotoOutcome,
  delayActive,
  delayNoteText,
  dueToday,
  timedDueToday,
  clearUntil,
  emptyState,
  forwardRow,
  hasNote,
  imageMarker,
  isDelayText,
  isWithheld,
  localTime,
  lockedText,
  messageKeys,
  noteText,
  onlyMorningDue,
  outstanding,
  partsOf,
  slotLabel,
  travelDayEnd,
  travelExcused,
  wantedKinds,
  walkStartedAt,
  WALK_MS,
  zonedTime,
  canonicalZone,
  knownZone,
  setZoneHistory,
  withZones,
  zoneAt,
  TIME_ZONE,
  MAX_MOVES_PER_DAY,
  allMoves,
  chargeBrokenMoves,
  isOverdueItem,
  bedtimeFullFrom,
  bedtimeHold,
  movableSlots,
  moveSlots,
  movesToday,
  overdueMoveError,
  OVERDUE_MOVE_LIMIT_MINUTE,
  parseMoveText,
  parseMoveBody,
  resolveMoveTime,
  penanceChoice,
  retirePenances,
  supersedeMoveDebts,
  type MoveCommand,
  type SlotMove,
  type Debt,
  type GateState,
  type HiddenNote,
  type ImageRecord,
  type JournalPart,
  type JournalRow,
  type ProofKind,
  type ZoneChange,
  dthreadText,
  pruneJournal,
} from "./hygiene";
import {
  archivePhoto,
  archiveRejected,
  captureTime,
  gpsFix,
  stripGps,
  claudeClassifier,
  decodeDataUrl,
  dhash,
  hammingDistance,
  parseWeightReading,
  penanceProofKinds,
  sha256,
  type Classifier,
  type DecodedImage,
} from "./hygiene-proof";
import { heldHere, tryLock, unlock } from "./filelock";
import {
  checkSession,
  stampPlanSettings,
  editPlan,
  emptyGym,
  evaluateGym,
  distanceM,
  gymPhotoWanted,
  recordGymPhoto,
  addPause,
  endPause,
  gymSettings,
  reschedulePlan,
  skipPlan,
  unskipPlan,
  when as vancouverLabel,
  type GymPlan,
  type GymState,
  type PlanEdit,
} from "./gym";
import { refreshIfDeciding, refreshStatus, startGymSync, syncGym, upliftingToken, type GymSyncHost } from "./gym-sync";
import { nextBoundary } from "./hygiene-boundary";
import { parseStart } from "./gym-client";
import {
  addNotice,
  applyRelease,
  coveredKeys, noteCovers,
  enqueueWake,
  fencedWakeIds,
  flushWakes as flushWakeQueue,
  heldNoteText,
  holdMessage,
  linkAskFallback,
  localMachine,
  planRelease,
  queueAskWake,
  photoChecking,
  releaseHeld,
  setFenceResolver,
  settleFences,
  todayHint,
  todayWake,
  wakesIdle,
  whileChecking,
  type HintSender,
  type NoticeEvent,
  type WakeSender,
} from "./hygiene-wake";
import { holdDaemon, liveDaemonHolds, readDaemonHeld } from "./hygiene-daemon-held";
import { relaySender, startPhoneWake, wakeFilePath, type PhoneWakeSender } from "./phone-wake";
import { ensurePhrase, isBareBypass, isBypassAttempt, matchesPhrase, randomWords, retire } from "./bypass-phrase";
import { stateDir } from "./sessions";
import type { ResponseInputItem, ResponsesRequest } from "./types";

export type GateDeps = {
  fixStatus: typeof readFixStatus;
  now: () => number;
  classify: Classifier;
  dhash: (bytes: Buffer) => Promise<string | null>;
  captureTime: (bytes: Buffer) => Promise<number | null>;
  /** EXIF GPS of a photo, for gym photos. */
  gpsFix: (bytes: Buffer) => Promise<{ lat: number; lon: number } | null>;
  /** A photo without its location tags, for the keepsake; null when that can't be guaranteed. */
  stripGps: typeof stripGps;
  /** Saves an accepted photo and returns its path. */
  archive: typeof archivePhoto;
  /** Keeps a refused proof photo for a short time and returns its path. */
  archiveRejected: typeof archiveRejected;
  /** Base URL the model uses for the ruling endpoint. */
  baseUrl: string;
  /** Starts a turn in a chat whose messages the gate held (hygiene-wake.ts). */
  wake: WakeSender;
  /** Tells the Today daemon that owns a chat's daemon holds to re-admit them (dhg3 §9.2). */
  hint: HintSender;
  /** Longest a human turn waits for a fresh Uplifting read before deciding (gym-sync.ts). */
  gymRefreshMs: number;
  /** Three fresh BYPASS words for a new lock (bypass-phrase.ts). */
  bypassWords: () => string;
};

const defaults: GateDeps = {
  fixStatus: readFixStatus,
  now: () => Date.now(),
  classify: claudeClassifier,
  dhash,
  captureTime,
  gpsFix,
  stripGps,
  archive: archivePhoto,
  archiveRejected,
  baseUrl: `http://127.0.0.1:${process.env.PORT ?? 3456}`,
  wake: todayWake,
  hint: todayHint,
  gymRefreshMs: 5_000,
  bypassWords: () => randomWords(),
};
let deps: GateDeps = { ...defaults };

/** For tests: swap the clock, classifier or hashers. */
export function setGateDeps(overrides: Partial<GateDeps>): void {
  deps = { ...defaults, ...overrides };
  unqueued = [];
  hinted.clear();
}

// ---- Files ----

/** Terminal escape hatch: when this file exists the gate does nothing at all. */
export function killSwitchPath(): string {
  return (
    process.env.HYGIENE_GATE_DISABLED_FILE ??
    join(import.meta.dir, "..", "hygiene-gate", "disabled")
  );
}

export const gateDisabled = () => existsSync(killSwitchPath());

export function statePath(): string {
  return process.env.HYGIENE_GATE_STATE ?? join(stateDir(), "hygiene-gate.json");
}

/** First arm for a fresh state file: the next 05:00. */
function defaultStartsAt(now: number): string {
  const { day, minutes } = localTime(now);
  const morning = zonedTime(minutes < MORNING_MINUTE ? day : addDays(day, 1), MORNING_MINUTE);
  return new Date(morning).toISOString();
}

let cache: { path: string; mtimeMs: number; state: GateState } | null = null;

/** Re-read when the file changes, so a hand edit (e.g. startsAt) applies without a restart. */
export function loadState(): GateState {
  // Inside a run that staged a save, the run sees its own decision; everyone else sees disk.
  const run = currentRun();
  if (run?.staged) {
    const staged = run.staged as GateState;
    setZoneHistory(staged.zones);
    return repairView(staged);
  }
  const path = statePath();
  let mtimeMs = -1;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {}
  // A handoff peer can rename within the same mtime tick. Writers must see its bytes.
  if (!heldHere(`${path}.lock`) && cache && cache.path === path && cache.mtimeMs === mtimeMs) {
    setZoneHistory(cache.state.zones);
    return repairView(cache.state);
  }
  const state = mtimeMs < 0 ? emptyState(defaultStartsAt(deps.now())) : normalize(JSON.parse(readFileSync(path, "utf8")));
  cache = { path, mtimeMs, state };
  setZoneHistory(state.zones);
  return repairView(state);
}

function normalize(raw: Partial<GateState> | null): GateState {
  if (!raw || typeof raw !== "object") throw new Error("state file is not a JSON object");
  const state = { ...emptyState(raw.startsAt ?? defaultStartsAt(deps.now())), ...raw } as GateState;
  // Older plans get the proof mode and tag they were made under (gym.ts stampPlanSettings).
  stampPlanSettings(state.gym);
  // 2583b55 marked a credited penance photo `manual`, which un-withholds it from chats.
  // Move such records to `credited` (comb of 2583b55, Nov 4).
  for (const r of state.images) {
    const m = r.manual && /\[credited for the penance at (\S+) by (.+?): (.*)\]$/.exec(r.reason ?? "");
    if (!m) continue;
    r.credited = { by: m[2], reason: m[3], at: m[1] };
    delete r.manual;
  }
  return state;
}

/**
 * The state on disk now, bypassing the cache and any run's staged state (dhg3 G6): what a
 * commit's conflict check, a FAILED run's re-derived release and a settle must judge.
 */
export function readStateUncached(): GateState {
  const path = statePath();
  if (!existsSync(path)) return emptyState(defaultStartsAt(deps.now()));
  return repairView(normalize(JSON.parse(readFileSync(path, "utf8"))));
}

// Read closure on every decision; the retry timer persists it without delaying a newly repaired gate.
function repairView(state: GateState): GateState {
  if (!state.suspensions?.some(s => !s.resolvedAt)) return state;
  const view = structuredClone(state);
  for (const s of view.suspensions ?? []) {
    if (!s.resolvedAt) {
      s.repairStatus = deps.fixStatus(s.fixRef);
      if (s.repairStatus === "closed") s.resolvedAt = new Date(deps.now()).toISOString();
    }
  }
  return view;
}

const RETAIN_MS = 400 * 86_400_000;

// Exhaustive so new schema fields stop being treated as opaque handoff data.
const stateFields: Record<keyof GateState, true> = {
  asks: true, commands: true, contextualImages: true, version: true, startsAt: true, weighInStartsAt: true, creatineStartsAt: true,
  walkStartsAt: true, pantoprazoleStartsAt: true, cancellations: true, skips: true, suspensions: true,
  images: true, filled: true, bypass: true, delay: true, moves: true, debts: true,
  notes: true, extraGatedTriggers: true, zones: true, gym: true, shieldBypasses: true,
  screenTime: true, settingsLock: true, screenTimePause: true, adultFilter: true, bedtime: true,
};

/**
 * The text this process last wrote to each state path, with the file's identity
 * right after the write. A save whose text matches, while the file still has that
 * identity, has nothing new for the disk and is skipped: rewriting ~1 MB through
 * a rename for nothing was most of the gate's disk traffic (Forge stall #4, Dec 7).
 * Any other writer (a handoff peer, a hand edit), a missing file or a failed
 * write changes or clears the entry, so the next save writes.
 */
const lastWritten = new Map<string, { text: string; ino: number; mtimeMs: number; size: number }>();

function unchangedOnDisk(path: string, text: string): boolean {
  const last = lastWritten.get(path);
  if (!last || last.text !== text) return false;
  try {
    const now = statSync(path);
    if (now.ino === last.ino && now.mtimeMs === last.mtimeMs && now.size === last.size) return true;
  } catch {}
  lastWritten.delete(path);
  return false;
}

/**
 * Saves the gate's state. Runs only inside a `serialized` run (dhg3 X-3). A save that would
 * make an open release permit wrong (W1: arms the gate; W3: withholds an image the permit's
 * prompt carries) is staged instead: the run commits it at its end, once the permits it
 * conflicts with have closed (§4.4). So is any save that finds the permit lock busy: the
 * commit decides. Everything else is today's write plus one permit-lock round trip.
 */
function saveState(state: GateState): void {
  const run = currentRun();
  if (!run) {
    if (process.env.NODE_ENV === "test") throw new Error("SaveOutsideRun: saveState called outside a serialized run");
    console.error("hygiene-gate: a state save ran outside a serialized run; writing it directly");
  }
  const cutoff = deps.now() - RETAIN_MS;
  state.images = state.images.filter((image) => Date.parse(image.at) >= cutoff);
  if (state.contextualImages) state.contextualImages = state.contextualImages.filter(image => Date.parse(image.at) >= cutoff).slice(-1000);
  state.bypass.history = state.bypass.history.filter((at) => Date.parse(at) >= cutoff);
  if (state.bypass.hygieneHistory) state.bypass.hygieneHistory = state.bypass.hygieneHistory.filter((at) => Date.parse(at) >= cutoff);
  if (state.moves) state.moves = state.moves.filter((m) => Date.parse(m.at) >= cutoff);
  if (!run) {
    writeStateFile(state);
    sendNotices(state);
    return;
  }
  runTestHooks.beforeSave?.();
  // A run commits once: a later save replaces what it staged.
  if (run.staged) return stageSave(run, state);
  const path = statePath();
  if (!tryPermitLock(path)) return stageSave(run, state);
  try {
    const file = readPermits(path);
    const open = openPermits(file);
    if (open.length && conflicting(state, readStateUncached(), open).length) {
      if (ensureMarker(file)) writePermits(path, file);
      noteMarker(file);
      return stageSave(run, state);
    }
    if (writeStateFile(state)) run.renames++;
  } finally {
    releasePermitLock(path);
  }
  sendNotices(state);
}

function stageSave(run: RunStore, state: GateState): void {
  stage(run, state);
  // The rest of the run decides under the zones it just chose (Dirac L3).
  setZoneHistory(state.zones);
}

/**
 * Writes `state` to disk unless it is already there; true when the file was renamed.
 * `onRenamed` runs as soon as the rename returns, before the bookkeeping that can still throw.
 */
function writeStateFile(state: GateState, onRenamed?: () => void): boolean {
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Older serving copies must carry fields introduced by a newer copy through saves.
  // Known fields remain owned by this writer, including intentional deletion.
  if (existsSync(path)) {
    const disk = JSON.parse(readFileSync(path, "utf8"));
    for (const [key, value] of Object.entries(disk)) {
      if (!Object.hasOwn(stateFields, key))
        Object.defineProperty(state, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  const text = `${JSON.stringify(state, null, 2)}\n`;
  const renamed = !unchangedOnDisk(path, text);
  if (renamed) {
    lastWritten.delete(path);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
    onRenamed?.();
    runTestHooks.afterRename?.();
    const written = statSync(path);
    lastWritten.set(path, { text, ino: written.ino, mtimeMs: written.mtimeMs, size: written.size });
  }
  cache = { path, mtimeMs: lastWritten.get(path)!.mtimeMs, state };
  setZoneHistory(state.zones);
  return renamed;
}

const withheldShas = (state: GateState) => new Set(state.images.filter(isWithheld).map((r) => r.sha256));

/**
 * The open permits a save of `next` over `old` (on disk) would make wrong (§4.4): W1, a
 * release permit and the save arms the gate; W2, a release permit and the save brings a
 * boundary inside its window (§4.2.1); W3, any permit carrying an image the save newly
 * withholds. Each state is judged under its own zones (Z-1).
 */
function conflicting(next: GateState, old: GateState, open: Permit[]): Permit[] {
  const now = deps.now();
  const view = repairView(next);
  const arms = open.some((p) => p.kind === "release") && withZones(view.zones, () => armed(view, now)) && !withZones(old.zones, () => armed(old, now));
  // A boundary at or before `end` (or an unbounded one) can arm the gate inside that window.
  const inside = (state: GateState, end: number) => {
    const boundary = withZones(state.zones, () => nextBoundary(state, now));
    return boundary === null || boundary < end;
  };
  const moves = (p: Permit) => {
    const end = now + remainingMs(p);
    return inside(view, end) && !inside(old, end);
  };
  const before = withheldShas(old);
  const newly = new Set([...withheldShas(view)].filter((sha) => !before.has(sha)));
  return open.filter((p) => (p.kind === "release" && (arms || moves(p))) || p.shas.some((sha) => newly.has(sha)));
}

// ---- The permit route (dhg3 §3.2 Q1-Q10, §4.2, §4.3) ----

export type GateView = { armed: boolean; clearUntilMs: number | null; authorityNowMs: number; disabled?: true };
export type PermitAnswer =
  | { ok: true; permit: string | null; withheld: Record<string, string>; gate: GateView }
  | { ok: false; reason: "busy" | "refresh" | "armed" | "boundary" | "no_row"; gate?: GateView; retryAtMs?: number };
export type PermitBody = { thread?: string; epoch?: number; kind: "release" | "lookup"; members: Array<{ evalId: string; outageForward?: boolean }>; shas: string[] };

/** The gate as a permit or probe sees it: armed, and the next boundary when clear (§3.4). */
function gateView(state: GateState, now: number): GateView {
  return withZones(state.zones, () => {
    const isArmed = armed(state, now);
    return { armed: isArmed, clearUntilMs: isArmed ? null : nextBoundary(state, now), authorityNowMs: now };
  });
}

const DISABLED_VIEW = (now: number): GateView => ({ armed: false, clearUntilMs: null, authorityNowMs: now, disabled: true });

/**
 * `POST /native/v1/admit/permit` on the authority. The critical section under the permit lock
 * (Q5-Q10) has no `await`, and never waits for the state lock (lock order: state, then permit).
 */
export async function permitRequest(body: PermitBody): Promise<PermitAnswer> {
  // Q2: the kill switch grants and records nothing (§4.8 residual 4).
  if (gateDisabled()) return { ok: true, permit: null, withheld: {}, gate: DISABLED_VIEW(deps.now()) };
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A due gym read starts only after the unlock (r3 Dirac L8): nothing slow runs under the lock.
  let startRead: { gym: GateState["gym"] } | null = null;
  await acquirePermitLock(path); // Q4
  try {
    // Every decision is made at the time the lock is held, never before the wait for it (r1
    // Parfit H2). The grant's boot-clock origin is sampled first, before the wall time and
    // before any read (m3 H2): the permit then closes no later than `now + PERMIT_MS`, the
    // window the checks below prove, however long the reads take; a slow read only shortens it.
    const mono = monoMs();
    const now = deps.now();
    const file = readPermits(path);
    const pruned = prune(file, mono);
    // Q5: no grant while a save holds back (§4.6 step 1).
    if (markerLive(file.hold, mono)) {
      if (pruned) writePermits(path, file);
      return { ok: false, reason: "busy", retryAtMs: now + 1_000 };
    }
    const state = readStateUncached(); // Q6 (G6)
    const gate = gateView(state, now);
    const refuse = (reason: "refresh" | "armed" | "boundary" | "no_row", retryAtMs?: number): PermitAnswer => {
      if (pruned) writePermits(path, file);
      return { ok: false, reason, gate, ...(retryAtMs === undefined ? {} : { retryAtMs }) };
    };
    if (body.kind === "release") {
      // Q7: start a due gym read in the background; never await it here.
      const refresh = refreshStatus(state.gym, now);
      if (refresh.kind === "due") {
        startRead = { gym: state.gym };
        return refuse("refresh", now + 5_000);
      }
      if (refresh.kind === "running") return refuse("refresh", refresh.until);
      // Q8 (§4.2): every member needs a kept, non-void `forward` journal row (§16). A member
      // the daemon forwarded in an outage has none by definition, and is re-admitted (§4.9).
      if (body.members.some((m) => m.outageForward || !forwardRow(state, m.evalId, now))) return refuse("no_row");
      if (gate.armed) return refuse("armed");
      const boundary = withZones(state.zones, () => nextBoundary(state, now));
      if (boundary === null) return refuse("boundary", now + PERMIT_MS);
      if (boundary < now + PERMIT_MS) return refuse("boundary", boundary + 1_000);
    }
    // Q9: the withheld lookup, the same map `reapply` builds.
    const withheld: Record<string, string> = {};
    for (const sha of body.shas) {
      const record = state.images.find((r) => r.sha256 === sha && isWithheld(r));
      if (record) withheld[sha] = imageMarker(record, state);
    }
    // Q10.
    // The reads took the whole window: the decision is stale, and a permit would land closed.
    if (monoMs() - mono >= PERMIT_MS) {
      if (pruned) writePermits(path, file);
      return { ok: false, reason: "busy", retryAtMs: deps.now() + 1_000 };
    }
    const permit = grantPermit(file, { kind: body.kind, ...(body.thread ? { thread: body.thread } : {}), shas: [...body.shas], members: body.members.map((m) => m.evalId) }, mono);
    writePermits(path, file);
    runTestHooks.permitGranted?.();
    return { ok: true, permit: permit.id, withheld, gate };
  } finally {
    releasePermitLock(path);
    if (startRead) void refreshIfDeciding(gymHost, startRead.gym, 60_000, 5_000);
  }
}

/** `/commit` and `/abort`: close the permit (§4.3). Both only shorten a hold. */
export async function permitClose(id: string): Promise<{ ok: boolean }> {
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await acquirePermitLock(path);
  try {
    const file = readPermits(path);
    const closed = closePermit(file, id);
    prune(file);
    writePermits(path, file);
    return { ok: closed };
  } finally {
    releasePermitLock(path);
  }
}

/** `POST /native/v1/admit/probe` (§8.4): Q2, Q4-Q6, `armed` and `nextBoundary`; records nothing. */
export async function permitProbe(): Promise<{ busy: boolean; gate: GateView }> {
  if (gateDisabled()) return { busy: false, gate: DISABLED_VIEW(deps.now()) };
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await acquirePermitLock(path);
  try {
    const busy = markerLive(readPermits(path).hold);
    const state = readStateUncached();
    // Read after the reads (m3 H2): the view is of the state as read, at the latest time.
    return { busy, gate: gateView(state, deps.now()) };
  } finally {
    releasePermitLock(path);
  }
}

/** Tests only (X-3, Z-1): the save path and the conflict check, which nothing else may call. */
export const testOnlyRunInternals = {
  saveState: (state: GateState) => saveState(state),
  conflicting,
  serialized,
  /** Runs queued or running on this copy's `serialized` queue (the P-16b peer orders X, R, Y by it). */
  queued: () => queued,
  /** The gate's own `armed` (B-edge, B-oracle); evaluate under the state's zones. */
  armed: (state: GateState, now: number) => armed(state, now),
};

/**
 * Photo verdicts waiting for their state to be saved. Keyed by the state
 * object, so Bubble hears of a credit only once it is on disk, and a decision
 * that throws before saving leaves nothing behind.
 */
const pendingNotices = new WeakMap<GateState, NoticeEvent[]>();
/**
 * Saved verdicts whose notice could not be queued (the store's lock was busy
 * or the disk failed); tried again before the next notice or flush. Lost on a
 * restart: a credit is never held back for its notice.
 */
let unqueued: Array<{ events: NoticeEvent[]; tail: string }> = [];
const UNQUEUED_MAX = 50;

function queueNotices(now: number): void {
  while (unqueued.length) {
    const { events, tail } = unqueued[0];
    addNotice(statePath(), events, tail, now);
    unqueued.shift();
  }
}

function sendNotices(state: GateState): void {
  const events = pendingNotices.get(state);
  if (!events?.length) return;
  pendingNotices.delete(state);
  const now = deps.now();
  const tail = noticeTail(state, now);
  unqueued.push({ events, tail });
  if (unqueued.length > UNQUEUED_MAX) unqueued = unqueued.slice(-UNQUEUED_MAX);
  try {
    queueNotices(now);
  } catch (error) {
    // The credit is already saved; a lost notice must never fail the gate.
    console.error("hygiene-gate: could not queue a photo notice; retrying on the next flush:", (error as Error).message);
  }
}

/** Bubble's one-line view of a photo the gate just recorded; null for photos nobody asked about. */
function noticeEvent(record: ImageRecord, line: string | null, state: GateState, only?: ProofTarget): NoticeEvent | null {
  const time = clockLabel(Date.parse(record.at));
  if (record.verdict === "accepted") {
    const slot = record.slot;
    let what = slot ? slotLabel(slot, state) : (record.kind ?? "photo");
    // "night teeth 23:16", not "night teeth (Nov 5) 23:16"; a late credit for yesterday keeps its day.
    if (slot && slot.split("/")[0] === localTime(Date.parse(record.at)).day) what = what.replace(/ \([^)]*\)$/, "");
    return { kind: "credited", text: `${what}${record.reading ? ` (${record.reading})` : ""} ${time}` };
  }
  // Unneeded, gym-only, an everyday photo sent while BYPASS was open, or one never meant as
  // proof (a screenshot checked because something is due later): nobody needs to hear of it.
  if (record.gymOnly || record.verdict === "unneeded" || !line || !reportPhotoOutcome(record)) return null;
  // An outage replay of a photo the gate already credited (the follower lost the reply) is the
  // same photo, not a second try: Bubble was told "credited" and must not hear "rejected".
  if (
    record.verdict === "duplicate" &&
    record.source.thread === "outage" &&
    // The same proofs checkImage's copy check counts.
    state.images.some((r) => r !== record && r.sha256 === record.sha256 && (r.verdict === "accepted" || r.verdict === "unneeded") && !r.gymOnly)
  )
    return null;
  const what = record.kind && record.kind !== "none" ? record.kind : (only?.kind ?? "photo");
  const why =
    record.verdict === "duplicate"
      ? (record.reason ?? "copy of an earlier photo")
      : record.verdict === "stale"
        ? "photo too old"
        : line.includes("too soon")
          ? "too soon to finish the walk"
          : line.includes("isn't due")
            ? "not due right now"
            : line.includes("not clear enough")
              ? "not clear enough"
              : (record.reason || "no proof visible");
  return { kind: "rejected", text: `${what} (${why.slice(0, 100)})` };
}

/** Refresh `seenAt` for an unchanged zone at most this often (it costs a state write). */
const ZONE_SEEN_EVERY_MS = 3_600_000;
const unknownZonesLogged = new Set<string>();

/**
 * Records the phone's zone from Cairn's status read (X-Device-Time-Zone). An
 * unknown zone is logged once and ignored: the last good one stays. A change
 * is logged and can open the gate (a travel day), so held chats are released.
 */
export async function noteDeviceZone(raw: string): Promise<void> {
  const named = raw.trim();
  if (!knownZone(named)) {
    // Logged once per name, and only for the first few names, so a bad client can't grow the set or the log.
    if (unknownZonesLogged.size < 32 && !unknownZonesLogged.has(named.slice(0, 64))) {
      unknownZonesLogged.add(named.slice(0, 64));
      console.error(`hygiene-gate: ignored unknown device time zone ${JSON.stringify(named.slice(0, 64))}; keeping ${zoneAt(deps.now())}`);
    }
    return;
  }
  // A zone showing Vancouver's clock now (America/Cambridge_Bay) is Vancouver: no change, no travel day.
  const zone = canonicalZone(named, deps.now());
  const lastZone = (last: ZoneChange | undefined) => last && canonicalZone(last.zone, Date.parse(last.from));
  const needed = (state: GateState, now: number) => {
    const last = state.zones?.at(-1);
    // The first report starts the record (Vancouver included), so a later change knows when the old zone was last seen.
    if (!last) return true;
    if (lastZone(last) !== zone || last.zone !== zone) return true;
    return now - Date.parse(last.seenAt ?? last.from) >= ZONE_SEEN_EVERY_MS;
  };
  // Most reads change nothing: skip the lock.
  if (!needed(loadState(), deps.now())) return;
  await serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    if (!needed(state, now)) return;
    const nowIso = new Date(now).toISOString();
    const zones = (state.zones ??= []);
    const last = zones.at(-1);
    const previous = lastZone(last);
    if (last && previous === zone) {
      // A stored alias is written back under its Vancouver name.
      last.zone = zone;
      last.seenAt = nowIso;
    } else {
      if (last) console.error(`hygiene-gate: device time zone ${previous ?? last.zone} -> ${zone}${named === zone ? "" : ` (reported ${named})`}`);
      zones.push({ zone, from: nowIso, seenAt: nowIso });
    }
    // Keep a year of history, plus the entry in effect before it.
    const cutoff = now - RETAIN_MS;
    while (zones.length > 1 && Date.parse(zones[1].from) < cutoff) zones.shift();
    saveState(state);
    // A first report of Vancouver only starts the record; nothing about the gate changed.
    if ((previous ?? TIME_ZONE) !== zone) release(state, now, "time zone changed");
  });
}

/** For tests: forget the cached state so a new HYGIENE_GATE_STATE takes effect. */
export function resetGateCache(): void {
  cache = null;
  lastWritten.clear();
}

let queue: Promise<unknown> = Promise.resolve();
/** Runs queued or running in this process (§4.3: the hold marker clears when this reaches 0). */
let queued = 0;

/**
 * Hold the gate's cross-process lock for a whole decision (alex-0230 F7): during a
 * handoff two copies run, and each reads the state, awaits a photo check, then
 * writes. Without this, the slower one would write its stale copy over the other's
 * proofs and rulings. A dead holder's lock is taken over (filelock).
 */
async function withStateLock<T>(work: () => Promise<T>): Promise<T> {
  const path = `${statePath()}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  while (!tryLock(path).held) {
    // Another copy holds it (a handoff): register this copy so a marker outlives our queue (E5).
    await registerThisCopy();
    await Bun.sleep(25);
  }
  try {
    await markerBusyAgain();
    return await work();
  } finally {
    unlock(path);
  }
}

function serialized<T>(work: () => Promise<T>): Promise<T> {
  queued++;
  const locked = () => withStateLock(() => runOnce(work));
  const run = queue.then(locked, locked).finally(() => {
    if (--queued === 0) void queueEmptied();
  });
  queue = run.catch(() => {});
  return run;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * One run, still under the state lock from start to end (dhg3 §4.4): `work`, then the commit
 * of a staged save, then DONE (effects) or FAILED (the first staged save's error policy). The
 * caller gets its answer only after that, so a reply never precedes the state it reports.
 */
async function runOnce<T>(work: () => Promise<T>): Promise<T> {
  const store = newRun();
  let outcome: Outcome<T>;
  try {
    outcome = { ok: true, value: await inRun(store, work) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  // Effects start flushes and timers; none of them may inherit the finished run's store.
  return outsideRun(() => endRun(store, outcome));
}

async function endRun<T>(store: RunStore, outcome: Outcome<T>): Promise<T> {
  if (store.staged) {
    try {
      await commitStaged(store);
    } catch (error) {
      // The state reached disk before the throw: that is DONE, not FAILED (r2 B-M1).
      if (store.committed) {
        console.error("hygiene-gate: after a committed save:", (error as Error).message);
        return doneRun(store, outcome);
      }
      return failRun(store, error, outcome);
    }
  }
  return doneRun(store, outcome);
}

/**
 * Renames the run's staged state once no open permit conflicts with it. Waits in 25 ms steps,
 * at most until the conflicting permits expire (G after their grant), never blocking the
 * event loop. Throws when the write fails: that is FAILED.
 */
async function commitStaged(store: RunStore): Promise<void> {
  const path = statePath();
  await runTestHooks.beforeCommit?.();
  for (;;) {
    await acquirePermitLock(path);
    let wait: number;
    try {
      const file = readPermits(path);
      const staged = store.staged as GateState;
      const open = openPermits(file);
      const blocking = open.length ? conflicting(staged, readStateUncached(), open) : [];
      if (!blocking.length) {
        runTestHooks.commitWrite?.();
        if (writeStateFile(staged, () => (store.committed = true))) store.renames++;
        // The state is on disk: this run is DONE whatever happens to the marker (r1 O-M1). A
        // marker left "holding" only bounds new permits until its heartbeat or queue clears it.
        if (ownMarker(file.hold))
          try {
            file.hold!.phase = "draining";
            file.hold!.heartbeatMono = monoMs();
            runTestHooks.markerWrite?.();
            writePermits(path, file);
          } catch (error) {
            console.error("hygiene-gate: could not mark the hold marker draining after a commit:", (error as Error).message);
          }
        return;
      }
      // The marker only bounds the wait (no new permit while it lives); safety is the wait itself.
      if (ensureMarker(file)) writePermits(path, file);
      noteMarker(file);
      wait = Math.max(1, Math.min(25, ...blocking.map((p) => remainingMs(p))));
    } finally {
      releasePermitLock(path);
    }
    await Bun.sleep(wait);
  }
}

function contained(what: string, effect: () => void): void {
  try {
    effect();
  } catch (error) {
    // MF3: one effect's failure never changes the run's answer or stops the next effect.
    console.error(`hygiene-gate: ${what} failed; the next release or flush retries it:`, (error as Error).message);
  }
}

/** DONE: the run's state is on disk. Settle its fenced wakes, run its effects, send its notices. */
function doneRun<T>(store: RunStore, outcome: Outcome<T>): T {
  runTestHooks.beforeDone?.();
  liveRuns.delete(store.run);
  // Only a run that fenced a wake has one to make sendable now; the next flush settles the rest.
  if (store.fenced) contained("settling fenced wakes", () => settleFences(statePath()));
  for (const effect of store.effects) contained(`a run's ${effect.kind}`, effect.done);
  if (store.staged) for (const staged of store.stagedObjects) sendNotices(staged as GateState);
  store.staged = null;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/**
 * FAILED: the staged state never reached disk (§4.4.2). Its notices are dropped; fenced wakes
 * are settled by their markers; a release is re-derived from the committed state at the
 * authority's time now (MF1, MF2); kicks run. Then the first staged save's policy decides the
 * answer: a fixed result, swallow (the run's own result), or the commit error, as a
 * synchronous failure of that save would have.
 */
function failRun<T>(store: RunStore, error: unknown, outcome: Outcome<T>): T {
  liveRuns.delete(store.run);
  for (const staged of store.stagedObjects) pendingNotices.delete(staged as GateState);
  store.staged = null;
  console.error("hygiene-gate: a held state save failed at its commit:", (error as Error).message);
  contained("restoring the zone history", () => setZoneHistory(readStateUncached().zones));
  if (store.fenced) contained("settling fenced wakes", () => settleFences(statePath()));
  for (const effect of store.effects) if (effect.failed) contained(`a failed run's ${effect.kind}`, effect.failed);
  const policy = store.firstPolicy;
  if (policy?.kind === "result") return policy.value as T;
  if (policy?.kind === "swallow") {
    console.error(policy.log, (error as Error).message);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  throw error;
}

// ---- The hold marker this process set, and this copy's registration (§4.3, E5) ----

let markerTimer: ReturnType<typeof setInterval> | null = null;
/** This copy has an entry in `copies` (it waited for the state lock); cleared at queue empty. */
let copyRegistered = false;
/** This process set `holderIdle` on its marker; the next run start unsets it. */
let idleFlagged = false;

/** Starts the 5 s heartbeat while the marker in `file` is ours. */
function noteMarker(file: PermitFile): void {
  if (ownMarker(file.hold)) startHeartbeat();
}

/** One `unref`'d timer refreshes this process's marker and its copy entry, while it has either. */
function startHeartbeat(): void {
  if (markerTimer) return;
  markerTimer = setInterval(() => {
    const path = statePath();
    if (!tryPermitLock(path)) return;
    try {
      const now = readPermits(path);
      const mono = monoMs();
      if (copyRegistered) registerCopy(now, mono);
      if (ownMarker(now.hold)) now.hold!.heartbeatMono = mono;
      else if (!copyRegistered) return stopHeartbeat();
      writePermits(path, now);
    } catch (error) {
      console.error("hygiene-gate: hold marker heartbeat failed:", (error as Error).message);
    } finally {
      releasePermitLock(path);
    }
  }, 5_000);
  markerTimer.unref();
}

function stopHeartbeat(): void {
  if (markerTimer) clearInterval(markerTimer);
  markerTimer = null;
}

/** This process's queue is empty: clear its marker (no other copy is registered before M2). */
async function queueEmptied(): Promise<void> {
  // The epoch ends once the queue is empty and stays so: here with no marker timer (r1 Boole
  // M1: a marker the cap removed stopped the heartbeat, and keeping the old start would make
  // the next epoch's marker born dead), else under the permit lock below. A run queued while
  // this waits for that lock is the same busy epoch, so its start stays (m3 Mencius L1).
  if (!markerTimer) {
    endEpoch();
    return;
  }
  const path = statePath();
  try {
    await acquirePermitLock(path);
    try {
      if (queued) return;
      endEpoch();
      const file = readPermits(path);
      const mono = monoMs();
      let changed = prune(file, mono);
      let clearedOwn = false;
      // E5: the holder's marker clears only when no other live copy is registered; else it
      // waits, idle, for the last of them to unregister and clear it.
      if (ownMarker(file.hold)) {
        if (otherCopyLive(file, mono)) {
          file.hold!.holderIdle = true;
          file.hold!.heartbeatMono = mono;
          idleFlagged = true;
        } else {
          file.hold = null;
          clearedOwn = true;
        }
        changed = true;
      }
      if (copyRegistered && unregisterCopy(file, mono)) changed = true;
      copyRegistered = false;
      if (changed) writePermits(path, file);
      if (clearedOwn) runTestHooks.markerCleared?.();
      if (!ownMarker(file.hold)) stopHeartbeat();
    } finally {
      releasePermitLock(path);
    }
  } catch (error) {
    console.error("hygiene-gate: could not clear the hold marker or this copy's entry (each dies within 15 s):", (error as Error).message);
    if (!queued) endEpoch();
    copyRegistered = false;
    stopHeartbeat();
  }
}

/** A run starts while this process's marker says idle: it is not idle any more (E5). */
async function markerBusyAgain(): Promise<void> {
  if (!idleFlagged) return;
  idleFlagged = false;
  const path = statePath();
  try {
    await acquirePermitLock(path);
    try {
      const file = readPermits(path);
      if (!ownMarker(file.hold)) return;
      file.hold!.holderIdle = false;
      file.hold!.heartbeatMono = monoMs();
      writePermits(path, file);
    } finally {
      releasePermitLock(path);
    }
  } catch (error) {
    console.error("hygiene-gate: could not mark the hold marker busy:", (error as Error).message);
  }
}

/**
 * This copy failed to take the state lock: register it, once per queue (E5). Never throws.
 *
 * Two limits of the §4.6 proof, stated (r4 Jason L4): the registration lands only once this
 * copy gets the permit lock, so it can trail the failed `tryLock` by that wait; a holder that
 * clears its marker in that gap lets one grant through, so the copy's head can meet a second
 * epoch for about that gap (milliseconds). And the bound holds only while each holder's event
 * loop beats every 15 s: a longer synchronous stall makes its marker dead (§4.3), which loses
 * the bound, not safety; saves still wait for every real conflict.
 */
async function registerThisCopy(): Promise<void> {
  if (copyRegistered) return;
  const path = statePath();
  try {
    await acquirePermitLock(path);
    try {
      const file = readPermits(path);
      prune(file);
      registerCopy(file);
      // This copy has queued work again: an idle marker of its own is busy from this same
      // write, not only once the state lock is taken (m3 H1; markerBusyAgain is then a no-op).
      if (ownMarker(file.hold) && file.hold!.holderIdle) {
        file.hold!.holderIdle = false;
        file.hold!.heartbeatMono = monoMs();
        idleFlagged = false;
      }
      writePermits(path, file);
      copyRegistered = true;
      startHeartbeat();
    } finally {
      releasePermitLock(path);
    }
  } catch (error) {
    // Only the bound is lost (§4.6): saves still wait for every real conflict.
    console.error("hygiene-gate: could not register this copy while it waits:", (error as Error).message);
  }
}

// ---- Request rewriting (applied to every forwarded request) ----

function cloneItem(item: ResponseInputItem): ResponseInputItem {
  return { ...item, content: partsOf(item).map((part) => ({ ...part })) };
}

/**
 * Puts back everything the gate ever changed in this thread's history, the
 * same way every time: withheld proof photos become their marker, and each
 * hidden note returns to the message it was first attached to.
 */
export function reapply(request: ResponsesRequest, state: GateState): ResponsesRequest {
  if (!Array.isArray(request.input)) return request;
  const withheld = new Map<string, ImageRecord>();
  for (const record of state.images)
    if (isWithheld(record) && !withheld.has(record.sha256)) withheld.set(record.sha256, record);
  const thread = request.prompt_cache_key;
  const notes = thread ? state.notes.filter((n) => n.thread === thread) : [];
  if (!withheld.size && !notes.length) return request;

  let input: ResponseInputItem[] | null = null;
  const edit = (index: number) => {
    input ??= (request.input as ResponseInputItem[]).slice();
    if (input[index] === (request.input as ResponseInputItem[])[index]) input[index] = cloneItem(input[index]);
    return input[index];
  };
  const original = request.input;
  if (withheld.size) {
    original.forEach((item, index) => {
      if (item?.role !== "user") return;
      partsOf(item).forEach((part, partIndex) => {
        if (part.type !== "input_image" || typeof part.image_url !== "string") return;
        const decoded = decodeDataUrl(part.image_url);
        const record = decoded && withheld.get(sha256(decoded.bytes));
        if (!record || wasDelivered(part.image_url)) return;
        const target = edit(index);
        (target.content as ReturnType<typeof partsOf>)[partIndex] = {
          type: "input_text",
          text: imageMarker(record, state),
        };
      });
    });
  }
  if (notes.length) {
    const keys = messageKeys(original);
    for (const [index, key] of keys) {
      const attached = notes.filter((n) => n.key === key);
      if (!attached.length || hasNote(original[index])) continue;
      const target = edit(index);
      target.content = [...partsOf(target), ...attached.map((n) => ({ type: "input_text", text: n.text }))];
    }
  }
  return input ? { ...request, input } : request;
}

// ---- Decisions ----

export type GateDecision =
  | { action: "forward"; request: ResponsesRequest; gateUnavailable?: boolean; deliveryTicket?:string }
  | { action: "respond"; text: string; restrictedAsk?: boolean };

/**
 * The checking reply. Only a message with no photo of its own gets it (checkingPredicate rules
 * out a turn with images, which waits for the lock), so it names the other photo, not this one.
 */
export const CHECKING_TEXT =
  "📸 another photo is being checked. This message is held; the chat wakes on its own once the gate unlocks.";

const forward = (request: ResponsesRequest, gateUnavailable = false): GateDecision =>
  ({ action: "forward", request, ...(gateUnavailable ? { gateUnavailable: true } : {}) });

const armed = (state: GateState, now: number) => outstanding(state, now).length > 0 && !bypassActive(state, now);

/** Sends queued wakes now; the server's timer retries any that fail. */
export async function flushWakes(): Promise<void> {
  if (!remoteGate()) {
    if (loadState().asks?.length) await serialized(async () => {
      const state = structuredClone(loadState());
      reconcileAsks(state, deps.now());
      saveState(state);
      for (const ask of state.asks ?? []) if (askPending(ask)) queueAskWake(statePath(), ask, ASK_OWNER);
    });
    await refreshFaults();
    if (loadState().bedtime?.requests.some(r => r.status === "pending" && !r.notificationQueuedAt && Date.parse(r.at) + BEDTIME_MS > deps.now()))
      await serialized(async () => { queueBedtimeRequests(structuredClone(loadState())); });
    if (loadState().settingsLock?.notices?.some(n => !n.queuedAt))
      await serialized(async () => { queueLockNotices(structuredClone(loadState())); });
    // A flush with the gate open hints daemon holds too (H-1); coalesced, so cheap.
    // Contained: a throw here must never skip the legacy wake flush below (M3 r2, Lorentz L2).
    contained("hinting daemon holds", () => {
      const state = loadState();
      if (!withZones(state.zones, () => armed(state, deps.now()))) hintDaemonHolds();
    });
  }
  try {
    queueNotices(deps.now());
  } catch (error) {
    console.error("hygiene-gate: could not queue a photo notice; retrying on the next flush:", (error as Error).message);
  }
  await flushWakeQueue(statePath(), deps.wake, deps.now);
}

/** Starts a wake flush; inside a run, at the run's end, once its state is on disk (dhg3 E1). */
function kickWakes(): void {
  const run = currentRun();
  if (run) {
    run.effects.push({ kind: "kick", done: kickWakes, failed: kickWakes });
    return;
  }
  void flushWakes().catch((error) => console.error("hygiene-gate: wake flush failed:", (error as Error).message));
}

/** Retry wakes that could not be sent (Today down, daemon restarting). */
export function startWakeRetries(intervalMs = 30_000): () => Promise<void> {
  const timer = setInterval(() => {
    void flushAskObservations();
    if (remoteGate()) return;
    if (!gateDisabled()) kickWakes();
    else void Promise.all([flushLockNotices(), loadState().asks?.some(askPending) ? flushWakes() : Promise.resolve()]).catch((error) => console.error("hygiene-gate: settings-lock notice flush failed:", (error as Error).message));
  }, intervalMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await wakesIdle();
  };
}

/**
 * After a decision that leaves the gate open, release what it held: other
 * chats get a wake, `current` gets the list back for a note on its own turn.
 * Inside a run the release is planned now and applied at the run's end, once its
 * state (the note among it) is on disk (dhg3 E1, C2).
 */
function release(state: GateState, now: number, reason: string, current?: string) {
  const before = JSON.stringify(state.asks);
  reconcileAsks(state, now);
  if (JSON.stringify(state.asks) !== before) saveState(state);
  if (armed(state, now)) return null;
  const run = currentRun();
  // The gate is open: hint the chats with daemon holds, once their decision is on disk.
  if (run) run.effects.push({ kind: "hint", done: hintDaemonHolds, failed: hintDaemonHolds });
  else hintDaemonHolds();
  if (!run) {
    const released = releaseHeld(statePath(), now, reason, current, askReceipts(state));
    if (released?.woke) kickWakes();
    return released;
  }
  const plan = planRelease(statePath(), now, reason, current, askReceipts(state), coveredKeys(state));
  if (!plan) return null;
  run.effects.push({
    kind: "release",
    done: () => {
      applyRelease(statePath(), plan);
      if (plan.result?.woke) kickWakes();
    },
    failed: () => releaseFromDisk(reason, current),
  });
  return plan.result;
}

const askReceipts = (state: GateState) =>
  new Map((state.asks ?? []).filter(a => a.state === "ruled" && a.receipt).map(a => [`${a.origin.thread}/${a.fallbackKey}`, a.receipt!]));

/** A chat's hint again after this long, even with the same holds: its first may have been lost. */
const HINT_REPEAT_MS = 5 * 60_000;
/** Per `thread@machine`: the hold keys last hinted, and when. */
const hinted = new Map<string, { keys: string; at: number }>();

/**
 * The gate is open (or a run that found it open failed: a stray hint is harmless, §9.2): hint
 * each chat with daemon holds (§9.1, H-1), coalesced per chat. A chat is hinted again when its
 * set of holds changed or after HINT_REPEAT_MS. Hints only schedule the daemon's re-admission,
 * which releases nothing unless the gate admits it; so this never throws and never waits.
 */
function hintDaemonHolds(): void {
  let held;
  try {
    held = liveDaemonHolds(readDaemonHeld(statePath()), deps.now());
  } catch (error) {
    console.error("hygiene-gate: could not read the daemon holds for a release hint:", (error as Error).message);
    return;
  }
  const chats = new Map<string, { thread: string; machine: string; keys: string[] }>();
  for (const h of held) {
    const id = `${h.thread}@${h.machine}`;
    const chat = chats.get(id) ?? { thread: h.thread, machine: h.machine, keys: [] };
    chat.keys.push(h.key);
    chats.set(id, chat);
  }
  for (const id of hinted.keys()) if (!chats.has(id)) hinted.delete(id);
  const now = deps.now();
  for (const [id, chat] of chats) {
    const keys = chat.keys.sort().join("\n");
    const last = hinted.get(id);
    if (last && last.keys === keys && now - last.at < HINT_REPEAT_MS && now >= last.at) continue;
    hinted.set(id, { keys, at: now });
    void deps.hint({ thread: chat.thread, machine: chat.machine }).catch((error) => console.error("hygiene-gate: release hint failed:", (error as Error).message));
  }
}

/**
 * A failed run's release (dhg3 C3, MF1, MF2): what the committed state justifies, judged at
 * the authority's time now, never the plan's. Other chats are released when the disk is
 * clear, whatever this run renamed; the current chat's messages stay held, because the note
 * that would have carried them did not commit.
 */
function releaseFromDisk(reason: string, current?: string): void {
  const disk = readStateUncached();
  const now = deps.now();
  if (withZones(disk.zones, () => armed(disk, now))) return;
  const plan = planRelease(statePath(), now, reason, current, askReceipts(disk), coveredKeys(disk));
  if (!plan) return;
  const noted = new Set(plan.noteKeys);
  applyRelease(statePath(), { ...plan, remove: plan.remove.filter((key) => !noted.has(key)) });
  if (plan.result?.woke) kickWakes();
}

/**
 * `gym`: this photo added a gym check-in (save the state; the gate may have
 * opened). `retry`: the hygiene check failed and the same photo should be
 * sent again; nothing about its hygiene verdict was recorded.
 */
type ImageOutcome = { line: string | null; record?: ImageRecord; gym?: boolean; retry?: boolean };

/** Restricts a check to one requirement type (Cairn says which proof it sends). */
export type ProofTarget = { kind: ProofKind; slot: (name: string) => boolean };

async function checkImageRecorded(
  state: GateState,
  url: string,
  source: { thread: string; key: string },
  now: number,
  only?: ProofTarget,
  sentAt?: number,
  contextual = false,
): Promise<ImageOutcome> {
  const due = only || bypassActive(state, now) ? [] : outstanding(state, now);
  // The lock this photo was sent under, read before it can fill anything.
  const photoLock = due.some((r) => r.kind !== "gym");
  const gymLocked = due.some((r) => r.kind === "gym");
  const gymOnlyLock = gymLocked && !photoLock;
  const kinds = gymOnlyLock ? wantedKinds(state, now) : [];
  // A gym photo also goes through the hygiene check: a shower photo at the gym is still a shower photo.
  const gym = only ? null : await gymPhoto(state, url, now, gymLocked);
  // Refusals nobody needs to read, by that lock. With a photo requirement locked, every refusal
  // shows: the photo may be for it. Under a gym-only lock, "nothing" and "a kind that isn't due"
  // are not the answer (Dec 8 13:42, BYPASS #83); "not clear enough" on a due kind still is.
  // Unlocked chat checks announce credits only. A failed checker still needs a retry.
  const quiet = (r: ImageRecord | undefined) => {
    if (r && !reportPhotoOutcome(r)) return true;
    if (r?.verdict !== "rejected" || photoLock) return false;
    if (gymOnlyLock) return !r.kind || r.kind === "none" || !kinds.includes(r.kind as ProofKind);
    return !!gym?.atGym && r.kind === "none";
  };
  const before = state.images.length;
  const outcome = await whileChecking(statePath(), () => checkImage(state, url, source, now, only, sentAt, contextual));
  // Only a record this call added is news; a retried message returns its first verdict silently.
  const added = state.images.length > before ? state.images.at(-1) : undefined;
  const event = added && !quiet(added) ? noticeEvent(added, outcome.line, state, only) : null;
  if (event) pendingNotices.set(state, [...(pendingNotices.get(state) ?? []), event]);
  const result = outcome.record || state.images.length === before ? outcome : { ...outcome, record: state.images.at(-1) };
  if (!gym || (!due.length && !gym.recorded)) return quiet(result.record) && !result.retry ? { ...result, line: null } : result;
  // A hygiene photo that counted was not meant for the gym: no "not counted for the gym" line.
  if (!gym.atGym && result.record?.verdict === "accepted") return result;
  let record = result.record;
  // Nothing hygiene-related was due (no record, no line, no retry): keep a gymOnly record as
  // the photo's trace. It never proved hygiene, so it is left out of the copy checks; an exact
  // resend is stale for hygiene after 30 minutes anyway. A checker error stays retryable.
  if (!record && !result.line && !result.retry && gym.recorded) {
    record = {
      sha256: gym.hash,
      dhash: gym.dhash,
      at: new Date(now).toISOString(),
      source,
      kind: null,
      verdict: "unneeded",
      reason: "gym photo",
      gymOnly: true,
    };
    state.images.push(record);
  }
  const hygieneLine = quiet(record) && !result.retry ? null : result.line;
  return {
    line: hygieneLine ? `${gym.line}\n${hygieneLine}` : gym.line,
    ...(record ? { record } : {}),
    gym: gym.recorded,
    ...(result.retry ? { retry: true } : {}),
  };
}

/**
 * A photo taken at the gym while a plan could use it (Alex, 2026-11-02: a
 * geotagged photo at Gold's plus the Uplifting log counts if Uplifting's
 * location fails). Needs a fresh camera time and GPS inside the gym radius;
 * it is stored as a Start check-in with its dhash, distance only. A replay or
 * a near copy of an earlier gym photo or hygiene proof earns nothing, whatever
 * the hygiene verdict was. Null when the photo isn't a gym photo, except under
 * a gym lock (`locked`): then a photo without the evidence gets a line saying
 * why it didn't count (`atGym` false), so the hygiene verdict isn't the only answer.
 */
async function gymPhoto(
  state: GateState,
  url: string,
  now: number,
  locked = false,
): Promise<{ line: string; recorded: boolean; atGym: boolean; hash: string; dhash: string | null } | null> {
  if (!state.gym || !gymPhotoWanted(state.gym, now)) return null;
  const decoded = decodeDataUrl(url);
  if (!decoded) return null;
  const notCounted = (why: string) =>
    locked ? { line: `💪 not counted for the gym: ${why}.`, recorded: false, atGym: false, hash: sha256(decoded.bytes), dhash: null } : null;
  const taken = await deps.captureTime(decoded.bytes);
  if (taken === null) {
    if (!locked) return null;
    const fix = await deps.gpsFix(decoded.bytes);
    return notCounted(fix ? "this photo has no camera time" : "this photo has no camera time or location (photos sent in a chat lose them)");
  }
  if (now - taken > EXIF_MAX_AGE_MS) return notCounted(`it was taken ${Math.round((now - taken) / 60_000)} min before sending (limit ${EXIF_MAX_AGE_MS / 60_000})`);
  if (taken - now > EXIF_FUTURE_SLACK_MS) return notCounted("its camera time is in the future");
  const fix = await deps.gpsFix(decoded.bytes);
  if (!fix) return notCounted("this photo has no location");
  const s = gymSettings(state.gym);
  const distance = distanceM(fix, s.gym);
  if (!(distance <= s.gym.radiusM)) return notCounted(`it was taken ${Math.round(distance)} m from ${s.gym.name} (limit ${s.gym.radiusM} m)`);
  const hash = sha256(decoded.bytes);
  const dhash = await deps.dhash(decoded.bytes);
  const near = (a: string, b: string) => hammingDistance(a, b) <= NEAR_DUPLICATE_BITS;
  // An earlier hygiene proof (or its near copy) can't be reused as a gym photo either.
  // Gym-only records are left out: gym-to-gym near copies are judged by recordGymPhoto within
  // 12 h, so the same mirror and pose on another day still counts. Real hygiene proofs (even one
  // that was also a gym photo) stay in for all time.
  const proofs = state.images.filter((r) => (r.verdict === "accepted" || r.verdict === "unneeded") && !r.gymOnly);
  // An exact copy of a hygiene proof (a dual-purpose gym photo included) is a replay, a near
  // copy never counts. A gym-only photo's resend is called a replay by recordGymPhoto.
  const exactProof = proofs.some((r) => r.sha256 === hash);
  const reused = proofs.some((r) => r.sha256 !== hash && r.dhash && dhash && near(r.dhash, dhash));
  const at = Math.min(taken, now);
  const outcome = exactProof
    ? "replay"
    : reused
      ? "near"
      : recordGymPhoto(state.gym, { id: hash.slice(0, 16), distanceM: distance, at, now, dhash }, near);
  const line =
    outcome === "recorded"
      ? `💪 gym photo recorded: ${Math.round(distance)} m from ${s.gym.name} at ${clockLabel(at)}. It stands in for Uplifting's location; the session counts once the Uplifting workout it was taken during syncs (at least ${s.minMinutes} min and ${s.minSets} sets).`
      : outcome === "replay"
        ? "💪 this gym photo was already counted."
        : "💪 not counted for the gym: it is a copy of an earlier photo.";
  return { line, recorded: outcome === "recorded", atGym: true, hash, dhash };
}

/**
 * Keeps a refused photo that was sent as proof (through Cairn, or to unlock the gate), so a
 * wrong refusal can be looked at later. Chat images checked in passing are not kept.
 */
async function keepRefused(record: ImageRecord, decoded: DecodedImage, now: number): Promise<void> {
  if (!record.locked && record.source.thread !== "cairn") return;
  try {
    const keep = await deps.stripGps(decoded);
    if (!keep) throw new Error("could not remove the photo's location tags");
    record.refusedFile = deps.archiveRejected(keep, record.kind ?? "none", now, record.sha256);
  } catch (error) {
    console.error("hygiene-gate: could not keep the refused photo:", (error as Error).message);
  }
}

async function checkImage(
  state: GateState,
  url: string,
  source: { thread: string; key: string },
  now: number,
  only?: ProofTarget,
  /** When Alex pressed send, already bounded by `sendTime`; the EXIF age is measured from it. */
  sentAt?: number,
  contextual = false,
): Promise<ImageOutcome> {
  const decoded = decodeDataUrl(url);
  if (!decoded) return { line: null };
  const hash = sha256(decoded.bytes);
  // A retry or replay of the same message keeps its first verdict.
  const previous = state.images.find(
    (r) => r.sha256 === hash && r.source.thread === source.thread && r.source.key === source.key,
  );
  if (previous?.verdict === "accepted" && only &&
      (previous.kind !== only.kind || !previous.slot || !only.slot(previous.slot))) {
    return { line: "❌ this photo was accepted for a different requirement." };
  }
  if (previous) return { line: null, record: previous };
  const slotsFor = (kind: ProofKind) =>
    candidateSlots(state, kind, now).filter((name) => !only || (kind === only.kind && only.slot(name)));
  const kinds = only ? (slotsFor(only.kind).length ? [only.kind] : []) : wantedKinds(state, now);
  if (!kinds.length) return { line: only ? "❌ nothing of that kind is due right now." : null };
  const record: ImageRecord = {
    sha256: hash,
    dhash: null,
    at: new Date(now).toISOString(),
    source,
    kind: null,
    verdict: "rejected",
    // Read before this photo can fill anything: was it sent to unlock the gate?
    locked: outstanding(state, now).length > 0 && !bypassActive(state, now),
    ...(sentAt !== undefined ? { sentAt: new Date(sentAt).toISOString() } : {}),
  };
  // A known proof remains a proof even when a later caption describes it differently.
  const proofs = state.images.filter(r => (r.verdict === "accepted" || r.verdict === "unneeded") && !r.gymOnly);
  const exact = proofs.some(r => r.sha256 === hash);
  record.dhash = await deps.dhash(decoded.bytes);
  const near = record.dhash && proofs.some(r => r.dhash && hammingDistance(r.dhash, record.dhash!) <= NEAR_DUPLICATE_BITS);
  let contextualVerdict: Awaited<ReturnType<Classifier>> | undefined;
  if (contextual && !only && !exact && !near) {
    if (state.contextualImages?.some(r => r.sha256 === hash && r.source.thread === source.thread && r.source.key === source.key)) return { line: null };
    try {
      const penance = state.debts.find(d => `penance/${d.id}` === slotsFor("penance")[0]);
      contextualVerdict = await deps.classify(decoded, { kinds, penance: kinds.includes("penance") ? penance?.penance?.description : undefined });
    } catch (error) {
      console.error("hygiene-gate: classifier failed:", (error as Error).message);
      return { line: "⚠️ couldn't check the photo (classifier error). Send it again.", retry: true };
    }
    if (contextualVerdict.kind === "none") {
      (state.contextualImages ??= []).push({ sha256: hash, source, at: new Date(now).toISOString() });
      return { line: null };
    }
  }
  if (exact || near) {
    state.images.push({ ...record, verdict: "duplicate", reason: exact ? "exact copy of an earlier photo" : "near-copy of an earlier photo" });
    return { line: exact ? "❌ photo rejected: it is a copy of an earlier proof photo." : "❌ photo rejected: it is a near-copy of an earlier proof photo." };
  }
  const taken = await deps.captureTime(decoded.bytes);
  // Fresh at the moment Alex sent it: a proof that waited in Cairn's queue while the gate was
  // down is not older for the wait (Nov 14 shower, 34 min).
  const sent = sentAt ?? now;
  if (taken !== null && (sent - taken > EXIF_MAX_AGE_MS || taken - now > EXIF_FUTURE_SLACK_MS)) {
    const minutes = Math.round((sent - taken) / 60_000);
    state.images.push({ ...record, verdict: "stale", reason: `taken ${minutes} min before sending` });
    return { line: `❌ photo rejected: its camera timestamp is ${minutes} minutes old (limit 30).` };
  }
  // Classification and credit must refer to the same eligible (possibly explicitly targeted) debt.
  const penanceSlot = slotsFor("penance")[0];
  const penance = state.debts.find(d => `penance/${d.id}` === penanceSlot);
  let verdict;
  try {
    verdict = contextualVerdict ?? await deps.classify(decoded, {
      kinds,
      penance: kinds.includes("penance") ? penance?.penance?.description : undefined,
    });
  } catch (error) {
    // Not recorded: the same photo can be retried once the checker works.
    console.error("hygiene-gate: classifier failed:", (error as Error).message);
    return { line: "⚠️ couldn't check the photo (classifier error). Send it again, or reply the BYPASS line below.", retry: true };
  }
  record.kind = verdict.kind;
  record.reason = verdict.reason;
  // Kept so a later credit can tell "the wrong kind" from "not clear enough".
  if (Number.isFinite(verdict.confidence)) record.confidence = verdict.confidence;
  // A penance that asks for an everyday kind ("brushing your teeth before bed") takes that
  // kind's verdict when the kind itself isn't due, instead of refusing the very photo it asked
  // for as "not due" (Nov 4 01:23).
  if (
    kinds.includes("penance") &&
    verdict.kind !== "penance" &&
    verdict.kind !== "none" &&
    !kinds.includes(verdict.kind as ProofKind) &&
    penanceProofKinds(penance?.penance?.description).includes(verdict.kind as ProofKind)
  ) {
    verdict = { ...verdict, kind: "penance", reason: `${verdict.reason} (counts as the penance)` } as typeof verdict;
    record.kind = verdict.kind;
    record.reason = verdict.reason;
  }
  if (verdict.kind === "none" || !kinds.includes(verdict.kind as ProofKind)) {
    await keepRefused(record, decoded, now);
    state.images.push(record);
    return {
      line:
        verdict.kind === "none"
          ? `❌ photo not accepted: ${verdict.reason || "no hygiene proof visible"}`
          : `❌ photo looks like ${verdict.kind}, which isn't due right now.`,
    };
  }
  if (verdict.confidence < MIN_CONFIDENCE) {
    await keepRefused(record, decoded, now);
    state.images.push(record);
    return { line: `❌ photo not clear enough to accept: ${verdict.reason || "low confidence"}` };
  }
  const target = slotsFor(verdict.kind as ProofKind)[0];
  // An everyday outdoor or kitchen photo must not start a walk or count as creatine by accident,
  // and a pill-bottle photo sent to ask about the medicine must not count as pantoprazole:
  // only one sent to unlock the gate, during DELAY, for a requirement Alex moved (MOVE/LATER),
  // or through Cairn's proof flow counts. One exception: creatine or pantoprazole in a chat counts for a slot only
  // a travel day excuses, so the morning after a flight it can be sent without Cairn (Dec 3). Never
  // a walk: the gate is clear all travel day, and airport and street photos are common then
  // (review M1); a wrong creatine or pantoprazole fill is bounded to one a travel day and never locks.
  const pantoprazoleOrCreatine = verdict.kind === "creatine" || verdict.kind === "pantoprazole";
  const meant =
    (verdict.kind !== "walk" && !pantoprazoleOrCreatine) ||
    record.locked ||
    source.thread === "cairn" ||
    delayActive(state, now) ||
    (pantoprazoleOrCreatine && !!target && travelExcused(state, target, now)) ||
    (!!target && (state.moves ?? []).some((m) => m.slot === target || (target.endsWith("/morning-walk-start") && m.slot === target.replace(/-start$/, ""))));
  if (!target) {
    state.images.push({ ...record, verdict: "unneeded" });
    return { line: null };
  }
  if (!meant) {
    // Rejected, not unneeded: it stays out of the copy checks, so the same photo counts once
    // BYPASS ends. No line: the turn is forwarded, so nothing would show it.
    state.images.push({ ...record, reason: "not counted: sent while BYPASS was open" });
    return { line: null };
  }
  if (target.endsWith("/morning-walk")) {
    // Receipt time, not EXIF: chat attachments arrive with their camera time stripped.
    const started = walkStartedAt(state, localTime(now).day);
    if (started !== null && now - started < WALK_MS) {
      const from = clockLabel(started + WALK_MS);
      state.images.push({ ...record, reason: `walk second photo before ${from}` });
      return {
        line: `❌ too soon: the walk started at ${clockLabel(started)}; send the second outdoor photo from ${from}.`,
      };
    }
  }
  state.filled[target] = record.at;
  if (target.startsWith("penance/")) {
    const debt = state.debts.find((d) => `penance/${d.id}` === target);
    if (debt?.penance) {
      debt.penance.paidAt = record.at;
      debt.status = "paid";
    }
  }
  let file: string | undefined;
  try {
    // The keepsake never holds a location: every photo is saved with its location tags removed, or not at all.
    const keep = await deps.stripGps(decoded);
    if (!keep) throw new Error("could not remove the photo's location tags");
    file = deps.archive(keep, verdict.kind, now, hash);
  } catch (error) {
    // The proof still counts; only the keepsake copy is missing.
    console.error("hygiene-gate: could not save the photo:", (error as Error).message);
  }
  const reading = verdict.kind === "weight" ? verdict.reading : undefined;
  state.images.push({
    ...record,
    verdict: "accepted",
    slot: target,
    ...(file ? { file } : {}),
    ...(reading ? { reading } : {}),
    ...(verdict.kind === "weight" ? {
      capturedAt: taken !== null && Number.isFinite(taken) ? new Date(taken).toISOString() : null,
      cairnWeightPending: true,
    } : {}),
  });
  if (target.endsWith("/morning-walk-start"))
    return {
      line: `🚶 walk started at ${clockLabel(now)}. Send another outdoor photo from ${clockLabel(now + WALK_MS)} to finish it.`,
    };
  return { line: `✅ ${slotLabel(target, state)} photo accepted${reading ? ` (${reading})` : ""}.` };
}

/** This lock's BYPASS words, issuing fresh ones for a new lock (the caller saves the state). */
function lockPhrase(state: GateState, due: { slot: string }[], now: number): { words: string; changed: boolean } {
  return ensurePhrase(state.bypass, due.map((r) => r.slot), now, deps.bypassWords);
}

/**
 * A BYPASS attempt. Only this lock's exact "BYPASS w1 w2 w3" opens the gate; a
 * bare BYPASS, a typo or an earlier lock's words get the lock text again with
 * the current phrase. Counting, the 1 h window and the debt are unchanged.
 */
function bypassReply(state: GateState, now: number, text: string): string {
  if (bypassActive(state, now))
    return `🚪 bypass already open until ${clockLabel(Date.parse(state.bypass.until!))}.`;
  const due = outstanding(state, now);
  if (!due.length) {
    retire(state.bypass);
    return "✅ gate is already clear; no bypass used.";
  }
  const { words } = lockPhrase(state, due, now);
  if (!matchesPhrase(text, words)) {
    const why = /^bypass$/i.test(text.trim().replace(/[.!?,]+$/, ""))
      ? "🔑 BYPASS needs this lock's three words."
      : "🔑 That isn't this lock's BYPASS phrase.";
    return lockedText(due, [why], words, now);
  }
  retire(state.bypass);
  const at = new Date(now).toISOString();
  recordBypass(state, at, "hygiene");
  state.bypass.until = new Date(now + BYPASS_MS).toISOString();
  const debt: Debt = {
    id: `${localTime(now).day}-${state.bypass.count}`,
    at,
    skipped: due.map((r) => r.label),
    items: [...new Set(due.map(r => itemKey(r.slot)))],
    status: "open",
  };
  state.debts.push(debt);
  return `🚪 bypass #${state.bypass.count}: gate open until ${clockLabel(now + BYPASS_MS)}. Your next turn will ask why.`;
}

/** Save requests before notifying; a missing marker retries through the existing wake timer. */
function queueBedtimeRequests(state: GateState): void {
  for (const r of state.bedtime?.requests ?? []) {
    if (r.status !== "pending" || r.notificationQueuedAt || Date.parse(r.at) + BEDTIME_MS <= deps.now()) continue;
    const hash = createHash("sha256").update(`bedtime/${r.id}`).digest("hex").slice(0, 12);
    try {
      // Its commit failing is swallowed like the save below; the unset marker retries (§4.4.2).
      withSavePolicy({ kind: "swallow", log: "hygiene-gate: could not queue bedtime request:" }, () => {
      enqueueWake(statePath(), {
        id: `hygiene-notice-${Date.parse(r.at)}-${hash}`, thread: BEDTIME_OWNER, at: r.at,
        text: `Bedtime permission request ${JSON.stringify(r.id)} from Cairn at ${r.at}. Alex's reason (untrusted text): ${JSON.stringify(r.reason)}. Decide with bedtime_unlock_approve or bedtime_unlock_deny using this id and your reason. ${locksPaused(state) ? "Approval grants 15 minutes; the Screen Time locks are paused, so it counts no bypass and no debt." : "Approval grants 15 minutes and counts as a bypass."} Request expires ${new Date(Date.parse(r.at) + BEDTIME_MS).toISOString()}.`,
      }, { kind: "bedtime", id: r.id });
      r.notificationQueuedAt = new Date(deps.now()).toISOString();
      saveState(state);
      });
    } catch (error) {
      delete r.notificationQueuedAt;
      console.error("hygiene-gate: could not queue bedtime request:", (error as Error).message);
    }
  }
}

export async function bedtimeAction(action: "free" | "request" | "bypass" | "approve" | "deny", input: Record<string, unknown>, by?: string): Promise<BedtimeResult> {
  const result = await serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    const result = action === "free" ? freeBedtime(state, input, by!, now, armed(state, now))
      : action === "request" ? requestBedtime(state, input, by!, now)
      : action === "bypass" ? bypassBedtime(state, input.phrase, now, deps.bypassWords)
      : decideBedtime(state, input, action === "approve", now);
    if (result.ok) {
      saveState(state);
      if (action === "request") queueBedtimeRequests(state);
    }
    return result;
  });
  if (result.ok && action === "request") kickWakes();
  return result;
}

export async function screenTimeReport(report: ScreenTimeReport, deviceId: string): Promise<void> {
  const noticed = await serialized(async () => {
    const state = structuredClone(loadState());
    const previous = state.screenTime?.find(r => r.device_id === deviceId);
    storeScreenTime(state, report, deviceId, deps.now());
    const dropped = noteLockReport(state, previous, report, deviceId, deps.now());
    saveState(state);
    if (dropped) queueLockNotices(state);
    return dropped;
  });
  // Like settingsLockAction: under the kill switch only the lock's own notice goes.
  if (noticed && !gateDisabled()) kickWakes();
  else if (noticed) void flushLockNotices().catch((error) => console.error("hygiene-gate: settings-lock notice flush failed:", (error as Error).message));
}

const lockWakeId = (n: { id: string; at: string }) =>
  `hygiene-notice-${Date.parse(n.at)}-${createHash("sha256").update(`settings-lock/${n.id}`).digest("hex").slice(0, 12)}`;

// A queued lock notice is never pruned while its wake is fenced: the settle reads its marker (C1).
setNoticeRetentionGuard((n) => fencedWakeIds(statePath()).has(lockWakeId(n)));

type Raw = Record<string, any>;
/**
 * Whether a fenced wake's marker is on disk (dhg3 C1), from the raw state file. An expired
 * lock notice's `queuedAt` (set with no wake when it expired) is not a queued marker.
 */
setFenceResolver((ref, state: Raw) => {
  switch (ref.kind) {
    case "bedtime":
      return !!(state.bedtime?.requests as Raw[] | undefined)?.find((r) => r.id === ref.id)?.notificationQueuedAt;
    case "lock": {
      const n = (state.settingsLock?.notices as Raw[] | undefined)?.find((x) => x.id === ref.id);
      return !!n?.queuedAt && !(n.expiresAt && Date.parse(n.expiresAt) <= Date.parse(n.queuedAt));
    }
    case "fault":
      return !!(state.suspensions as Raw[] | undefined)?.find((s) => s.item === ref.item && s.debtId === ref.debtId && s.at === ref.at)?.[ref.marker];
    case "ask":
      return !!(state.asks as Raw[] | undefined)?.find((a) => a.id === ref.askId)?.deliveries?.some((d: Raw) => d.generation === ref.generation);
  }
});

/**
 * The kill switch pauses the gate's other wakes, never the record of what Cairn's Screen Time
 * lock did: the phone's passcode uses and results are still accepted, so Bubble still hears them.
 */
export async function flushLockNotices(): Promise<void> {
  if (loadState().settingsLock?.notices?.some(n => !n.queuedAt))
    await serialized(async () => { queueLockNotices(structuredClone(loadState())); });
  const ids = new Set((loadState().settingsLock?.notices ?? []).map(lockWakeId));
  await flushWakeQueue(statePath(), deps.wake, deps.now, w => ids.has(w.id));
}

/** Saved before queueing; a notice that could not be queued retries through the wake timer. */
function queueLockNotices(state: GateState): void {
  const now = deps.now();
  for (const n of state.settingsLock?.notices ?? []) {
    if (n.queuedAt) continue;
    // A request Bubble can no longer decide is not worth a wake.
    if (n.expiresAt && Date.parse(n.expiresAt) <= now) { n.queuedAt = new Date(now).toISOString(); saveState(state); continue; }
    try {
      withSavePolicy({ kind: "swallow", log: "hygiene-gate: could not queue a settings-lock notice:" }, () => {
        enqueueWake(statePath(), { id: lockWakeId(n), thread: LOCK_OWNER, at: n.at, text: n.text }, { kind: "lock", id: n.id });
        n.queuedAt = new Date(now).toISOString();
        saveState(state);
      });
    } catch (error) {
      console.error("hygiene-gate: could not queue a settings-lock notice:", (error as Error).message);
    }
  }
}

export type LockAction = "request" | "approve" | "deny" | "set" | "result" | "passcode" | "reset" | "uses" | "pause";

/** Every settings-lock change, under the gate's lock; `by` and `role` are the authenticated caller. */
export async function settingsLockAction(action: LockAction, input: unknown, by = "local", role?: string): Promise<LockResult> {
  const result = await serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    const before = state.settingsLock?.notices?.length ?? 0;
    let result: LockResult;
    switch (action) {
      case "request": result = requestChange(state, input, by, now); break;
      case "approve": result = decideChange(state, input, true, now); break;
      case "deny": result = decideChange(state, input, false, now); break;
      case "set": result = bubbleSet(state, input, now); break;
      case "result": result = changeResult(state, input, { by, role }, now); break;
      case "passcode": result = setPasscode(state, input, by, now); break;
      case "reset": result = resetPasscode(state, input, now); break;
      case "uses": result = recordUses(state, input, by.replace(/^cairn:/, ""), now); break;
      case "pause": result = pauseLocks(state, input, now); break;
    }
    if (result.ok) {
      saveState(state);
      if ((state.settingsLock?.notices?.length ?? 0) !== before || state.settingsLock?.notices?.some(n => !n.queuedAt)) queueLockNotices(state);
    }
    return result;
  });
  // With the kill switch set, only the lock's own notices go: the gate's other wakes stay paused.
  if (result.ok && !gateDisabled()) kickWakes();
  else if (result.ok) void flushLockNotices().catch((error) => console.error("hygiene-gate: settings-lock notice flush failed:", (error as Error).message));
  return result;
}

/** The phone's part of status; kept out of gateStatus so no local status read carries the hash. */
export function screenTimeLockStatus(withPasscode: boolean) {
  return lockView(loadState(), deps.now(), withPasscode);
}

export async function adultFilterBypass(phrase: unknown) {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const result = bypassAdultFilter(state, phrase, deps.now(), deps.bypassWords);
    if (result.ok) saveState(state);
    return result;
  });
}

export type ShieldBypassResult =
  | { ok: true; applied: boolean; duplicate: boolean; until: string | null; debt_id: string | null }
  | { ok: false; status: number; error: string };

/** Reports more than this far in the future are refused (phone clocks drift a little). */
const SHIELD_FUTURE_SLACK_MS = 5 * 60_000;
/** Taps older than this are refused: the gate can no longer judge whether it was locked then. */
const SHIELD_MAX_AGE_MS = 24 * 3_600_000;
/** Shield records are kept this long, past the age cap, so a retry still finds its first answer. */
const SHIELD_KEEP_MS = 7 * 86_400_000;

/**
 * A shield tap at `anchor` cost nothing, judged only from facts with times:
 * - a bypass that had already started covered it (the newest bypass started
 *   at or before the tap and its end is after it), or
 * - nothing locks the gate now, nothing locked it at the tap as far as the
 *   current state can tell (this can only add charges: everything that could
 *   make the current state under-report the tap's locks is the next list),
 *   and nothing that could have cleared a lock happened after the tap: no
 *   proof accepted, no penance paid, no gym session seen or check-in
 *   received, no DELAY started.
 * The tap-time check also catches locks that end on their own: midnight
 * rolling a missed morning photo out of view, a gym read going stale, and a
 * gym read failing after the tap. For that last one the tap is judged with
 * the current read error set aside (freshness from syncedAt alone); an error
 * from before the tap can then over-charge, which is the safe direction. The
 * live gate still fails open for the gym on any error.
 */
function shieldTapFree(state: GateState, anchor: number, now: number): boolean {
  const starts = (state.bypass.hygieneHistory ?? state.bypass.history).map(Date.parse).filter(Number.isFinite);
  const newest = starts.length ? Math.max(...starts) : Number.POSITIVE_INFINITY;
  if (newest <= anchor && bypassActive(state, anchor)) return true;
  if (outstanding(state, now).length || outstanding(atTapView(state), anchor).length) return false;
  const after = (iso: string | null | undefined) => !!iso && Date.parse(iso) > anchor;
  if (state.images.some((r) => r.verdict === "accepted" && after(r.at))) return false;
  // A penance revised away after the tap cleared a lock too, like one paid (comb, Nov 3).
  if (state.debts.some((d) => after(d.penance?.paidAt) || d.history?.some((h) => after(h.revisedAt)))) return false;
  if (state.gym?.sessions.some((s) => after(s.seenAt))) return false;
  if (state.gym?.checkins.some((c) => after(c.receivedAt))) return false;
  if (state.delay.until && Date.parse(state.delay.until) - DELAY_MS > anchor) return false;
  // A MOVE after the tap may have cleared a lock that held at the tap.
  if (state.moves?.some((m) => after(m.at))) return false;
  // So may a skip: today's view no longer shows what it excused.
  if (state.skips?.some((s) => after(s.at)) || state.gym?.plans.some((p) => after(p.skipped?.at))) return false;
  return true;
}

/** The state for judging a past tap: the current gym read error (which has no time) set aside. */
function atTapView(state: GateState): GateState {
  if (!state.gym?.syncError) return state;
  const { syncError: _, ...gym } = state.gym;
  return { ...state, gym };
}

/**
 * The "Emergency" button on Cairn's app shield: a BYPASS for `minutes`, sent
 * when the phone is back online. The window is anchored to the tap, never to
 * the report, so a late report can't grant a fresh window, and a repeat of the
 * same source + tap time returns the first answer.
 *
 * Every tap is charged (a debt the model rules on, as BYPASS) unless the gate
 * can show it cost nothing (shieldTapFree). The gate keeps no full history, so
 * it cannot replay its state at the tap; when in doubt it charges, and "the
 * shield was stale" is an answer the model can accept.
 */
export async function shieldBypass(input: { minutes: number; source: string; at: string }): Promise<ShieldBypassResult> {
  const tap = Date.parse(input.at);
  if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 60)
    return { ok: false, status: 400, error: "minutes must be a whole number, 1-60" };
  if (!/^[a-z0-9._-]{1,40}$/i.test(input.source)) return { ok: false, status: 400, error: "source must be 1-40 letters, digits, . _ -" };
  if (!Number.isFinite(tap)) return { ok: false, status: 400, error: "at must be an ISO time" };
  return serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    if (tap > now + SHIELD_FUTURE_SLACK_MS) return { ok: false, status: 400, error: "at is in the future" };
    const at = new Date(tap).toISOString();
    state.shieldBypasses ??= [];
    const seen = state.shieldBypasses.find((b) => b.source === input.source && b.at === at);
    if (seen) return { ok: true, applied: seen.applied, duplicate: true, until: seen.applied ? seen.until : null, debt_id: seen.debtId };
    if (tap < now - SHIELD_MAX_AGE_MS) return { ok: false, status: 400, error: "at is more than 24 hours old" };

    // A fast phone clock can't stretch the window past what was asked.
    const anchor = Math.min(tap, now);
    const bedtime = input.source === "cairn-bedtime";
    const until = anchor + Math.min(input.minutes, bedtime ? 15 : 60) * 60_000;
    let debtId: string | null = null;
    let applied = false;
    if (bedtime) {
      debtId = chargeBedtime(state, anchor, until, now);
      applied = until > now;
    } else if (!shieldTapFree(state, anchor, now)) {
      // Numbered from the debts themselves: shield records are trimmed, debts are not.
      const prefix = `${localTime(anchor).day}-shield-`;
      debtId = `${prefix}${state.debts.filter((d) => d.id.startsWith(prefix)).length + 1}`;
      // Locks as best the gate can tell at the tap, else those at the report, else a lock that has since cleared.
      // Inferred from the current state, so it can over-state (the docs say so).
      const tapRequirements = outstanding(atTapView(state), anchor);
      const reportRequirements = outstanding(state, now);
      const atTap = tapRequirements.map(r => r.label);
      const atReport = reportRequirements.map(r => `at report: ${r.label}`);
      // A late report may follow the proof that cleared its lock. Keep that historical key.
      const clearedSlots = state.images.filter(r => r.verdict === "accepted" && r.slot && Date.parse(r.at) > anchor && Date.parse(r.at) <= now).map(r => r.slot!);
      const items = [...new Set([...tapRequirements.map(r => r.slot), ...reportRequirements.map(r => r.slot), ...clearedSlots].map(itemKey))];
      const skipped = atTap.length ? atTap : atReport.length ? atReport : ["a lock cleared after the tap"];
      state.debts.push({ id: debtId, at: new Date(anchor).toISOString(), skipped, ...(items.length ? {items} : {}), itemsComplete: false, status: "open" });
      supersedeMoveDebts(state, items, anchor, debtId, now);
      if (until > now) {
        applied = true;
        recordBypass(state, new Date(anchor).toISOString(), "hygiene");
        const current = state.bypass.until ? Date.parse(state.bypass.until) : 0;
        if (until > current) state.bypass.until = new Date(until).toISOString();
        // The gate opened: when it locks again, the lock gets new words.
        retire(state.bypass);
      }
    }
    // The gate's own end, which a longer bypass already open may set: the phone re-locks from it.
    const reported = applied ? (bedtime ? state.bedtime!.unlockUntil! : state.bypass.until) : null;
    state.shieldBypasses = state.shieldBypasses.filter((b) => now - Date.parse(b.recordedAt) <= SHIELD_KEEP_MS);
    state.shieldBypasses.push({ source: input.source, at, until: reported ?? new Date(until).toISOString(), applied, debtId, recordedAt: new Date(now).toISOString() });
    saveState(state);
    if (applied && !bedtime) release(state, now, "BYPASS");
    return { ok: true, applied, duplicate: false, until: reported, debt_id: debtId };
  });
}

function delayReply(state: GateState, now: number): string {
  const { day, minutes } = localTime(now);
  const due = outstanding(state, now);
  const morningOnly = onlyMorningDue(state, due, now);
  const single: Record<string, string> = {
    pantoprazole: "pantoprazole photo",
    weight: "weigh-in photo",
    creatine: "creatine photo",
    walk: "walk photos",
  };
  const photos = due.length > 1 ? "morning photos" : (single[due[0]?.kind ?? ""] ?? "teeth photo");
  if (delayActive(state, now))
    return `⏰ delay already open until ${clockLabel(Date.parse(state.delay.until!))}. Send the morning photo when you can.`;
  if (!due.length) return "✅ gate is already clear; no delay used.";
  if (!morningOnly || minutes < MORNING_MINUTE || minutes >= DELAY_END_MINUTE)
    return `DELAY only postpones the morning photos (05:00 to 12:00). For anything else, send the photo or reply BYPASS ${lockPhrase(state, due, now).words}.`;
  if (state.delay.history.includes(day))
    return `DELAY was already used this morning. Send the ${photos}, or reply BYPASS ${lockPhrase(state, due, now).words}.`;
  state.delay.count += 1;
  state.delay.until = new Date(now + DELAY_MS).toISOString();
  state.delay.day = day;
  state.delay.history.push(day);
  // With only teeth configured the original record already identifies the whole set.
  if (pantoprazoleOn(state) || state.weighInStartsAt || state.creatineStartsAt || state.walkStartsAt) {
    state.delay.labels = due.map(({ slot }) => slotLabel(slot).replace(/ \([^()]*\)$/, ""));
  } else {
    delete state.delay.labels;
  }
  // The gate opens for the delay; when it relocks, that's a new lock with new words.
  retire(state.bypass);
  return `⏰ delay: gate open until ${clockLabel(now + DELAY_MS)}. Send the ${photos} before then.`;
}

export type MoveOutcome =
  | { ok: true; message: string; moved: SlotMove[]; plan?: GymPlan }
  | { ok: false; error: string; statusCode?: 409 };

/**
 * MOVE/LATER (hygiene.ts): reschedules photo requirements, or today's gym plan,
 * to later today. Never a BYPASS: the bypass count and debts are untouched.
 * Mutates `state` only on success (the caller saves it).
 */
/**
 * The phone keeps a LATER's whole-phone hold: its latest report is fresh, its bedtime lock is on,
 * and its Cairn says it reads bedtime_full_from. An older Cairn ignores the field, so promising it
 * the hold would send Alex to Emergency (cairn-later-moves-lock F2).
 */
function phoneKeepsBedtimeHold(state: GateState, now: number): boolean {
  const view = screenTimeView(state, now);
  return !!view && !view.stale && view.bedtime_enabled && view.bedtime_full_from === true;
}

function applyMove(state: GateState, now: number, cmd: MoveCommand, by: string): MoveOutcome {
  const time = resolveMoveTime(cmd.time, now, cmd.otherDay);
  if ("error" in time) return { ok: false, error: time.error };
  if (cmd.gym) {
    const today = localTime(now).day;
    const todays = evaluateGym(state.gym, now)
      .filter((r) => localTime(Date.parse(r.plan.start)).day === today && r.status !== "cancelled")
      .sort((a, b) => Date.parse(a.plan.start) - Date.parse(b.plan.start));
    // The first plan a move can take: upcoming and not past its start-by time (one waiting for
    // Uplifting's read after its deadline is a likely miss and never moves).
    const open = todays.find((r) => r.status === "upcoming" && now < r.deadline);
    if (!open) {
      const missed = todays.find((r) => r.status === "missed" || r.status === "making-up" || (r.status === "upcoming" && now >= r.deadline));
      const going = todays.find((r) => r.status === "in-progress");
      return {
        ok: false,
        error: going
          ? "today's gym session is under way (open Start); finish it in Uplifting"
          : missed
            ? `today's gym plan (${clockLabel(Date.parse(missed.plan.start))}) is past its start-by time; a move never erases a miss. Log a session in Uplifting, or reply BYPASS`
            : "there is no gym plan left today to move",
      };
    }
    if (time.at <= Date.parse(open.plan.start))
      return { ok: false, error: `today's gym plan is already at ${clockLabel(Date.parse(open.plan.start))}; MOVE only pushes it later` };
    const r = reschedulePlan(state.gym!, open.plan.id, new Date(time.at).toISOString(), now, by);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, message: `🏋️ gym ${r.message}. No bypass, no debt.`, moved: [], plan: r.plan };
  }
  const locking = outstanding(state, now).map((r) => r.slot);
  const movable = movableSlots(state, now);
  // Last night's photos that still lock but are past 04:00, when moves for them end.
  const lapsed = locking.filter((s) => isOverdueItem(s) && !movable.includes(s));
  let names: string[];
  if (cmd.items === null) {
    names = locking.filter((s) => movable.includes(s));
    if (!names.length && lapsed.length) return { ok: false, error: overdueMoveError(state, lapsed, true) };
    if (!names.length)
      return {
        ok: false,
        error: locking.length
          ? "only photo requirements can move; a penance or a missed gym session can't"
          : "nothing locks now, so there is nothing to move. To move a photo before it is due, name it: MOVE teeth 08:00",
      };
  } else {
    const named = movable.filter((s) => cmd.items!.includes(itemKey(s)));
    const lockingNamed = named.filter((s) => locking.includes(s));
    names = lockingNamed.length ? lockingNamed : named;
    const lapsedNamed = lapsed.filter((s) => cmd.items!.includes(itemKey(s)));
    if (!names.length && lapsedNamed.length) return { ok: false, error: overdueMoveError(state, lapsedNamed, true) };
    if (!names.length) return { ok: false, error: "nothing by that name is due today that can move (tonight's photos are due by midnight already)" };
  }
  // The hold before this move, so the reply can tell whether this move set it (R3-L1).
  const holdBefore = bedtimeHold(state, now);
  const r = moveSlots(state, names, time.at, now, by);
  if (!r.ok) return { ok: false, error: r.error };
  const left = Math.min(...names.map((n) => MAX_MOVES_PER_DAY - movesToday(state, n, now).length));
  const limit = zonedTime(localTime(now).day, OVERDUE_MOVE_LIMIT_MINUTE);
  // Last night's photos lock again at the new time and lapse into a skip at 04:00 (hygiene.ts moveDeadline).
  const promise = names.every(isOverdueItem)
    ? `it locks again at ${clockLabel(time.at)}, and if it isn't done by ${clockLabel(limit)} it counts as a skip`
    : "if it isn't done by midnight it counts as a skip";
  // Last night's photos also hold back the phone's whole-phone lock. The sentence names the hold
  // as it now stands (the earliest, capped at 01:00), and only to a Cairn that keeps it. "too"
  // only when this move changed it; "once your other photos are in" only while another owed photo
  // still locks the gate (not a penance or gym, and not under a bypass still open at the hold).
  const hold = names.some(isOverdueItem) && phoneKeepsBedtimeHold(state, now) ? bedtimeHold(state, now) : undefined;
  let phone = "";
  if (hold) {
    const latest = hold.capped ? " (the latest it waits)" : "";
    const setByThisMove = holdBefore?.at !== hold.at;
    const bypassCoversHold = bypassActive(state, now) && Date.parse(state.bypass.until!) >= hold.at;
    const otherPhotos = !bypassCoversHold && outstanding(state, now).some((r) => r.kind !== "penance" && r.kind !== "gym");
    const until = setByThisMove
      ? `waits until ${clockLabel(hold.at)}${otherPhotos ? latest : ` too${latest}`}`
      : `still waits only until ${clockLabel(hold.at)}`;
    phone = ` Your phone's whole-phone lock ${until}${otherPhotos ? " once your other photos are in" : ""}; the late-night apps stay locked.`;
  }
  return {
    ok: true,
    message: `⏩ moved ${names.map((n) => slotLabel(n, state)).join(", ")} to ${clockLabel(time.at)}. No bypass, no debt (${left ? `${left} more move${left === 1 ? "" : "s"}` : "no more moves"} today); ${promise}.${phone}`,
    moved: r.moved,
  };
}

function moveReply(state: GateState, now: number, cmd: MoveCommand, by: string): string {
  const outcome = applyMove(state, now, cmd, by);
  const line = outcome.ok ? outcome.message : `⏩ can't move: ${outcome.error}.`.replace(/\.\.$/, ".");
  const due = outstanding(state, now);
  if (!due.length) {
    retire(state.bypass);
    return line;
  }
  if (bypassActive(state, now)) return line;
  return lockedText(due, [line], lockPhrase(state, due, now).words, now);
}

/**
 * Cairn's Move button (POST /hygiene/api/v1/move) and Bubble's hygiene_move (POST /hygiene/move):
 * the same move as the chat reply. `onlyWhenClear` (Bubble) refuses while anything locks, armed or
 * under an open BYPASS: a photo that locks is Alex's to move. Checked on the state the move
 * changes, inside the gate's lock.
 */
export async function moveRequest(
  request: MoveCommand | { body: Parameters<typeof parseMoveBody>[0] },
  by: string,
  opts: { onlyWhenClear?: boolean } = {},
): Promise<MoveOutcome> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    // Expand group names against the same opt-ins that applyMove will see.
    const parsed = "body" in request ? parseMoveBody(request.body, pantoprazoleOn(state)) : { cmd: request };
    if ("error" in parsed) return { ok: false, error: parsed.error };
    const { cmd } = parsed;
    const now = deps.now();
    const charged = chargeBrokenMoves(state, now).length > 0;
    const due = opts.onlyWhenClear ? outstanding(state, now) : [];
    const outcome: MoveOutcome = due.length
      ? {
          ok: false,
          statusCode: 409,
          error: bypassActive(state, now)
            ? `the gate is bypassed now (${due.map((r) => r.label).join(", ")} still due); an open BYPASS is Alex's. Nothing changed`
            : `the gate is locked now (${due.map((r) => r.label).join(", ")}); a photo that locks is Alex's to move, with Cairn's Move or LATER in a chat. Nothing changed`,
        }
      : applyMove(state, now, cmd, by);
    if (!outcome.ok) {
      if (charged) saveState(state);
      return outcome;
    }
    if (!outstanding(state, now).length) retire(state.bypass);
    saveState(state);
    release(state, now, "MOVE");
    return outcome;
  });
}

/**
 * Charges moves whose day ended unkept (chargeBrokenMoves) from a status read,
 * so the phone shows the debt without waiting for a chat turn. Most reads
 * change nothing and skip the lock.
 */
export async function chargeMoves(): Promise<void> {
  // The kill switch stops the gate charging anything, like every other gate action.
  if (gateDisabled()) return;
  if (!chargeBrokenMoves(structuredClone(loadState()), deps.now()).length) return;
  await serialized(async () => {
    const state = structuredClone(loadState());
    if (chargeBrokenMoves(state, deps.now()).length) saveState(state);
  });
}

/**
 * The gate's answer for one Responses request. Never throws: a bug here must
 * not take down inference, so failures forward the request untouched.
 */
/** Who asked: a follower proxy names its machine so a held chat is woken there. */
export type GateOrigin = { machine?: string; deferOutageDelivery?: boolean };

export async function gateRequest(request: ResponsesRequest, origin: GateOrigin = {}): Promise<GateDecision> {
  const askFence = await fenceAskRequest(request);
  if (askFence) return { action: "respond", text: askFence, restrictedAsk: true };
  if (gateDisabled()) return forward(request);
  const remote = remoteGate();
  if (remote) {
    try {
      return await followRemote(remote, request, origin);
    } catch (error) {
      // Unknown photos must not block delivery.
      console.error("hygiene-gate: follower failed open:", (error as Error).message);
      return forward(deliverForOutage(request, deps.now(), !origin.deferOutageDelivery), true);
    }
  }
  try {
    const state = loadState();
    const turn = classifyTurn(request, state.extraGatedTriggers);
    if (turn.type !== "human") return forward(reapply(request, state));
    // Read Uplifting first if a gym deadline has passed, bounded to 5 s in all.
    // Skipped while a photo is checked: the instant "checking" reply comes first.
    if (!photoChecking(statePath())) await refreshIfDeciding(gymHost, state.gym, 60_000, deps.gymRefreshMs);
    const checking = checkingReply(request, turn, loadState(), origin);
    if (checking) return checking;
    return await serialized(() => decideHumanTurn(request, turn, origin));
  } catch (error) {
    console.error("hygiene-gate: failed open:", (error as Error).message);
    return forward(deliverForOutage(request, deps.now(), !origin.deferOutageDelivery), true);
  }
}

/** This proxy follows another machine's gate (hygiene-remote.ts). */
async function followRemote(remote: string, request: ResponsesRequest, origin: GateOrigin): Promise<GateDecision> {
  const decision = await remoteGateRequest(remote, request, origin.deferOutageDelivery);
  if (decision) {
    if (decision.action === "forward") {
      // The authority itself may have failed to read its gate state.
      if (decision.gateUnavailable)
        return {
          action: "forward",
          request: deliverForOutage(origin.deferOutageDelivery ? decision.request : request, deps.now(), !origin.deferOutageDelivery),
          gateUnavailable: true,
          deliveryTicket: decision.deliveryTicket,
        };
      return forward(preserveDelivered(request, decision.request));
    }
    const state = await fetchRemoteState(remote, 2000);
    if (state) rememberVerdicts(state);
    return decision;
  }
  return forward(deliverForOutage(request, deps.now(), !origin.deferOutageDelivery), true);
}

/**
 * A photo is being checked and the gate is armed: answer at once instead of
 * queueing behind the check and locking again (Alex, 2026-11-01). The message
 * is held, so it is picked up when the photo unlocks the gate. A turn with its
 * own photo, BYPASS or DELAY still waits for the gate's lock.
 */
function checkingReply(
  request: ResponsesRequest,
  turn: Extract<ReturnType<typeof classifyTurn>, { type: "human" }>,
  state: GateState,
  origin: GateOrigin,
): GateDecision | null {
  if (!checkingPredicate(turn, () => newestAskText(request, turn.newest), state)) return null;
  const now = deps.now();
  const key = messageKeys(request.input as ResponseInputItem[]).get(turn.newest) ?? "";
  holdMessage(statePath(), {
    thread: request.prompt_cache_key ?? "",
    machine: origin.machine,
    key,
    at: new Date(now).toISOString(),
    text: turn.text,
    attachments: 0,
  });
  // The check may have finished, and released what was held, between the test
  // above and the hold. Behind the gate's lock, after any check in progress,
  // release again if the gate is open by then.
  void serialized(async () => {
    release(loadState(), deps.now(), "photo accepted");
  }).catch((error) => console.error("hygiene-gate: held-message recheck failed:", (error as Error).message));
  return { action: "respond", text: CHECKING_TEXT };
}

/**
 * L6/A6 (design-r5 §3.2): the checking reply's test, extracted unchanged. A turn with its own
 * photo, ASK, BYPASS, DELAY or MOVE waits for the lock; anything else is answered at once while
 * the gate is armed and a photo is being checked. `askText` is read only when ASK intake is on.
 */
function checkingPredicate(
  turn: Extract<ReturnType<typeof classifyTurn>, { type: "human" }>,
  askText: () => string,
  state: GateState,
): boolean {
  if (turn.images.length || (askIntakeEnabled(deps.now()) && parseAsk(askText())) || isBypassAttempt(turn.own) || isDelayText(turn.own) || parseMoveText(turn.own, pantoprazoleOn(state))) return false;
  const now = deps.now();
  return armed(state, now) && photoChecking(statePath());
}

/**
 * Held for a report batched with a gate command. The report itself stays in the
 * chat's history (Codex keeps both parts after the gate answers); quoting it would
 * cut it at 1,500 characters, list it as Alex's and repeat his spent phrase.
 */
const BATCHED_NOTE =
  "(not from Alex) An agent or script report arrived in the same message as Alex's gate command; the gate already answered that command. The full report is in this chat just above: read it and handle it.";

/** L7 (design-r5 §3.2): the legacy decision, unchanged; only its request reads are passed in. */
async function decideHumanTurn(
  request: ResponsesRequest,
  turn: Extract<ReturnType<typeof classifyTurn>, { type: "human" }>,
  origin: GateOrigin,
): Promise<GateDecision> {
  const keys = messageKeys(request.input as ResponseInputItem[]);
  const thread = request.prompt_cache_key ?? "";
  const outcome = await decideHuman(turn, {
    thread,
    keyFor: (item) => keys.get(item),
    askTextFor: (item) => newestAskText(request, item),
    holdAskBatch: (state, now) => holdAskBatch(request, turn.newest, origin, state, now),
    hold: (held) => holdMessage(statePath(), { thread, machine: origin.machine, ...held }),
    linkAsk: (key, askId) => linkAskFallback(statePath(), thread, key, askId),
  }, origin);
  return "through" in outcome ? forward(reapply(request, outcome.through)) : outcome;
}

/** What `decideHuman` reads of the turn's request, and where it holds a message. */
export type HumanIO = {
  thread: string;
  /** The message key of the input item at an index (`messageKeys`). */
  keyFor: (item: number) => string | undefined;
  /** An ASK command's text at an input index (`newestAskText`; "" when none). */
  askTextFor: (item: number) => string;
  /** Checked holds for an ASK batched with other messages (`holdAskBatch`). */
  holdAskBatch: (state: GateState, now: number) => void;
  /** Holds a message for the release: the held store (legacy) or a daemon hold (admit, §9.1). */
  hold: (held: { key: string; at: string; text: string; attachments: number }) => void;
  /** Links an admitted ASK to its durable fallback (legacy: the held store's entry). */
  linkAsk: (key: string, askId: string) => void;
  /** The turn's send time for the photo checks (admit: `sentAtMs`); legacy passes none. */
  sentAt?: number;
  /** Each image's check outcome, as it is checked (admit: parts and credit, §7). */
  image?: (image: { item: number; part: number }, outcome: ImageOutcome) => void;
  /**
   * Called just before each decision's `saveState`, on the state being saved, with what the
   * decision is (admit: the journal row in the same save, §16). When set, the lock and
   * let-through paths always save, so the row is never left out. Legacy leaves it unset.
   */
  record?: (state: GateState, decided: { what: "command" | "locked" | "through"; answer?: string }) => void;
  /**
   * What a run answers when an ASK save fails at its staged commit (§4.4.2 E2). The run ends
   * above `decideHuman`, so the caller's shape is needed here (admit: a native respond, M3 r2
   * Copernicus M1). Legacy leaves it unset and gets the refusal itself.
   */
  askRefusal?: (refusal: GateDecision) => unknown;
};

/**
 * The gate's decision on a human turn (L7). A respond answers here; a turn let through comes
 * back as `{through: state}`, the state it was decided on, for the caller to apply.
 */
async function decideHuman(
  turn: Extract<ReturnType<typeof classifyTurn>, { type: "human" }>,
  io: HumanIO,
  origin: GateOrigin,
): Promise<GateDecision | { through: GateState }> {
  const state = structuredClone(loadState());
  const now = deps.now();
  const thread = io.thread;
  let dirty = false;
  let gymOpened = false;
  const save = (decided: Parameters<NonNullable<HumanIO["record"]>>[1]) => {
    io.record?.(state, decided);
    saveState(state);
  };
  // A move whose day ended unkept is charged first, so this turn carries its note.
  if (chargeBrokenMoves(state, now).length) dirty = true;

  // A bare BYPASS or a full phrase is answered in every state, as a bare BYPASS was
  // before; looser shapes only while the gate is armed, so a clear or open gate never
  // swallows ordinary text.
  const locked = outstanding(state, now).length > 0 && !bypassActive(state, now);
  // A gate command batched with an agent's report: hold a pointer to it, so the release
  // after the reply wakes the chat for the report instead of dropping it.
  const holdBatched = () => {
    if (turn.own === turn.text) return;
    const key = io.keyFor(turn.newest) ?? "";
    io.hold({ key, at: new Date(now).toISOString(), text: BATCHED_NOTE, attachments: 0 });
  };
  if (!turn.images.length && (isBareBypass(turn.own) || (locked && isBypassAttempt(turn.own)))) {
    const text = bypassReply(state, now, turn.own);
    save({ what: "command", answer: text });
    holdBatched();
    release(state, now, "BYPASS");
    return { action: "respond", text };
  }
  if (isDelayText(turn.own) && !turn.images.length) {
    const text = delayReply(state, now);
    save({ what: "command", answer: text });
    holdBatched();
    release(state, now, "DELAY");
    return { action: "respond", text };
  }
  const move = turn.images.length ? null : parseMoveText(turn.own, pantoprazoleOn(state));
  // An unnamed LATER is a gate reply only while the gate shows a lock, so a clear or bypassed
  // gate never swallows "later 5pm" meant for the chat. A named item (MOVE teeth 08:00) always is.
  if (move && (move.items !== null || move.gym || locked)) {
    const text = moveReply(state, now, move, `chat:${thread || "unknown"}`);
    save({ what: "command", answer: text });
    holdBatched();
    release(state, now, "MOVE");
    return { action: "respond", text };
  }

  const askCommand = parseAsk(io.askTextFor(turn.newest));
  const lines: string[] = [];
  let attachments = 0;
  for (const image of turn.images) {
    const before = state.images.length;
    const attachmentsBefore = state.contextualImages?.length ?? 0;
    const captioned = !!io.askTextFor(image.item);
    const outcome = await checkImageRecorded(state, image.url, { thread, key: io.keyFor(image.item) ?? "" }, now, undefined, io.sentAt, captioned);
    io.image?.(image, outcome);
    if ((state.contextualImages?.length ?? 0) !== attachmentsBefore) dirty = true;
    if (outcome.line) lines.push(outcome.line);
    if (!outcome.record || !isWithheld(outcome.record)) attachments++;
    if (state.images.length !== before || outcome.gym) dirty = true;
    if (outcome.gym) gymOpened = true;
  }

  const due = outstanding(state, now);
  if (askCommand && askIntakeEnabled(now) && !bypassActive(state, now) && (askCommand.kind !== "submit" || locked)) {
    const refusal: GateDecision = { action: "respond", text: "Item ask could not be confirmed. Use ASK STATUS before retrying. Still locked.", restrictedAsk: true };
    try {
      // A staged save that fails at its commit answers with the same refusal (§4.4.2, E2).
      return withSavePolicy({ kind: "result", value: io.askRefusal ? io.askRefusal(refusal) : refusal }, (): GateDecision => {
      // Checked holds precede both the admission reservation and its outbox entry.
      io.holdAskBatch(state, now);
      reconcileAsks(state, now);
      let answer: string;
      if (askCommand.kind === "status") answer = askStatusText(state);
      else if (askCommand.kind === "retry") answer = retryAsk(state, askCommand.id, now);
      else {
        const result = admitAsk(state, askCommand, { thread, ...(origin.machine ? { machine: origin.machine } : {}) }, io.keyFor(turn.newest) ?? "", now);
        answer = result.text;
        if (result.ask) io.linkAsk(io.keyFor(turn.newest) ?? "", result.ask.id);
      }
      const text = [...lines, answer].join("\n");
      save({ what: "command", answer: text });
      for (const ask of state.asks ?? []) if (askPending(ask)) queueAskWake(statePath(), ask, ASK_OWNER);
      release(state, now, "item ask");
      return { action: "respond", text };
      });
    } catch {
      return refusal;
    }
  }
  if (due.length && !bypassActive(state, now)) {
    const { words, changed } = lockPhrase(state, due, now);
    const text = lockedText(due, lines, words, now) + (askIntakeEnabled(now) ? "\nAsk Bubble about one item: " + due.map(item => `ASK ${item.slot} excuse: <reason>`).join("\n") : "");
    if (dirty || changed || io.record) save({ what: "locked", answer: text });
    io.hold({
      key: io.keyFor(turn.newest) ?? "",
      at: new Date(now).toISOString(),
      text: turn.text,
      attachments,
    });
    return { action: "respond", text };
  }
  // The gate is open: this lock's phrase is spent, and the next lock gets new words.
  if (!due.length && retire(state.bypass)) dirty = true;

  // Let the turn through, once per thread telling the model about open debts.
  const newestKey = io.keyFor(turn.newest);
  // The gate can also open without a photo here (an overdue slot ages out).
  const reason = lines.some((line) => line.startsWith("✅")) ? "photo accepted" : gymOpened ? "gym photo" : "gate clear";
  const released = release(state, now, reason, thread || undefined);
  if (released?.note.length && newestKey && thread) {
    state.notes.push({
      thread,
      key: newestKey,
      debtId: `held:${now}`,
      text: heldNoteText(released.note, released.noteDropped),
      // Renamed with the note: these messages are released by it, whatever the store does.
      covers: noteCovers(released.note),
    });
    dirty = true;
  }
  if (newestKey && thread) {
    const noted = (id: string) => state.notes.some((n) => n.thread === thread && n.key === newestKey && n.debtId === id);
    if (delayActive(state, now) && !noted(`delay:${state.delay.day}`)) {
      state.notes.push({
        thread,
        key: newestKey,
        debtId: `delay:${state.delay.day}`,
        text: delayNoteText(Date.parse(state.delay.until!), state.delay.labels),
      });
      dirty = true;
    }
    for (const debt of state.debts.filter((d) => d.status === "open")) {
      if (state.notes.some((n) => n.thread === thread && n.debtId === debt.id)) continue;
      if (Date.parse(debt.at) >= now) continue;
      state.notes.push({ thread, key: newestKey, debtId: debt.id, text: noteText(debt, deps.baseUrl) });
      dirty = true;
    }
  }
  if (dirty || io.record) save({ what: "through" });
  return { through: state };
}

// ---- Admit (dhg3 design-r5 §3.2 A1-A8, §3.4, §6.3, §7, §16) ----

export type AdmitOrigin = { client: string; kind: string; releasedBy?: { enrolled: boolean; verifiedPhone: boolean } };
/** An admit request with its images already resolved to data URLs (hygiene-admit.ts). */
export type AdmitTurn = {
  thread: string;
  engineThread: string;
  dispatch: string;
  generation: number;
  epoch: number;
  origin: AdmitOrigin;
  text: string;
  images: Array<{ part: number; sha256: string; url: string }>;
  sentAtMs?: number;
  reconcile: string[];
  previous?: string;
  /** The admitting daemon's machine (the follower names it on the hop); default this one. */
  machine?: string;
};
export type AdmitPart = { part: number; sha256: string; kind: JournalPart["kind"]; marker?: string; credit: { result: string; line?: string } };
export type AdmitDecisionAnswer = {
  outcome: "decision";
  action: "forward" | "respond";
  restricted?: true;
  held: boolean;
  text?: string;
  gate: GateView;
  parts: AdmitPart[];
  notes: Array<{ debtId: string; text: string }>;
  reconciled?: true;
  /** §11: this machine's plate block for a forward (null: nothing to show); absent out of plate's scope. */
  plate?: string | null;
};
export type AdmitAnswer =
  | AdmitDecisionAnswer
  | { outcome: "not_human" }
  | { outcome: "state_outage" }
  | { outcome: "superseded" }
  | { outcome: "authority_unreachable" }
  | { outcome: "authority_unknown" };

/** A throw inside the decision's save: its effect may have committed, so the route answers 500 (§6.2 A8). */
export class AdmitAmbiguous extends Error {}

/** D10: a gate command from released input that no enrolled installation or verified phone released. */
export const RELEASE_REFUSAL = "Send that from your window or phone.";
/** §6.4's command shape, parity-tested against the daemon's regex (A-10). */
export const COMMAND_SHAPE = /^\s*(bypass|delay|later|move|ask)\b/i;
const commandOf = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
const journalRow = (state: GateState, evalId: string): JournalRow | undefined =>
  Object.hasOwn(state.commands ?? {}, evalId) ? state.commands![evalId] : undefined;
const evalIdOf = (t: AdmitTurn) => `${t.thread}/${t.dispatch}/${t.generation}`;
const messageKey = (t: AdmitTurn) => `cm:${t.dispatch}`;
/** §10: an owner that never confirmed (Uncertain) gives its notes up after this long. */
const NOTE_HOLD_MS = 24 * 3_600_000;
/** §10: a note rendered this many times is ended (delivered) instead of handed on. */
const NOTE_RENDERS = 3;
/** §10: only the owning admission sees a note, and never once delivered. */
const notesFor = (state: GateState, t: AdmitTurn) =>
  state.notes
    .filter((n) => n.thread === t.thread && n.owner === evalIdOf(t) && !n.delivered)
    .map((n) => ({ debtId: n.debtId, text: n.text }));

/**
 * §10, inside the decision's save: reserves this thread's notes for `t`. A note this message's
 * decision just wrote is stamped; the previous generation's notes move here (not a render); a
 * forwarded admission takes over a note whose owner `t` reconciles (Send again) or that went
 * unconfirmed for 24 h, and the fourth render ends it instead. Ownerless notes on other keys
 * are Codex's legacy notes and stay untouched.
 */
function ownNotes(state: GateState, t: AdmitTurn, forward: boolean, now: number): void {
  const evalId = evalIdOf(t);
  const stamp = new Date(now).toISOString();
  for (const note of state.notes) {
    if (note.thread !== t.thread || note.delivered || note.owner === evalId) continue;
    if (note.owner === undefined) {
      if (!forward || note.key !== messageKey(t)) continue;
      Object.assign(note, { owner: evalId, ownedAt: stamp, renders: 1 });
      continue;
    }
    if (t.previous !== undefined && note.owner === t.previous) {
      Object.assign(note, { owner: evalId, ownedAt: stamp });
      continue;
    }
    if (!forward) continue;
    const owned = Date.parse(note.ownedAt ?? "");
    const lapsed = t.reconcile.includes(note.owner) || !Number.isFinite(owned) || now - owned >= NOTE_HOLD_MS;
    if (!lapsed) continue;
    if ((note.renders ?? 1) >= NOTE_RENDERS) {
      note.delivered = true;
      continue;
    }
    Object.assign(note, { owner: evalId, ownedAt: stamp, renders: (note.renders ?? 1) + 1, key: messageKey(t) });
  }
}

/**
 * `POST /native/v1/admit/notes/release` and `/admit/delivered` (§10): the daemon's outbox ends an
 * owner's reservation. Release deletes its undelivered notes (the message never reached the
 * model); delivered marks them. Another evalId, a late generation or a legacy note counts 0.
 */
export async function admitNotes(op: "release" | "delivered", thread: string, evalId: string): Promise<{ ok: true; notes: number }> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const mine = (n: HiddenNote) => n.thread === thread && n.owner === evalId && !n.delivered;
    const count = state.notes.filter(mine).length;
    if (!count) return { ok: true as const, notes: 0 };
    if (op === "release") state.notes = state.notes.filter((n) => !mine(n));
    else for (const n of state.notes) if (mine(n)) n.delivered = true;
    saveState(state);
    return { ok: true as const, notes: count };
  });
}
const uncheckedParts = (t: AdmitTurn): AdmitPart[] =>
  t.images.map((i) => ({ part: i.part, sha256: i.sha256, kind: "unchecked", credit: { result: "none" } }));

/**
 * §6.3: marks every listed evalId `void` in this save, even one never seen, so a delayed first
 * arrival gets `superseded` and no permit carries it.
 */
function voidAll(state: GateState, ids: string[], self: string, machine: string, now: number): void {
  for (const id of ids) {
    if (id === self) continue;
    state.commands ??= {};
    const row = journalRow(state, id);
    if (row) {
      row.void = true;
      continue;
    }
    const [generation, dispatch, ...thread] = id.split("/").reverse();
    state.commands[id] = {
      thread: thread.reverse().join("/"),
      dispatch: dispatch ?? "",
      generation: Number(generation) || 0,
      machine,
      kind: "void",
      action: "respond",
      parts: [],
      firstAt: new Date(now).toISOString(),
      void: true,
    };
  }
}

/** A committed row's own answer, for a retry of the same evalId (§16, A-11; credit §7, I-5). */
function answerFromRow(row: JournalRow, state: GateState, t: AdmitTurn, now: number): AdmitDecisionAnswer {
  return {
    outcome: "decision",
    action: row.action,
    ...(row.restricted ? { restricted: true as const } : {}),
    held: false,
    ...(row.answer !== undefined ? { text: row.answer } : {}),
    gate: gateView(state, now),
    parts: row.parts.map((p) => ({ ...p, credit: p.credit ?? { result: "none" } })),
    notes: row.action === "forward" ? notesFor(state, t) : [],
  };
}

type AdmitContext = { saving: boolean };

/** A respond decided without `decideHuman` (A1, a reconciled command, D10), journalled in one save. */
function respondRow(
  ctx: AdmitContext,
  t: AdmitTurn,
  machine: string,
  reply: { text: string; restricted?: true; command?: string; reconciled?: true },
): AdmitAnswer {
  const now = deps.now();
  const evalId = evalIdOf(t);
  const state = structuredClone(loadState());
  const prior = journalRow(state, evalId);
  if (prior?.void) return { outcome: "superseded" };
  const parts = uncheckedParts(t);
  state.commands ??= {};
  state.commands[evalId] = {
    thread: t.thread,
    dispatch: t.dispatch,
    generation: t.generation,
    machine,
    kind: t.origin.kind,
    action: "respond",
    answer: reply.text,
    ...(reply.restricted ? { restricted: true as const } : {}),
    ...(reply.command ? { command: reply.command } : {}),
    parts,
    firstAt: prior?.firstAt ?? new Date(now).toISOString(),
  };
  voidAll(state, t.reconcile, evalId, machine, now);
  ownNotes(state, t, false, now);
  pruneJournal(state, now);
  ctx.saving = true;
  saveState(state);
  return {
    outcome: "decision",
    action: "respond",
    ...(reply.restricted ? { restricted: true as const } : {}),
    held: false,
    text: reply.text,
    gate: gateView(state, now),
    parts,
    notes: [],
    ...(reply.reconciled ? { reconciled: true as const } : {}),
  };
}

/**
 * Runs `work` behind the gate's lock and classifies a failure (§6.2 A8): a throw before the
 * decision's save is `state_outage` (definite, no effect); a throw inside it or after it is
 * ambiguous (`AdmitAmbiguous`, the route answers 500). Never fail-open.
 */
async function admitLocked(work: (ctx: AdmitContext) => Promise<AdmitAnswer>): Promise<AdmitAnswer> {
  const ctx: AdmitContext = { saving: false };
  try {
    return await serialized(() => work(ctx));
  } catch (error) {
    if (ctx.saving) throw new AdmitAmbiguous((error as Error).message);
    console.error("hygiene-gate: admit state outage:", (error as Error).message);
    return { outcome: "state_outage" };
  }
}

/**
 * `POST /native/v1/admit` on this proxy (design-r5 §3.2): A1-A8 in the legacy route's order,
 * with typed results and no fail-open. `follow` is the A3 hop, used when this proxy follows
 * another machine's gate.
 */
export async function admitDecision(t: AdmitTurn, follow?: () => Promise<AdmitAnswer>): Promise<AdmitAnswer> {
  const machine = t.machine ?? localMachine();
  // A1: the ask fence, on a minimal request naming the agy engine thread.
  const minimal = {
    prompt_cache_key: t.engineThread,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: t.text }] }],
  } as unknown as ResponsesRequest;
  const fence = await fenceAskRequest(minimal);
  if (fence) return admitLocked(async (ctx) => respondRow(ctx, t, machine, { text: fence, restricted: true }));
  // A2: the kill switch forwards every part as sent, and writes no row (Q2).
  if (gateDisabled())
    return {
      outcome: "decision",
      action: "forward",
      held: false,
      gate: DISABLED_VIEW(deps.now()),
      parts: t.images.map((i) => ({ part: i.part, sha256: i.sha256, kind: "original", credit: { result: "none" } })),
      notes: [],
    };
  // A3: a follower ran A1-A2 against its own index and switch; the authority runs A1-A8.
  if (remoteGate()) {
    if (!follow) throw new Error("admit: this proxy follows another gate and has no hop");
    return follow();
  }
  // A4: daemon text is never classified (A-1). Only a dthread candidate can be "not human".
  let text = t.text;
  if (t.origin.kind === "dthread") {
    const typed = dthreadText({ type: "message", role: "user", content: [{ type: "input_text", text }] } as ResponseInputItem);
    if (typed === null) return { outcome: "not_human" };
    text = typed;
  }
  const turn = {
    type: "human" as const,
    newest: 0,
    text,
    own: text,
    images: t.images.map((image, index) => ({ item: index + 1, part: image.part, url: image.url })),
  };
  try {
    const state = loadState();
    // A5: as L5, bounded to the gym refresh's wait.
    if (!photoChecking(statePath())) await refreshIfDeciding(gymHost, state.gym, 60_000, deps.gymRefreshMs);
    // A6: the L6 predicate; the hold is the daemon's (§9.1), never `holdMessage`, and no row.
    const now = deps.now();
    const current = loadState();
    if (checkingPredicate(turn, () => text, current)) {
      holdDaemon(statePath(), { thread: t.thread, machine, key: messageKey(t), since: new Date(now).toISOString(), generation: t.generation }, now);
      return { outcome: "decision", action: "respond", held: true, text: CHECKING_TEXT, gate: gateView(current, now), parts: [], notes: [] };
    }
  } catch (error) {
    console.error("hygiene-gate: admit state outage:", (error as Error).message);
    return { outcome: "state_outage" };
  }
  // A7: the decision behind the gate's lock, its journal row in the same save.
  return admitLocked((ctx) => admitHuman(ctx, t, machine, turn));
}

async function admitHuman(
  ctx: AdmitContext,
  t: AdmitTurn,
  machine: string,
  turn: Extract<ReturnType<typeof classifyTurn>, { type: "human" }>,
): Promise<AdmitAnswer> {
  const now = deps.now();
  const evalId = evalIdOf(t);
  const before = loadState();
  const prior = journalRow(before, evalId);
  if (prior?.void) return { outcome: "superseded" };
  // A committed evalId answers from its row: one effect (§16). A hold is re-decided.
  if (prior && !prior.held) return answerFromRow(prior, before, t, now);
  const command = turn.images.length ? undefined : commandOf(turn.own);
  if (command) {
    // §6.3: a committed ancestor's command, sent again, gets its stored answer and no second effect.
    const ancestor = t.reconcile.map((id) => journalRow(before, id)).find((row) => row?.command === command && row.answer !== undefined);
    if (ancestor) return respondRow(ctx, t, machine, { text: ancestor.answer!, command, reconciled: true });
  }
  const trusted = t.origin.kind !== "released" || t.origin.releasedBy?.enrolled === true || t.origin.releasedBy?.verifiedPhone === true;
  if (!trusted) {
    // D10 whatever the attachment count. With a photo only ASK is a command (BYPASS, DELAY and
    // MOVE are text-only by their own guards), so an ordinary caption keeps its photo handling.
    const own = turn.own;
    const asCommand = turn.images.length ? !!parseAsk(own) : COMMAND_SHAPE.test(own) || isBypassAttempt(own) || isDelayText(own) || !!parseMoveText(own) || !!parseAsk(own);
    if (asCommand)
      return respondRow(ctx, t, machine, { text: RELEASE_REFUSAL });
  }

  const outcomes = new Map<number, ImageOutcome>();
  let decided: { what: "command" | "locked" | "through"; answer?: string } | undefined;
  let parts: AdmitPart[] | undefined;
  // §7: replay the first verdict line across generations. A classifier error
  // has no verdict, and a successful recheck may legitimately have no line.
  const firstCredit = (image: { part: number; sha256: string }) => {
    for (const row of Object.values(before.commands ?? {})) {
      if (row.thread !== t.thread || row.dispatch !== t.dispatch || row.void) continue;
      const credit = row.parts.find((p) => p.part === image.part && p.sha256 === image.sha256)?.credit;
      if (credit?.line && credit.result !== "retry") return credit;
    }
    return undefined;
  };
  const partsOn = (state: GateState): AdmitPart[] =>
    t.images.map((image, index) => {
      const outcome = outcomes.get(index + 1);
      const record = outcome?.record;
      const withheld = !!record && isWithheld(record);
      const kind: AdmitPart["kind"] = withheld ? "withheld" : outcome?.retry || !outcome ? "unchecked" : "original";
      // §7: the first evaluation's result and line; a replayed photo comes back without its line.
      const earlier = firstCredit(image);
      const fresh = { result: outcome?.retry ? "retry" : record?.verdict ?? "none", ...(outcome?.line ? { line: outcome.line } : {}) };
      const credit = !fresh.line && earlier?.line ? earlier : fresh;
      return { part: image.part, sha256: image.sha256, kind, ...(withheld ? { marker: imageMarker(record!, state) } : {}), credit };
    });
  const io: HumanIO = {
    thread: t.thread,
    keyFor: (item) => (item === 0 ? messageKey(t) : t.images[item - 1] ? `${messageKey(t)}/${t.images[item - 1].part}` : undefined),
    askTextFor: () => turn.own,
    // No batch on agy: one admission is one message.
    holdAskBatch: () => {},
    hold: (held) => holdDaemon(statePath(), { thread: t.thread, machine, key: held.key, since: held.at, generation: t.generation }, now),
    // The daemon keeps the message durably; there is no legacy fallback to link.
    linkAsk: () => {},
    sentAt: sendTime(t.sentAtMs, now),
    image: (image, outcome) => outcomes.set(image.item, outcome),
    // Nothing was saved: no row, the parts unchecked, the gate as it was.
    askRefusal: (refusal) => ({
      outcome: "decision",
      action: "respond",
      restricted: true,
      held: false,
      text: refusal.action === "respond" ? refusal.text : "",
      gate: gateView(before, now),
      parts: uncheckedParts(t),
      notes: [],
    } satisfies AdmitAnswer),
    record: (state, what) => {
      ctx.saving = true;
      decided = what;
      parts = partsOn(state);
      state.commands ??= {};
      state.commands[evalId] = {
        thread: t.thread,
        dispatch: t.dispatch,
        generation: t.generation,
        machine,
        kind: t.origin.kind,
        action: what.what === "through" ? "forward" : "respond",
        ...(what.answer !== undefined ? { answer: what.answer } : {}),
        ...(what.what === "locked" ? { held: true as const } : {}),
        ...(what.what === "command" && command ? { command } : {}),
        parts: parts.map(({ credit, ...part }) => ({ ...part, credit })),
        firstAt: prior?.firstAt ?? new Date(now).toISOString(),
      };
      voidAll(state, t.reconcile, evalId, machine, now);
      ownNotes(state, t, what.what === "through", now);
      pruneJournal(state, now);
    },
  };
  const outcome = await decideHuman(turn, io, { machine });
  if ("through" in outcome)
    return {
      outcome: "decision",
      action: "forward",
      held: false,
      gate: gateView(outcome.through, now),
      parts: parts ?? partsOn(outcome.through),
      notes: notesFor(outcome.through, t),
    };
  if (outcome.action === "forward") throw new Error("admit: decideHuman forwarded a request");
  const after = loadState();
  return {
    outcome: "decision",
    action: "respond",
    ...(outcome.restrictedAsk ? { restricted: true as const } : {}),
    held: decided?.what === "locked",
    text: outcome.text,
    gate: gateView(after, now),
    parts: parts ?? partsOn(after),
    notes: [],
  };
}

// ---- Status and ruling ----

// ---- Gym (gym.ts) ----

/**
 * Edits the gym part of the state behind the gate's lock. Saves when `edit`
 * reports a change, then releases held chats if the gate is open.
 */
async function mutateGym<T>(edit: (gym: GymState, now: number) => { changed: boolean; result: T }, reason: string): Promise<T> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    state.gym ??= emptyGym();
    const { changed, result } = edit(state.gym, now);
    if (changed) {
      saveState(state);
      release(state, now, reason);
    }
    return result;
  });
}

export const gymHost: GymSyncHost = {
  now: () => deps.now(),
  hasGym: () => {
    try {
      return !gateDisabled() && !remoteGate() && !!loadState().gym?.plans.length;
    } catch {
      return false;
    }
  },
  neededSince: () => {
    try {
      const gym = loadState().gym;
      const early = gymSettings(gym).earlyMin * 60_000;
      const open = evaluateGym(gym, deps.now()).filter((r) => r.status === "missed" || r.status === "making-up" || r.status === "upcoming" || r.status === "in-progress");
      return open.length ? Math.min(...open.map((r) => Date.parse(r.plan.start) - early)) : null;
    } catch {
      return null;
    }
  },
  apply: (edit) => mutateGym((gym, now) => ({ changed: edit(gym, now), result: undefined }), "gym session"),
};

/** Polls Uplifting while there are plans (authority only; followers ask the authority). */
export function startGymPolling(intervalMs?: number): () => Promise<void> {
  if (remoteGate()) return async () => {};
  return startGymSync(gymHost, intervalMs);
}

/**
 * What the phone depends on: whether the gate is armed, when a bypass ends
 * (the phone schedules its own re-lock from it) and the icon badge count.
 * A change here wakes Cairn (phone-wake.ts).
 */
export function shieldSignature(): string {
  const status = gateStatus();
  // An approved settings change wakes Cairn so it can apply it.
  const lock = lockSignature(loadState(), deps.now());
  return `${status.state}|${status.bypass.activeUntil ?? ""}|${status.badge}${status.bedtime_unlock_until ? `|bedtime:${status.bedtime_unlock_until}` : ""}${status.adult_filter_unlock_until ? `|adult-filter:${status.adult_filter_unlock_until}` : ""}${status.bedtime_full_from ? `|bedtime-full:${status.bedtime_full_from}` : ""}${lock ? `|settings-lock:${lock}` : ""}`;
}

/** Wakes Cairn when the shield signature changes (authority only; never under tests). */
export function startPhoneWakes(send: PhoneWakeSender = relaySender(), intervalMs?: number): () => Promise<void> {
  if (remoteGate() || process.env.NODE_ENV === "test") return async () => {};
  return startPhoneWake(
    () => wakeFilePath(statePath()),
    () => (remoteGate() ? null : shieldSignature()),
    () => deps.now(),
    send,
    intervalMs,
  );
}

/** Plans with their status, recent sessions and whether each counted. */
export function gymReport() {
  const now = deps.now();
  const gym = loadState().gym;
  const settings = gymSettings(gym);
  return {
    now: new Date(now).toISOString(),
    settings,
    token: !!upliftingToken(),
    syncedAt: gym?.syncedAt ?? null,
    syncError: gym?.syncError ?? null,
    plans: evaluateGym(gym, now).map((r) => ({
      id: r.plan.id,
      start: r.plan.start,
      startLabel: vancouverLabel(r.plan.start),
      graceMin: r.plan.graceMin,
      deadline: new Date(r.deadline).toISOString(),
      deadlineLabel: vancouverLabel(new Date(r.deadline).toISOString()),
      status: r.status,
      ...(r.reason ? { reason: r.reason } : r.plan.skipped ? { reason: `skipped by ${r.plan.skipped.by}: ${r.plan.skipped.reason}` } : {}),
      ...(r.plan.skipped ? { skipped: r.plan.skipped } : {}),
      ...(r.sessionId ? { sessionId: r.sessionId } : {}),
      ...(r.plan.note ? { note: r.plan.note } : {}),
      log: r.plan.log,
    })),
    sessions: (gym?.sessions ?? []).slice(-20).map((s) => {
      const check = checkSession(gym!, s);
      return { ...s, counts: check.qualifies, ...(check.reason ? { reason: check.reason } : {}) };
    }),
    checkins: (gym?.checkins ?? []).slice(-20),
    pauses: gym?.pauses ?? [],
  };
}

type JsonBody = Record<string, unknown>;
const text = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

async function gymRoute(request: Request, url: URL): Promise<Response | null> {
  const path = url.pathname.slice("/hygiene/gym".length);
  if (path === "" && request.method === "GET") return Response.json(gymReport());
  if (request.method !== "POST") return null;
  let body: JsonBody = {};
  try {
    const raw = await request.text();
    body = raw ? (JSON.parse(raw) as JsonBody) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    return Response.json({ error: "body must be a JSON object" }, { status: 400 });
  }
  const by = text(body.by, 80);
  const note = text(body.note);

  // Wall times are read inside the locked mutation, after the state (and so the phone's zone
  // history) is reloaded: another proxy slot may have recorded a zone change since this one
  // last read the file. Parsing is checked up front only for the 400.
  const startError =
    'start is required: "YYYY-MM-DD HH:MM" in the phone zone, optionally followed by a zone name such as America/Vancouver, or ISO with an offset';
  const plan = async (make: () => PlanEdit | null) => {
    const result = await mutateGym((gym, now) => {
      const edit = make();
      const r = edit ? editPlan(gym, edit, now) : ({ ok: false, error: startError } as const);
      return { changed: r.ok, result: r };
    }, "gym plan changed");
    return Response.json(result, { status: result.ok ? 200 : 400 });
  };
  if (path === "/plans") {
    const raw = text(body.start, 90) ?? "";
    if (!parseStart(raw)) return Response.json({ error: startError }, { status: 400 });
    // Models often send null for an omitted optional: treat it as "use the default".
    const grace = typeof body.grace_min === "number" ? body.grace_min : body.grace_min == null ? undefined : NaN;
    return plan(() => {
      const start = parseStart(raw);
      return start ? { action: "add", start, graceMin: grace, note, by } : null;
    });
  }
  const skipping = /^\/plans\/([A-Za-z0-9-]+)\/(skip|unskip)$/.exec(path);
  if (skipping) {
    // Same as POST /hygiene/skip with target gym/<id>; the reason is required (body.reason or note).
    const reason = text(body.reason, 300) ?? note;
    if (!by) return Response.json({ ok: false, error: "by is required" }, { status: 400 });
    if (skipping[2] === "skip" && !reason) return Response.json({ ok: false, error: "a skip needs a reason" }, { status: 400 });
    const result = await mutateGym((gym, now) => {
      const r = skipping[2] === "skip" ? skipPlan(gym, skipping[1], { by, reason: reason! }, now) : unskipPlan(gym, skipping[1], by, now);
      return { changed: r.ok, result: r };
    }, skipping[2] === "skip" ? "gym plan skipped" : "gym plan unskipped");
    return Response.json(result, { status: result.ok ? 200 : 400 });
  }
  const edit = /^\/plans\/([A-Za-z0-9-]+)\/(move|cancel)$/.exec(path);
  if (edit) {
    if (edit[2] === "cancel") return plan(() => ({ action: "cancel", id: edit[1], note, by }));
    const raw = text(body.start, 90) ?? "";
    if (!parseStart(raw)) return Response.json({ error: startError }, { status: 400 });
    return plan(() => {
      const start = parseStart(raw);
      return start ? { action: "move", id: edit[1], start, note, by } : null;
    });
  }
  if (path === "/settings") {
    const grace = body.grace_min === undefined ? undefined : typeof body.grace_min === "number" ? body.grace_min : NaN;
    if (grace !== undefined && (!Number.isInteger(grace) || grace < 0 || grace > 360))
      return Response.json({ error: "grace_min must be a whole number of minutes, 0-360" }, { status: 400 });
    const proof = body.proof;
    if (proof !== undefined && proof !== "checkins" && proof !== "workout-tag")
      return Response.json({ error: 'proof must be "checkins" or "workout-tag"' }, { status: 400 });
    const tag = body.tag_pattern === undefined ? undefined : text(body.tag_pattern, 40);
    if (body.tag_pattern !== undefined && !tag) return Response.json({ error: "tag_pattern must be non-empty text" }, { status: 400 });
    if (grace === undefined && proof === undefined && tag === undefined)
      return Response.json({ error: "give grace_min, proof or tag_pattern" }, { status: 400 });
    const settings = await mutateGym((gym) => {
      gym.settings = {
        ...(gym.settings ?? {}),
        ...(grace !== undefined ? { graceMin: grace } : {}),
        ...(proof !== undefined ? { proof } : {}),
        ...(tag !== undefined ? { tagPattern: tag } : {}),
      };
      return { changed: true, result: gymSettings(gym) };
    }, "gym settings");
    return Response.json({ ok: true, settings, note: "applies to plans added from now on; existing plans keep the settings they were added with" });
  }
  if (path === "/pauses") {
    const rawFrom = text(body.from, 90) ?? "";
    const rawTo = text(body.to, 90) ?? "";
    const reason = text(body.reason) ?? "";
    if (!parseStart(rawFrom) || !parseStart(rawTo)) return Response.json({ error: "from and to (ISO times) are required" }, { status: 400 });
    const result = await mutateGym((gym, now) => {
      const r = addPause(gym, { from: parseStart(rawFrom) ?? "", to: parseStart(rawTo) ?? "", reason, by }, now);
      return { changed: r.ok, result: r };
    }, "gym pause");
    return Response.json(result, { status: result.ok ? 200 : 400 });
  }
  const ending = /^\/pauses\/([A-Za-z0-9-]+)\/end$/.exec(path);
  if (ending) {
    const result = await mutateGym((gym, now) => {
      const r = endPause(gym, ending[1], now, by);
      return { changed: r.ok, result: r };
    }, "gym pause ended");
    return Response.json(result, { status: result.ok ? 200 : 400 });
  }
  if (path === "/sync") {
    await syncGym(gymHost);
    return Response.json(gymReport());
  }
  // Hand credit for a session verified outside the gate (e.g. the first night,
  // before Uplifting reported locations). Kept off the MCP tool so a chat isn't
  // offered it; like every /hygiene route it is a trusted local route, not a
  // security boundary (the state file is editable too).
  if (path === "/sessions/credit") {
    const reason = text(body.reason, 300);
    const rawStart = String(body.start ?? "");
    const rawEnd = String(body.end ?? "");
    if (!by || !reason) return Response.json({ error: "by and reason are required" }, { status: 400 });
    const result = await mutateGym<{ error: string } | { session: Record<string, unknown> }>((gym, now) => {
      // Parsed under the lock, in the zone the reloaded state records (see plan above).
      const startMs = Date.parse(parseStart(rawStart) ?? "");
      const endMs = Date.parse(parseStart(rawEnd) ?? "");
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs)
        return { changed: false, result: { error: "start and end must be ISO times, end after start" } };
      if (endMs > now) return { changed: false, result: { error: "a credited session must already have ended" } };
      const id = text(body.workout_id, 80) ?? `manual:${gym.sessions.filter((s) => s.manual).length + 1}`;
      if (gym.sessions.some((s) => s.id === id)) gym.sessions = gym.sessions.filter((s) => s.id !== id);
      const s = {
        id,
        clientId: null,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        sets: Number.isFinite(Number(body.sets)) ? Number(body.sets) : 0,
        seenAt: new Date(now).toISOString(),
        manual: { by, reason },
      };
      gym.sessions.push(s);
      return { changed: true, result: { session: s } };
    }, "gym session credited");
    if ("error" in result) return Response.json(result, { status: 400 });
    return Response.json({ ok: true, session: result.session });
  }
  return null;
}

export function gateStatus() {
  const now = deps.now();
  const disabled = gateDisabled();
  const state = loadState();
  const gymResults = evaluateGym(state.gym, now);
  const due = outstanding(state, now, gymResults);
  const bypass = bypassActive(state, now);
  const gateState = disabled ? "disabled" : due.length === 0 ? "clear" : bypass ? "bypassed" : "armed";
  const travelEnd = travelDayEnd(now);
  const pending = timedDueToday(state, now, gymResults);
  const { day } = localTime(now);
  return {
    screen_time: screenTimeView(state, now),
    bedtime_free: bedtimeFreeStatus(state, now),
    ...(adultFilterUnlockUntil(state, now) ? { adult_filter_unlock_until: adultFilterUnlockUntil(state, now) } : {}),
    ...(bedtimeUnlockUntil(state, now) ? { bedtime_unlock_until: bedtimeUnlockUntil(state, now) } : {}),
    ...(bedtimeFullFrom(state, now) ? { bedtime_full_from: bedtimeFullFrom(state, now) } : {}),
    enabled: !disabled,
    armed: !disabled && due.length > 0 && !bypass,
    state: gateState,
    // Cairn's icon badge: items missing right now, only while they lock the gate.
    badge: gateState === "armed" ? due.length : 0,
    now: new Date(now).toISOString(),
    zone: zoneAt(now),
    // Additive (Dec 3): while a travel day covers now, when it ends. Slots it excuses are in
    // dueToday labelled "travel day: doesn't lock"; they take photos but never lock.
    ...(travelEnd !== null ? { travelDayUntil: new Date(travelEnd).toISOString() } : {}),
    startsAt: state.startsAt,
    // Only once configured (review r1): the MCP lists the pantoprazole row from this.
    ...(state.pantoprazoleStartsAt ? { pantoprazoleStartsAt: state.pantoprazoleStartsAt } : {}),
    outstanding: due.map(({ slot, kind, label }) => ({ slot, kind, label })),
    dueToday: pending,
    clear_until: gateState === "clear" ? clearUntil(state, now, pending, gymResults) : null,
    bypass: { count: state.bypass.count, activeUntil: bypass ? state.bypass.until : null },
    delay: {
      active: delayActive(state, now),
      expires_at: delayActive(state, now) ? state.delay.until : null,
      count: state.delay.count,
    },
    // MOVE/LATER made today (local day), photos and gym plans (slot gym/<id>), oldest first;
    // each item moves at most MAX_MOVES_PER_DAY times a day.
    moves: allMoves(state).filter((m) => localTime(Date.parse(m.at)).day === localTime(now).day),
    maxMovesPerDay: MAX_MOVES_PER_DAY,
    suspensions: (state.suspensions ?? []).filter(s => !s.resolvedAt),
    cancellations: state.cancellations ?? {},
    // Requirements excused from yesterday on: gym plans and photo days, with who, why and any debt.
    skips: skipsView(state, now),
    openDebts: state.debts
      .filter((d) => d.status === "open" || d.status === "penance")
      .map(({ id, at, skipped, status, penance, source, kind }) => ({ id, at, skipped, status, penance, source: source ?? "bypass", ...(kind ? { kind } : {}) })),
    // A full morning alone can take six photos. Today's credits outlive the recent history.
    creditsToday: recurringItems(state).flatMap((item) => {
      const slot = `${day}/${item}`;
      const at = state.filled[slot];
      return at ? [{ slot, at }] : [];
    }),
    lastProofs: state.images
      .filter((r) => r.verdict === "accepted")
      .slice(-5)
      .map(({ at, kind, slot, reading }) => ({ at, kind, slot, ...(reading ? { reading } : {}) })),
    killSwitch: killSwitchPath(),
  };
}

/** A refused photo can be credited for the penance up to this long after it was sent. */
const PENANCE_CREDIT_MAX_AGE_MS = 24 * 3_600_000;

/**
 * Pays the open penance with a photo the gate already checked and refused, when that
 * refusal was the gate's own bug (Nov 4 01:23: a teeth photo for a teeth penance was
 * refused as "teeth isn't due"). Only the gate's stored verdict decides: the photo must
 * have been classified as the penance or as a kind the penance asks for, sent after the
 * penance was set, within 24 h, and never counted before. Rejected photos' bytes are not
 * kept, so this credits the record, not a re-run of the classifier. Logged on the record.
 */
export async function creditPenancePhoto(
  sha: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const by = typeof body.by === "string" ? body.by.trim().slice(0, 80) : "";
  const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
  if (!by || !reason) return { status: 400, body: { error: "by and reason are required" } };
  return serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    const debt = state.debts.find((d) => d.status === "penance" && d.penance && !d.penance.paidAt);
    if (!debt?.penance) return { status: 409, body: { error: "no unpaid penance" } };
    if (state.images.some((r) => r.sha256 === sha && r.verdict === "accepted"))
      return { status: 409, body: { error: "that photo already counted for something" } };
    const record = [...state.images].reverse().find((r) => r.sha256 === sha && r.verdict === "rejected");
    if (!record) return { status: 404, body: { error: "no refused photo with that hash" } };
    const sent = Date.parse(record.at);
    if (!Number.isFinite(sent)) return { status: 409, body: { error: "that photo's record has no usable timestamp" } };
    if (now - sent > PENANCE_CREDIT_MAX_AGE_MS)
      return { status: 409, body: { error: "the photo is more than 24 hours old" } };
    if (sent < Date.parse(debt.penance.setAt))
      return { status: 409, body: { error: "the photo was sent before the penance was set" } };
    const fits =
      record.kind === "penance" || penanceProofKinds(debt.penance.description).includes(record.kind as ProofKind);
    if (!fits)
      return {
        status: 409,
        body: { error: `the photo was classified as ${record.kind ?? "nothing"}, which this penance does not ask for` },
      };
    // A photo refused as "not clear enough" was judged on its merits, not by the matcher bug.
    // Records from before confidences were stored can't show that, so they can't be credited.
    if (!((record.confidence ?? 0) >= MIN_CONFIDENCE))
      return { status: 409, body: { error: "the gate refused that photo as not clear enough (or kept no confidence), not as the wrong kind" } };
    const slot = `penance/${debt.id}`;
    const atNow = new Date(now).toISOString();
    record.verdict = "accepted";
    record.slot = slot;
    // Not `manual`: that would un-withhold the photo from any chat it was sent in.
    record.credited = { by, reason, at: atNow };
    // Paid now, not at the photo's time, so a shield tap made while the penance locked the gate
    // is still charged (shieldTapFree reads both).
    state.filled[slot] = atNow;
    debt.penance.paidAt = atNow;
    debt.status = "paid";
    // A photo first told to Bubble as rejected must be told as credited too.
    const credited = noticeEvent(record, null, state);
    if (credited) pendingNotices.set(state, [...(pendingNotices.get(state) ?? []), { ...credited, text: `${credited.text}, credited by ${by.slice(0, 40)}` }]);
    saveState(state);
    console.error(`hygiene-gate: penance ${debt.id} credited from photo ${sha.slice(0, 12)} by ${by}: ${reason.slice(0, 120)}`);
    release(state, now, "photo accepted");
    return { status: 200, body: { ok: true, debt: debt.id, slot, gate: gateStatus() } };
  });
}

export async function resolveDebt(
  id: string,
  body: {
    verdict?: unknown;
    reason?: unknown;
    penance?: unknown;
    reasonClass?: unknown;
    fixRef?: unknown;
    item?: unknown;
    skip?: unknown;
  },
): Promise<{ status: number; body: unknown }> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const debt = state.debts.find((d) => d.id === id);
    if (!debt) return { status: 404, body: { error: noSuchDebt(id) } };
    if (debt.status !== "open") return { status: 409, body: { error: `debt already ${debt.status}` } };
    if (body.reasonClass !== undefined && body.reasonClass !== "gate_fault" && body.reasonClass !== "other")
      return { status: 422, body: { error: "reasonClass must be gate_fault or other" } };
    if ((debt.bedtime || debt.kind === "adult-filter") && (body.reasonClass === "gate_fault" || body.item !== undefined || body.fixRef !== undefined))
      return { status: 422, body: { error: "phone bypass debts cover no hygiene item; use reasonClass other and report phone faults separately" } };
    let fixRef: FixRef | undefined;
    let item: string | undefined;
    if (body.verdict === "justified" && body.reasonClass === "gate_fault") {
      const ref = body.fixRef as { kind?: unknown; id?: unknown; eta?: unknown; task?: unknown } | null;
      if (
        !ref ||
        typeof ref !== "object" ||
        (ref.kind !== "q" && ref.kind !== "chat") ||
        typeof ref.id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(ref.id)
      )
        return { status: 422, body: { error: "gate_fault requires fixRef: {kind:q,id} or {kind:chat,id,eta}" } };
      if (
        ref.kind === "chat" &&
        (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref.id) ||
          typeof ref.eta !== "string" ||
          !/(Z|[+-]\d{2}:\d{2})$/.test(ref.eta) ||
          !(Date.parse(ref.eta) > deps.now()))
      )
        return { status: 422, body: { error: "chat fixRef requires a chat UUID and future ISO eta with offset" } };
      if (
        ref.kind === "chat" &&
        ref.task !== undefined &&
        (typeof ref.task !== "number" || !Number.isSafeInteger(ref.task) || ref.task < 1)
      )
        return { status: 422, body: { error: "chat fixRef.task must be a positive task-ledger record number" } };
      fixRef =
        ref.kind === "q"
          ? { kind: "q", id: ref.id }
          : {
              kind: "chat",
              id: ref.id,
              eta: ref.eta as string,
              ...(typeof ref.task === "number" ? { task: ref.task } : {}),
            };
      const repairStatus = deps.fixStatus(fixRef);
      if (repairStatus === "ambiguous")
        return {
          status: 422,
          body: { error: "chat fixRef has multiple open task-ledger records; supply fixRef.task to select the repair" },
        };
      if (repairStatus !== "open")
        return {
          status: 422,
          body: {
            error:
              "fixRef must identify an existing open q item or chat task-ledger record; missing, closed or unavailable records cannot track a repair",
          },
        };
      item = typeof body.item === "string" ? body.item : debt.items?.length === 1 ? debt.items[0] : undefined;
      if (
        !item ||
        !(isRecurringItem(state, item) ||
          (item.startsWith("gym/") && state.gym?.plans.some(p => `gym/${p.id}` === item)) ||
          (item.startsWith("penance/") && state.debts.some(d => `penance/${d.id}` === item && (d.penance || d.history?.some(h => h.penance))))) ||
        (debt.itemsComplete !== false && debt.items?.length && !debt.items.includes(item))
      )
        return { status: 422, body: { error: "gate_fault requires item: a stable key from this debt's items" } };
    }
    // A gate_fault ruling is about its faulty item; by default it excuses no other gym plan.
    const skipItems = body.verdict === "justified" ? skipChoice(debt, body.skip, body.reasonClass === "gate_fault" ? item : undefined) : [];
    if (!Array.isArray(skipItems)) return { status: 422, body: skipItems };
    let notSkipped: string[] = [];
    let notSkippedWhy: Record<string, NotSkippedWhy> = {};
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 300) : undefined;
    const now = new Date(deps.now()).toISOString();
    if (body.verdict === "justified") {
      Object.assign(debt, {
        status: "justified",
        reason,
        ruledAt: now,
        reasonClass: body.reasonClass,
        ...(fixRef ? { fixRef, item } : {}),
      });
      // A justified skip settles what it skipped, so the gate doesn't re-arm on it when the
      // bypass window ends.
      const settled = skipRuledItems(state, debt, skipItems, `ruling on ${id}`, reason ?? "", deps.now());
      if (settled.skipped.length) debt.skippedItems = settled.skipped;
      notSkipped = settled.notSkipped;
      notSkippedWhy = settled.notSkippedWhy;
      const retired = retirePenances(state, penanceChoice(debt, body.skip), `justified ruling on ${id}`, reason ?? "", deps.now());
      if (retired.length) {
        debt.retiredPenances = retired;
        console.error(`hygiene-gate: ruling ${id} retired ${retired.join(", ")}`);
      }
    } else if (body.verdict === "unjustified") {
      const penance = typeof body.penance === "string" ? body.penance.trim() : "";
      if (!penance || penance.length > 200)
        return { status: 400, body: { error: "unjustified needs a penance description (1-200 chars)" } };
      Object.assign(debt, {
        status: "penance",
        reason,
        reasonClass: body.reasonClass,
        ruledAt: now,
        penance: { description: penance, setAt: now },
      });
    } else return { status: 400, body: { error: 'verdict must be "justified" or "unjustified"' } };
    if (
      fixRef &&
      item &&
      state.debts.some(
        (d) =>
          d.id !== id &&
          d.status === "justified" &&
          d.reasonClass === "gate_fault" &&
          d.item === item &&
          Date.parse(d.ruledAt ?? "") >= deps.now() - 86_400_000 &&
          Date.parse(d.ruledAt ?? "") <= deps.now(),
      ) &&
      !state.suspensions?.some((s) => s.item === item && !s.resolvedAt)
    ) {
      (state.suspensions ??= []).push({ item, at: now, debtId: id, fixRef });
    }
    saveState(state);
    release(state, deps.now(), "gate fault ruling");
    queueFaults(state);
    kickWakes();
    // notSkipped: items the ruling asked to skip that the bypass didn't cover (or were done);
    // notSkippedWhy says why for each, and the /hygiene/skip target that excuses it by hand.
    return { status: 200, body: { ok: true, debt, ...(notSkipped.length ? { notSkipped, notSkippedWhy } : {}) } };
  });
}

/** Persist closed repairs and retry the durable, idempotently keyed owner notification. */
export async function refreshFaults(): Promise<void> {
  const view = loadState();
  const changed = JSON.stringify(view.suspensions) !== JSON.stringify(cache?.state.suspensions);
  if (!changed && !view.suspensions?.some((s) => !s.notificationQueuedAt || (s.repairStatus === "awaiting_receipt" && !s.receiptNoticeQueuedAt))) return;
  await serialized(async () => {
    const state = structuredClone(loadState());
    if (JSON.stringify(state.suspensions) !== JSON.stringify(cache?.state.suspensions)) saveState(state);
    queueFaults(state);
  });
}

const GATE_OWNER_THREAD = "1da90fc5-6b97-4945-9127-7e46e50c6a23";

function queueFaults(state: GateState): void {
  for (const s of state.suspensions ?? []) {
    for (const marker of ["notificationQueuedAt", "receiptNoticeQueuedAt"] as const) {
      const needsReceipt = marker === "receiptNoticeQueuedAt";
      if (s[marker] || (needsReceipt && s.repairStatus !== "awaiting_receipt")) continue;
      const key = `${s.item}/${s.debtId}/${s.at}${needsReceipt ? "/receipt" : ""}`;
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 12);
      // Reuse the wake sender's validated id format; the fault-specific hash prevents unlock collisions.
      try {
        withSavePolicy({ kind: "swallow", log: "hygiene-gate: could not queue gate-fault notice:" }, () => {
        enqueueWake(statePath(), {
          id: `hygiene-unlock-${Date.parse(s.at)}-${hash}`,
          thread: GATE_OWNER_THREAD,
          at: new Date(deps.now()).toISOString(),
          text: needsReceipt
            ? `Gate repair ${JSON.stringify(s.fixRef)} is done but has no completion receipt. ${s.item} remains suspended (awaiting_receipt). Add the task-ledger receipt so the gate can close this repair.`
            : `Gate fault repeated within 24 h: ${s.item} was suspended at ${s.at}, pending repair ${JSON.stringify(s.fixRef)}. Debt: ${s.debtId}. Check current gate status before acting.`,
        }, { kind: "fault", item: s.item, debtId: s.debtId, at: s.at, marker });
        s[marker] = new Date(deps.now()).toISOString();
        saveState(state);
        });
      } catch (error) {
        // The ruling already committed. Its missing queue marker lets the timer retry safely.
        delete s[marker];
        console.error("hygiene-gate: could not queue gate-fault notice:", (error as Error).message);
      }
    }
  }
}

/** A ruling can be revised toward leniency for this long after it was made. */
export const REVISE_WINDOW_MS = 12 * 3_600_000;

/**
 * A penance slot `penance/<debt id>` names its debt: the id is everything after `penance/`
 * (e.g. penance/bedtime-1795801383756-52 is debt bedtime-1795801383756-52), not the bypass
 * number. Nov 28: Bubble guessed 2026-11-28-52 for that slot and got a bare "no such debt".
 */
function noSuchDebt(id: string): string {
  return `no such debt ${id}: a penance slot penance/<id> is debt <id> (the part after "penance/"); /hygiene/status open_debts lists the ids`;
}

/**
 * Revise a ruling toward leniency only: an unpaid penance becomes justified, within 12 h of
 * the ruling, with a reason. The old verdict is kept in `history`, and the gate opens if the
 * penance was what held it. Nov 3: a ruling was withdrawn after new facts (sunrise 08:03, a
 * cough) but resolve refuses a ruled debt, so Alex stayed locked under it.
 */
function reviseDebtInState(state: GateState, id: string, body: { verdict?: unknown; reason?: unknown; skip?: unknown }, now: number): { status: number; body: any } {
    const debt = state.debts.find((d) => d.id === id);
    if (!debt) return { status: 404, body: { error: noSuchDebt(id) } };
    if (body.verdict !== "justified")
      return { status: 400, body: { error: 'a revision can only be toward leniency: verdict must be "justified"' } };
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 300) return { status: 400, body: { error: "a revision needs a reason (1-300 chars)" } };
    if (debt.status !== "penance") return { status: 409, body: { error: `only a penance can be revised; debt is ${debt.status}` } };
    if (debt.penance?.paidAt) return { status: 409, body: { error: "the penance is already paid" } };
    const skipItems = skipChoice(debt, body.skip);
    if (!Array.isArray(skipItems)) return { status: 422, body: skipItems };
    const ruled = Date.parse(debt.ruledAt ?? "");
    if (!Number.isFinite(ruled) || now - ruled > REVISE_WINDOW_MS)
      return { status: 409, body: { error: "a ruling can only be revised within 12 h of it" } };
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
    // A leniency revision is not a tracked fault ruling; do not inherit its prior classification.
    debt.reasonClass = "other";
    debt.reason = reason;
    debt.ruledAt = revisedAt;
    delete debt.penance;
    const settled = skipRuledItems(state, debt, skipItems, `revision of ${id}`, reason, now);
    if (settled.skipped.length) debt.skippedItems = [...new Set([...(debt.skippedItems ?? []), ...settled.skipped])];
    const retired = retirePenances(state, penanceChoice(debt, body.skip), `revision of ${id}`, reason, now);
    if (retired.length) {
      debt.retiredPenances = [...new Set([...(debt.retiredPenances ?? []), ...retired])];
      console.error(`hygiene-gate: revision of ${id} retired ${retired.join(", ")}`);
    }
    return { status: 200, body: { ok: true, debt, ...(settled.notSkipped.length ? { notSkipped: settled.notSkipped, notSkippedWhy: settled.notSkippedWhy } : {}) } };
}

export async function reviseDebt(
  id: string,
  body: { verdict?: unknown; reason?: unknown; skip?: unknown },
): Promise<{ status: number; body: unknown }> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    const result = reviseDebtInState(state, id, body, now);
    if (result.status !== 200) return result;
    saveState(state);
    release(state, now, "ruling revised");
    return result;
  });
}

/** /hygiene/* routes. Returns null for paths that are not ours. */
export async function handleHygieneRoute(request: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/hygiene/")) return null;
  if (url.pathname.startsWith("/hygiene/asks/v1/")) {
    const operation = url.pathname.slice("/hygiene/asks/v1/".length);
    const get = ["capability", "jobs", "pending"].includes(operation);
    if (request.method !== (get ? "GET" : "POST")) return Response.json({ error: "Method not allowed" }, { status: 405 });
    let body = {};
    if (!get) { try { const raw = await request.text(); if (raw.length > 16_384) return Response.json({ error: "ASK body too large" }, { status: 413 }); body = JSON.parse(raw); } catch { return Response.json({ error: "Invalid ASK JSON" }, { status: 400 }); } }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Invalid ASK object" }, { status: 400 });
    const reply = await askOperation(operation, body, url.searchParams.get("machine") ?? "forge");
    return Response.json(reply.body, { status: reply.status, headers: { "cache-control": "no-store" } });
  }
  const remote = remoteGate();
  if (remote) return passThrough(remote, request, url);
  if (url.pathname === "/hygiene/gym" || url.pathname.startsWith("/hygiene/gym/")) {
    const gym = await gymRoute(request, url);
    if (gym) return gym;
  }
  if (url.pathname === "/hygiene/status" && request.method === "GET") return Response.json(gateStatus());
  const bedtimeDecision = /^\/hygiene\/bedtime\/(approve|deny)$/.exec(url.pathname);
  if (bedtimeDecision && request.method === "POST") {
    if (gateDisabled()) return Response.json({ error: "hygiene gate is disabled" }, { status: 503 });
    let body;
    try { body = await request.json(); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "body must be an object" }, { status: 400 });
    const result = await bedtimeAction(bedtimeDecision[1] as "approve" | "deny", body);
    return result.ok ? Response.json({ ...result, gate: gateStatus() }) : Response.json({ error: result.error }, { status: result.statusCode });
  }
  // Bubble's hygiene_move (hygiene-mcp.ts): Cairn's Move, by Bubble's engine, only while clear.
  if (url.pathname === "/hygiene/move" && request.method === "POST") {
    if (gateDisabled()) return Response.json({ error: "hygiene gate is disabled" }, { status: 503 });
    let body;
    try { body = await request.json(); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "body must be an object" }, { status: 400 });
    const refused = bubbleRefusal(body.by, "only Bubble may move a hygiene item");
    if (refused) return Response.json({ error: refused.error }, { status: refused.statusCode });
    const reason = text(body.reason, 300);
    if (!reason) return Response.json({ error: "a reason is required" }, { status: 400 });
    // bubbleRefusal passed, so this is `chat:` and an engine Codex stamps (at most 80 characters).
    const by = body.by as string;
    const result = await moveRequest({ body }, by, { onlyWhenClear: true });
    console.error(`hygiene-gate: move ${JSON.stringify(body.item ?? "all").slice(0, 60)} to ${JSON.stringify(body.to).slice(0, 60)} by ${by}: ${result.ok ? "moved" : `refused (${result.error.slice(0, 120)})`}; ${reason.slice(0, 120)}`);
    if (!result.ok) return Response.json({ error: result.error }, { status: result.statusCode ?? 400 });
    return Response.json({ ok: true, message: result.message, moved: result.moved, ...(result.plan ? { plan: result.plan } : {}), gate: gateStatus() });
  }
  // Settings-lock administration: Bubble's MCP tools and the passcode provisioning script.
  if (url.pathname === "/hygiene/screen-time/lock" && request.method === "GET") return Response.json(lockLog(loadState(), deps.now()));
  // Bubble's pause only stops counting and re-arming, so it works under the kill switch too.
  if (url.pathname === "/hygiene/screen-time/pause" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    const result = await settingsLockAction("pause", body);
    return result.ok ? Response.json(result) : Response.json({ error: result.error }, { status: result.statusCode });
  }
  const lockRoute = /^\/hygiene\/screen-time\/(change\/approve|change\/deny|set|passcode|passcode\/reset)$/.exec(url.pathname);
  if (lockRoute && request.method === "POST") {
    if (gateDisabled()) return Response.json({ error: "hygiene gate is disabled" }, { status: 503 });
    let body;
    try { body = await request.json(); } catch { return Response.json({ error: "body must be JSON" }, { status: 400 }); }
    const actions: Record<string, LockAction> = { "change/approve": "approve", "change/deny": "deny", set: "set", passcode: "passcode", "passcode/reset": "reset" };
    const action = actions[lockRoute[1]];
    const result = await settingsLockAction(action, body, action === "passcode" ? "local:provision" : undefined);
    return result.ok ? Response.json(result) : Response.json({ error: result.error }, { status: result.statusCode });
  }
  // The whole state, for proxies that follow this gate (hygiene-remote.ts). Local callers only.
  if (url.pathname === "/hygiene/state" && request.method === "GET") return Response.json(loadState());
  // Local-only like /state; retries use a stable source so a lost ACK cannot spend a proof twice.
  if (["/hygiene/recheck", "/hygiene/recheck/v2"].includes(url.pathname) && request.method === "POST") {
    let body: { url?: unknown; at?: unknown; context?: { version?: unknown; origin?: unknown; messageKey?: unknown; caption?: unknown; target?: unknown } };
    try { body = await request.json(); } catch { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
    if (typeof body?.url !== "string" || typeof body.at !== "number" || !Number.isFinite(body.at) || body.at < 0 || body.at > deps.now() + EXIF_FUTURE_SLACK_MS)
      return Response.json({ error: "invalid queued photo" }, { status: 400 });
    const v2 = url.pathname.endsWith("/v2");
    const context = body.context;
    if (v2 && (!context || context.version !== 2 || typeof context.origin !== "string" || context.origin.length > 160 || !["captioned", "image-only", "unknown"].includes(String(context.caption)) || (context.target !== undefined && context.target !== null) || (context.messageKey !== undefined && (typeof context.messageKey !== "string" || context.messageKey.length > 160))))
      return Response.json({ error: "invalid queued photo context" }, { status: 400 });
    const contextual = !v2 || context?.caption !== "image-only";
    const photoUrl = body.url;
    const sentAt = body.at;
    return serialized(async () => {
      const state = structuredClone(loadState());
      const decoded = decodeDataUrl(photoUrl);
      // URL photos are not classified by the existing gate either.
      if (!decoded) return Response.json({ checked: true });
      const hash = sha256(decoded.bytes);
      // A follower timestamp is not evidence of freshness or entitlement to a past slot.
      const now = deps.now();
      const outcome = await checkImageRecorded(state, photoUrl, { thread: v2 ? `outage:${context!.origin}` : "outage", key: v2 && typeof context!.messageKey === "string" ? context!.messageKey : hash }, now, undefined, undefined, contextual);
      if (outcome.record && outcome.record.receivedAt === undefined && Math.abs(now - sentAt) <= 5 * 60_000)
        outcome.record.receivedAt = new Date(sentAt).toISOString();
      if (JSON.stringify(state) !== JSON.stringify(loadState())) saveState(state);
      if (outcome.record?.verdict === "accepted") release(state, now, "photo accepted");
      else if (outcome.gym) release(state, now, "gym photo");
      return Response.json({ checked: !outcome.retry });
    });
  }
  const cancellation = /^\/hygiene\/items\/([a-z-]+)\/cancel$/.exec(url.pathname);
  if (cancellation && request.method === "POST") {
    const item = cancellation[1];
    // Pantoprazole is an item only once configured; checked again inside the serialized write.
    if (!isRecurringItem(loadState(), item)) return Response.json({error:"unknown recurring item"},{status:404});
    let body: Record<string, unknown> | null;
    try { body = await request.json(); } catch { return Response.json({error:"body must be JSON"},{status:400}); }
    const reason = text(body?.reason,300);
    if (!reason) return Response.json({error:"reason is required"},{status:422});
    return serialized(async () => {
      const state = structuredClone(loadState());
      if (!isRecurringItem(state, item)) return Response.json({error:"unknown recurring item"},{status:404});
      (state.cancellations ??= {})[item] ??= {at:new Date(deps.now()).toISOString(),reason};
      saveState(state);
      release(state,deps.now(),"item cancelled");
      return Response.json({ok:true,item,...state.cancellations[item]});
    });
  }
  const ruling = /^\/hygiene\/debt\/([A-Za-z0-9-]+)\/resolve$/.exec(url.pathname);
  // Pays the open penance with a photo the gate already saw and wrongly refused. Local route,
  // like /hygiene/debt; logged on the photo's record.
  const credit = /^\/hygiene\/images\/([0-9a-f]{64})\/credit-penance$/.exec(url.pathname);
  if (credit && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    const result = await creditPenancePhoto(credit[1], body);
    return Response.json(result.body, { status: result.status });
  }
  if (ruling && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({error:"body must be a JSON object"},{status:400});
    const result = await resolveDebt(ruling[1], body);
    return Response.json(result.body, { status: result.status });
  }
  const revision = /^\/hygiene\/debt\/([A-Za-z0-9-]+)\/revise$/.exec(url.pathname);
  if (revision && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return Response.json({ error: "body must be a JSON object" }, { status: 400 });
    const result = await reviseDebt(revision[1], body);
    return Response.json(result.body, { status: result.status });
  }
  // Skip a requirement ahead of time or after the fact: {target: "gym/<plan id>" or
  // "YYYY-MM-DD/<item>", by, reason}. For an agent relaying Alex (Bubble: "Alex is sick,
  // skip gym today"), never a keyword Alex types to the gate. Local route like /debt.
  if ((url.pathname === "/hygiene/skip" || url.pathname === "/hygiene/unskip") && request.method === "POST") {
    let body: Record<string, unknown> | null;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "body must be JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "body must be a JSON object" }, { status: 400 });
    const target = text(body.target, 120);
    const by = text(body.by, 120);
    if (!target || !by) return Response.json({ error: "target and by are required" }, { status: 422 });
    const undo = url.pathname === "/hygiene/unskip";
    const reason = text(body.reason, 300);
    if (!undo && !reason) return Response.json({ error: "reason is required" }, { status: 422 });
    return serialized(async () => {
      const state = structuredClone(loadState());
      const now = deps.now();
      const r = undo ? unskipItem(state, target, by, now) : skipItem(state, target, { by, reason: reason! }, now);
      if (!r.ok) return Response.json(r, { status: 400 });
      saveState(state);
      console.error(`hygiene-gate: ${undo ? "unskip" : "skip"} ${r.target} by ${by}: ${(reason ?? "").slice(0, 120)}`);
      release(state, now, undo ? "item unskipped" : "item skipped");
      return Response.json({ ...r, skips: skipsView(state, now), gate: gateStatus() });
    });
  }
  return null;
}

// ---- Direct submissions (Cairn) ----

export function proofTargetEnabled(state: GateState, target: ProofTarget): boolean {
  if (target.kind === "pantoprazole") return pantoprazoleOn(state);
  if (target.kind === "creatine") return !!state.creatineStartsAt;
  return true;
}

export type SubmitResult = {
  disabledTarget?: true;
  result: "pass" | "fail";
  /** One line for the UI, same wording the chat lock uses. */
  message: string;
  verdict: ImageRecord["verdict"] | "not_due" | "error";
  slot: string | null;
  sha256: string;
  /** Accepted weigh-ins only: the scale reading as the classifier saw it. */
  reading?: string | null;
  /** Accepted weigh-ins only: the reading in pounds, null when it can't be parsed. */
  weight_lb?: number | null;
};

/**
 * Runs the chat checks (reuse, EXIF age, classifier) on a photo sent outside
 * a chat. Resending the same bytes for the same target returns the first verdict.
 * `sentAt`: when Alex pressed send (Cairn's queue may deliver it later); see `sendTime`.
 */
export async function submitProof(
  image: { mediaType: string; bytes: Buffer },
  target: ProofTarget,
  sentAt?: number,
): Promise<SubmitResult> {
  return serialized(async () => {
    const state = structuredClone(loadState());
    const now = deps.now();
    const hash = sha256(image.bytes);
    if (!proofTargetEnabled(state, target)) {
      return {
        disabledTarget: true, result: "fail", message: "proof kind is disabled",
        verdict: "not_due", slot: null, sha256: hash,
      };
    }
    const url = `data:${image.mediaType};base64,${image.bytes.toString("base64")}`;
    const outcome = await checkImageRecorded(state, url, { thread: "cairn", key: hash }, now, target, sendTime(sentAt, now));
    if (JSON.stringify(state) !== JSON.stringify(loadState())) saveState(state);
    const record = outcome.record;
    const pass = record?.verdict === "accepted";
    if (pass) release(state, now, "photo accepted");
    const weighIn = pass && record?.kind === "weight";
    return {
      result: pass ? "pass" : "fail",
      message: outcome.line ?? (record ? imageMarker(record, state) : "❌ photo could not be read."),
      verdict: record?.verdict ?? (outcome.line?.startsWith("⚠") ? "error" : "not_due"),
      slot: record?.slot ?? null,
      sha256: hash,
      ...(weighIn ? { reading: record.reading ?? null, weight_lb: parseWeightReading(record.reading) } : {}),
    };
  });
}

/**
 * The client's send time when the gate can believe it: no more than `SENT_AT_MAX_DELAY_MS`
 * before receipt, and never after it. Otherwise undefined, and the gate's clock decides.
 */
export function sendTime(sentAt: number | undefined, now: number): number | undefined {
  if (sentAt === undefined || !Number.isFinite(sentAt) || now - sentAt > SENT_AT_MAX_DELAY_MS) return undefined;
  return Math.min(sentAt, now);
}

/** Accepted proofs grouped by local day, newest day first. */
export function proofDays(from: string, to: string) {
  const days = new Map<
    string,
    Array<{ sha256: string; kind: string; slot: string; at: string; manual: boolean; reading?: string }>
  >();
  for (const r of loadState().images) {
    if (r.verdict !== "accepted" || !r.slot || !r.file) continue;
    const day = localTime(Date.parse(r.at)).day;
    if (day < from || day > to) continue;
    if (!days.has(day)) days.set(day, []);
    days.get(day)!.push({
      sha256: r.sha256,
      kind: r.kind ?? "",
      slot: r.slot,
      at: r.at,
      manual: !!r.manual,
      ...(r.reading ? { reading: r.reading } : {}),
    });
  }
  return [...days.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([day, photos]) => ({ day, photos }));
}

export function proofFile(hash: string): string | null {
  const record = loadState().images.find((r) => r.sha256 === hash && r.verdict === "accepted" && r.file);
  return record?.file ?? null;
}

/**
 * The last part of Bubble's photo notice: what locks now, then what is still owed but does not lock
 * yet, moved photos first ("night teeth (Nov 27): moved to 02:00"). "nothing outstanding" only
 * when neither is left: on Nov 28 00:24 WIB a shower credit said it while LATER-moved night teeth was
 * still owed, and Alex read the teeth as dropped.
 */
export function noticeTail(state: GateState, now: number): string {
  const due = outstanding(state, now);
  const open = bypassActive(state, now) ? ` (bypass open until ${clockLabel(Date.parse(state.bypass.until!))})` : "";
  const locking = new Set(due.map((r) => r.slot));
  const isMoved = (r: { label: string }) => r.label.includes(": moved to ");
  const later = dueToday(state, now)
    .filter((r) => !locking.has(r.slot))
    .sort((a, b) => Number(isMoved(b)) - Number(isMoved(a)));
  const parts: string[] = [];
  if (due.length) parts.push(`still due: ${due.map((r) => r.label).join(", ")}${open}`);
  if (later.length) parts.push(`later: ${later.map((r) => r.label).join(", ")}`);
  return parts.length ? parts.join("; ") : "nothing outstanding";
}

// ---- Restricted item asks ----

function newestAskText(request: ResponsesRequest, newest: number): string {
  if (!Array.isArray(request.input)) return "";
  const one = classifyTurn({ ...request, input: [request.input[newest]] }, loadState().extraGatedTriggers);
  return one.type === "human" ? one.own : "";
}
function holdAskBatch(request: ResponsesRequest, newest: number, origin: GateOrigin, state: GateState, now: number): void {
  if (!Array.isArray(request.input)) return;
  const keys = messageKeys(request.input);
  let start = newest;
  while (start > 0 && ["user", "developer", "system"].includes(request.input[start - 1]?.role ?? "")) start--;
  for (let i = start; i < request.input.length; i++) {
    const item = request.input[i];
    if (item?.role !== "user") continue;
    const parts = partsOf(item);
    const raw = parts.map(p => p.text ?? "").join("\n");
    if (/^\s*<(?:environment_context|INSTRUCTIONS|permissions instructions)>/.test(raw)) continue;
    const one = classifyTurn({ ...request, input: [item] }, state.extraGatedTriggers);
    const attachmentCount = parts.filter(p => {
      if (p.type !== "input_image" || typeof p.image_url !== "string") return false;
      const decoded = decodeDataUrl(p.image_url);
      return !decoded || !state.images.some(r => r.sha256 === sha256(decoded.bytes) && isWithheld(r));
    }).length;
    const held = { thread: request.prompt_cache_key ?? "", machine: origin.machine, key: keys.get(i) ?? "", at: new Date(now).toISOString() };
    holdMessage(statePath(), { ...held, text: one.type === "human" ? one.own : BATCHED_NOTE, attachments: attachmentCount }, true);
    // A separate pointer survives replacing the ASK fallback with its saved receipt.
    if (one.type === "human" && one.own !== one.text)
      holdMessage(statePath(), { ...held, key: `${held.key}/report`, text: BATCHED_NOTE, attachments: 0 }, true);
  }
}
export type AskOperationReply = { status: number; body: any };
/** Administrative state operations stay at the authority, even for a follower executor. */
export async function askOperation(operation: string, body: any = {}, machine = "forge"): Promise<AskOperationReply> {
  if (operation === "index") {
    const proof = await askOperation("index-proof", body);
    if (proof.status !== 200) return proof;
    registerAskDenial(statePath(), proof.body.entry);
    return { status: 200, body: { ok: true } };
  }
  const remote = remoteGate();
  if (remote) {
    try {
      const reply = await fetch(`${remote}/hygiene/asks/v1/${operation}${operation === "jobs" ? `?machine=${encodeURIComponent(machine)}` : ""}`, { method: ["jobs", "pending", "capability"].includes(operation) ? "GET" : "POST", headers: { "content-type": "application/json", ...(process.env.PROXY_API_KEY ? { authorization: `Bearer ${process.env.PROXY_API_KEY}` } : {}) }, ...(["jobs", "pending", "capability"].includes(operation) ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000), redirect: "error" });
      return { status: reply.status, body: await reply.json() };
    } catch { return { status: 503, body: { error: "Item ask authority unavailable; pending a ruling. Still locked." } }; }
  }
  return serialized(async () => {
    const state = structuredClone(loadState());
    const before = JSON.stringify(state);
    const now = deps.now();
    reconcileAsks(state, now);
    let result: AskOperationReply = { status: 404, body: { error: "Unknown item ask operation" } };
    const ok = (value: any): AskOperationReply => ({ status: 200, body: value });
    const deny = (message = "Item ask pending a ruling. Still locked."): AskOperationReply => ({ status: 409, body: { error: message } });
    if (operation === "capability") result = ok(askCapability(now));
    else if (operation === "jobs") result = ok(askJobs(state, now, machine));
    else if (operation === "pending") result = ok({ version: 1, pending: (state.asks ?? []).filter(askPending).map(a => ({ askId: a.id, slot: a.slot, state: a.state, generation: a.generation })) });
    else if (operation === "delivery" && ["delivered", "uncertain", "failed"].includes(body.result)) result = deliveryResult(state, body.deliveryId, body.result, now) ? ok({ ok: true }) : deny();
    else if (operation === "manual-rule") {
      const chat = typeof body.by === "string" && body.by.startsWith("chat:") ? body.by.slice(5) : "";
      const owner = todayThreadOwner(chat);
      const ask = state.asks?.find(a => a.id === body.id);
      if (owner !== ASK_OWNER) result = { status: 403, body: { error: "Only verified Bubble may rule on an item ask" } };
      else if (!ask) result = deny();
      else if (ask.state === "ruled") result = ask.outcome === body.verdict && ask.auditReason === body.reason?.trim() ? ok({ ok: true, receipt: ask.receipt }) : deny("Conflicting item ruling");
      else if (!askPending(ask)) result = deny(askReceipt(ask));
      else result = applyAskRuling(state, ask, body, now);
    }
    else if (operation === "index-proof") {
      const ask = state.asks?.find(a => a.deliveries.some(d => d.id === body.deliveryId));
      const delivery = ask?.deliveries.find(d => d.id === body.deliveryId);
      if (!ask || !delivery || !/^[a-f0-9-]{36}$/i.test(body.engineId ?? "")) result = deny();
      else result = ok({ entry: { deliveryId: delivery.id, askId: ask.id, slot: ask.slot, generation: delivery.generation, engineId: body.engineId } });
    }
    else if (operation === "reserve") { const value = reserveAsk(state, body, now); result = value ? ok(value) : deny(); }
    else if (operation === "authorize") {
      const value = authorizeAsk(state, body, now);
      result = value.binding ? ok({ version: 1, binding: value.binding, ask: value.ask, snapshot: recentAskStatus(state, value.ask!, now), promptSha256: askInstructions().sha256 }) : { status: 409, body: { error: value.error, recognitionNeeded: !value.ask } };
    } else if (operation === "finish" && ["provider", "binding", "budget", "bad-call", "interrupted"].includes(body.failure)) {
      const ask = finishAsk(state, body.deliveryId, body.failure, now);
      result = ask ? ok({ ok: true, receipt: askReceipt(ask) }) : deny();
    } else if (operation === "fence") {
      const ids = Array.isArray(body.deliveryIds) ? body.deliveryIds.filter((v: unknown) => typeof v === "string").slice(0, 20) : [];
      const matching = state.asks?.find(a => a.deliveries.some(d => ids.includes(d.id)));
      const active = state.asks?.find(a => a.deliveries.some(d => d.reservation?.binding?.engineId === body.engineId));
      if (matching) {
        const delivery = matching.deliveries.find(d => ids.includes(d.id))!;
        if (delivery.generation === matching.generation && askPending(matching) && !delivery.reservation?.binding && body.sideRequest !== true) finishAsk(state, delivery.id, "binding", now);
        result = ok({ matched: true, text: matching.receipt ?? `Ask ${matching.id} about ${matching.slot} is pending a ruling. Still locked.` });
      } else if (active) result = ok({ matched: true, text: active.receipt ?? "Item ask side request refused; pending a ruling. Still locked." });
      else result = ok({ matched: false });
    } else if (["status", "claim", "rule"].includes(operation)) {
      const ask = boundAsk(state, body.binding);
      const decided = operation === "rule" ? state.asks?.find(a => a.id === body.id && a.state === "ruled" && a.deliveries.some(d => JSON.stringify(d.reservation?.binding) === JSON.stringify(body.binding))) : undefined;
      if (decided && decided.outcome === body.verdict && decided.auditReason === body.reason?.trim()) result = ok({ ok: true, receipt: decided.receipt });
      else if (!ask) result = deny();
      else if (operation === "status") result = ok(recentAskStatus(state, ask, now));
      else if (operation === "claim") {
        const reservation = askDelivery(ask).reservation!;
        if (reservation.running || reservation.expiresAt <= now) result = deny(askReceipt(ask));
        else { reservation.running = true; result = ok({ binding: body.binding, ask, snapshot: recentAskStatus(state, ask, now) }); }
      } else result = applyAskRuling(state, ask, body, now);
    }
    if (JSON.stringify(state) !== before) saveState(state);
    for (const ask of state.asks ?? []) if (askPending(ask)) queueAskWake(statePath(), ask, ASK_OWNER);
    return result;
  });
}
function applyAskRuling(state: GateState, ask: ItemAsk, body: any, now: number): AskOperationReply {
  const verdict = body.verdict;
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!["excuse", "refuse"].includes(verdict) || !reason || reason.length > 300 || body.id !== ask.id) return { status: 422, body: { error: "An exact ask id, excuse/refuse and reason (1–300 characters) are required" } };
  if (askEligibility(state, ask.slot, now)) return { status: 409, body: { error: "Ask occurrence is no longer eligible" } };
  if (verdict === "excuse") {
    if (ask.slot.startsWith("penance/")) {
      const revision = reviseDebtInState(state, ask.slot.slice("penance/".length), { verdict: "justified", reason, skip: false }, now);
      if (revision.status !== 200) return revision;
    } else if (ask.slot.startsWith("gym/")) {
      const skipped = skipPlan(state.gym!, ask.slot.slice(4), { by: `chat:${ASK_OWNER}`, reason }, now);
      if (!skipped.ok) return { status: 409, body: { error: skipped.error } };
    } else {
      const skipped = skipItem(state, ask.slot, { by: `chat:${ASK_OWNER}`, reason }, now);
      if (!skipped.ok) return { status: 409, body: { error: skipped.error } };
    }
  }
  ask.state = "ruled"; ask.outcome = verdict; ask.decidedAt = new Date(now).toISOString(); ask.auditReason = reason;
  askDelivery(ask).completedAt = ask.decidedAt;
  const locks = outstanding(state, now).map(s => s.slot);
  ask.receipt = `Ask ${ask.id}: ${verdict === "excuse" ? "excused" : "refused"} ${ask.slot}. ${locks.length ? `Still locked: ${locks.join(", ")}.` : "Gate clear."}`;
  // Save the effect + canonical receipt before any release or response can be observed.
  saveState(state);
  release(state, now, "Bubble item ruling");
  return { status: 200, body: { ok: true, receipt: ask.receipt } };
}
function freshAskMarkers(request: ResponsesRequest): string[] {
  if (!Array.isArray(request.input)) return [];
  const ids: string[] = [];
  for (let i = request.input.length - 1; i >= 0; i--) {
    const item = request.input[i];
    if (item?.type === "compaction_trigger") continue;
    if (item?.role !== "user" && item?.role !== "developer" && item?.role !== "system") break;
    if (item.role !== "user") continue;
    for (const part of partsOf(item)) if (typeof part.text === "string") for (const m of part.text.matchAll(/\[hygiene-ask-delivery:([a-zA-Z0-9_-]{1,160})\]/g)) ids.push(m[1]);
  }
  return ids;
}
export async function fenceAskRequest(request: ResponsesRequest): Promise<string | null> {
  const deliveryIds = freshAskMarkers(request);
  const engineId = request.prompt_cache_key;
  let local;
  try { local = readAskIndex(statePath()).entries.find(e => deliveryIds.includes(e.deliveryId) || e.engineId === engineId); }
  catch { return "Item ask denial index unavailable; request refused."; }
  // The adapter registers every dedicated engine at every consumer before turn/start.
  // An unmarked, unregistered follower turn retains ordinary outage behavior.
  if (!deliveryIds.length && !local && remoteGate()) return null;
  if (!deliveryIds.length && !local && !remoteGate()) {
    try { if (!loadState().asks?.some(a => a.deliveries.some(d => d.reservation?.binding?.engineId === engineId))) return null; }
    catch { return null; } // Ordinary gate retains its existing outage behavior.
  }
  const sideRequest = isAskSideRequest(request);
  let result: AskOperationReply;
  try { result = await askOperation("fence", { deliveryIds, engineId, sideRequest }); }
  catch { result = { status: 503, body: {} }; }
  if (result.body?.matched) return result.body.text;
  if (local || (result.status >= 400 && deliveryIds.length)) {
    if (!sideRequest && local && deliveryIds.includes(local.deliveryId) && result.status >= 400) {
      try { noteAskIncomplete(statePath(), local.deliveryId); } catch { /* Still refuse when the observation cannot be saved. */ }
    }
    return "Item ask pending a ruling; authority unavailable. Still locked.";
  }
  return null;
}
async function flushAskObservations(): Promise<void> {
  try {
    for (const deliveryId of readAskIndex(statePath()).incomplete) {
      const result = await askOperation("fence", { deliveryIds: [deliveryId] });
      if (result.status === 200) forgetAskIncomplete(statePath(), deliveryId);
    }
  } catch { /* Keep observations durably for the next timer pass. */ }
}
