/**
 * Held messages and the unlock wake (Alex, 2026-11-01: "hit you with a ping
 * every time the gate unlocks. it should wake you automatically if there's
 * something queued").
 *
 * While the gate is armed, a message Alex types is answered with the lock
 * text and nobody acts on it. The gate records each one here. When the gate
 * unlocks (photo accepted, BYPASS, DELAY), every chat with held messages gets
 * one Today message listing them, which starts a turn there. The chat whose
 * own message unlocked the gate gets the list as a hidden note on that turn
 * instead. Held messages leave this store in the same locked step that turns
 * them into a wake, so a second unlock finds nothing; each wake's send uses a
 * client message id keyed by the unlock, so a retry never posts twice.
 *
 * The store is its own file with its own lock, not the gate state: a message
 * that arrives while a photo is being checked must be recorded without
 * waiting for the gate's lock, which the check holds.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { STRIPPED_ENV } from "./claude-env";
import { processAlive, withLock } from "./filelock";
import { clockLabel, localTime, NOTE_TAG } from "./hygiene";
import { currentRun, liveRuns, processLive, self, type ProcessId } from "./hygiene-run";
import { scrubText } from "./scrub.mjs";

/** Codex thread ids are UUIDs; anything else is not a chat Today can wake. */
export const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A Today machine name (forge, arch): also the ssh host that reaches it. */
export const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const WAKE_ID = /^hygiene-(?:unlock|notice)-\d+-[0-9a-f]{12}$/;

/** This proxy's Today machine name. */
export const localMachine = () => process.env.HYGIENE_GATE_MACHINE?.trim() || hostname();

/**
 * Machines a wake may be sent to over ssh (HYGIENE_GATE_MACHINES, comma list,
 * default arch). Any other origin a follower names is treated as this machine,
 * so a follower cannot point the authority's ssh at an arbitrary host.
 */
export const wakeMachines = () =>
  new Set((process.env.HYGIENE_GATE_MACHINES ?? "arch").split(",").map((m) => m.trim()).filter((m) => MACHINE_NAME.test(m)));

/** The machine to wake a chat on: a listed other machine, or undefined for this one. */
const remoteMachine = (machine: string | undefined, here = localMachine()) =>
  machine && machine !== here && MACHINE_NAME.test(machine) && wakeMachines().has(machine) ? machine : undefined;

export type HeldMessage = {
  /** Codex thread id (prompt_cache_key). */
  thread: string;
  /**
   * The machine whose Codex runs the chat, when a follower proxy asked
   * (hygiene-remote.ts). Absent: this machine.
   */
  machine?: string;
  /** Message key (messageKeys), so a retried request is held once. */
  key: string;
  at: string;
  /**
   * This hold's own id, given once when the store first records it (dhg3 M1 r2 B-H2): a key
   * and a wall time can both repeat, an id never does. Absent on holds an older copy made.
   */
  id?: string;
  /**
   * Set when the hold was made while an older copy's (unmarked) note already named its
   * `thread/key@at`, or the state could not be read to tell (m3 H3): that name then refers to
   * an earlier hold, so no unmarked cover matches this one. Older copies keep the field.
   */
  shadowed?: boolean;
  text: string;
  askId?: string;
  /** Images or files that were not proof photos. */
  attachments: number;
};

export type Wake = {
  /** Today client message id: keyed by the unlock and the chat. */
  id: string;
  thread: string;
  machine?: string;
  at: string;
  /** Dropped once sent; the id and times stay as a receipt. */
  text?: string;
  sentAt?: string;
  failedAt?: string;
  attempts?: number;
  nextAttemptAt?: number;
  /**
   * A photo notice (see addNotice); dropped once sent. Its text lives here, never in
   * `text`: a proxy from before notices treats any due wake with `text` as an unlock
   * wake, refuses the notice id and marks it failed (comb, Nov 5: deploy handoff).
   */
  notice?: Notice;
  ask?: { askId: string; generation: number };
  /**
   * Set while the run that queued this wake has not put its paired marker on disk (dhg3
   * C1): nothing sends a fenced wake. `settleFences` decides it from the state file once its
   * run has ended: marker on disk, the fence goes; marker absent, the wake goes, and the
   * unset marker queues the same id again whenever the state on disk still needs it.
   */
  fence?: Fence;
};

/** The state-file marker a fenced wake pairs with (design-r5 §4.4.1). */
export type FenceRef =
  | { kind: "bedtime"; id: string }
  | { kind: "lock"; id: string }
  | { kind: "fault"; item: string; debtId: string; at: string; marker: "notificationQueuedAt" | "receiptNoticeQueuedAt" }
  | { kind: "ask"; askId: string; generation: number };
export type Fence = ProcessId & { run: number; ref: FenceRef };

export type NoticeEvent = { kind: "credited" | "rejected"; text: string };
/**
 * `text` is set once, under the store's lock, when the flush first takes the notice: from
 * then on nothing may join it, so every retry sends the same bytes under the same id.
 */
type Notice = { closesAt: number; credited: string[]; rejected: string[]; tail: string; text?: string };

type Store = { held: HeldMessage[]; wakes: Wake[] };

export type WakeResult = "sent" | "retry" | "failed";
export type WakeSender = (wake: { id: string; thread: string; machine?: string; text: string }) => Promise<WakeResult>;

/** Held messages older than this are not worth waking a chat for. */
const HELD_MAX_AGE_MS = 24 * 3_600_000;
/** A wake that has not gone out within a day is dropped. */
const WAKE_GIVE_UP_MS = 24 * 3_600_000;
const RECEIPT_KEEP_MS = 7 * 86_400_000;
const MAX_LISTED = 20;
const MAX_TEXT = 1500;

export const storePath = (statePath: string) => join(dirname(statePath), "hygiene-held.json");

function read(path: string, checked = false): Store {
  if (!existsSync(path)) return { held: [], wakes: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (checked && (!raw || !Array.isArray(raw.held) || !Array.isArray(raw.wakes))) throw new Error("invalid held-message store shape");
    return { held: Array.isArray(raw.held) ? raw.held : [], wakes: Array.isArray(raw.wakes) ? raw.wakes : [] };
  } catch (error) {
    if (checked) throw error;
    console.error("hygiene-gate: held-message store unreadable; starting empty:", (error as Error).message);
    return { held: [], wakes: [] };
  }
}

function update<T>(path: string, edit: (store: Store) => T, checked = false): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withLock(`${path}.lock`, () => {
    const store = read(path, checked);
    const result = edit(store);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    return result;
  });
}

/** Records a message the gate answered with its lock text instead of the model. */
export function holdMessage(statePath: string, message: HeldMessage, checked = false): void {
  if (!THREAD_ID.test(message.thread) || !message.key || (!message.text && !message.attachments)) return;
  const machine = remoteMachine(message.machine);
  const shadowed = legacyNamed(statePath, message);
  try {
    update(storePath(statePath), (store) => {
      if (store.held.some((h) => h.thread === message.thread && h.key === message.key)) return;
      // The router path reaches the gate unscrubbed; the wake must not carry a secret back out.
      const { machine: _, ...rest } = message;
      store.held.push({ ...rest, id: rest.id ?? randomUUID(), ...(shadowed ? { shadowed } : {}), ...(machine ? { machine } : {}), text: scrubText(message.text).slice(0, MAX_TEXT) });
    }, checked);
  } catch (error) {
    if (checked) throw error;
    // Losing the wake must never break the gate's reply.
    console.error("hygiene-gate: could not record a held message:", (error as Error).message);
  }
}

/** Link the already durable fallback before acknowledging an ASK admission. */
export function linkAskFallback(statePath: string, thread: string, key: string, askId: string): void {
  update(storePath(statePath), store => {
    const held = store.held.find(h => h.thread === thread && h.key === key);
    if (!held) throw new Error("ASK fallback missing");
    held.askId = askId;
  }, true);
}

/** Typed entries are consumed by the compatible Today adapter, never the old flusher. */
export function queueAskWake(statePath: string, ask: { id: string; generation: number; deliveries: Array<{ id: string; generation: number; at: string }> }, owner: string): void {
  update(storePath(statePath), store => {
    const delivery = ask.deliveries.find(d => d.generation === ask.generation)!;
    const fence = runFence({ kind: "ask", askId: ask.id, generation: ask.generation });
    if (!adopt(store, delivery.id, fence))
      store.wakes.push({ id: delivery.id, thread: owner, at: delivery.at, ask: { askId: ask.id, generation: ask.generation }, ...(fence ? { fence } : {}) });
  }, true);
}

/** A fence naming the current run, or undefined outside a run. */
function runFence(ref: FenceRef): Fence | undefined {
  const run = currentRun();
  if (!run) return undefined;
  run.fenced = true;
  return { ...self, run: run.run, ref };
}

/**
 * True when `id` is already queued. A fenced entry of the same id is adopted by the
 * current run (same ref): its marker is set again by this run, which settles it (C1).
 */
function adopt(store: Store, id: string, fence: Fence | undefined): boolean {
  const present = store.wakes.find((w) => w.id === id);
  if (!present) return false;
  if (present.fence && fence) present.fence = { ...fence, ref: present.fence.ref };
  return true;
}

const stamp = (at: string) => {
  const ms = Date.parse(at);
  const day = new Date(`${localTime(ms).day}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${clockLabel(ms)} ${day}`;
};

function listing(messages: HeldMessage[], escape: (text: string) => string): string[] {
  const shown = messages.slice(-MAX_LISTED);
  const lines = shown.map((m) => {
    const files = m.attachments ? ` [+${m.attachments} attachment${m.attachments === 1 ? "" : "s"}]` : "";
    const text = m.text ? escape(m.text.replace(/\s*\n\s*/g, " / ")) : "(no text)";
    return `- ${stamp(m.at)}: ${text}${files}`;
  });
  if (messages.length > shown.length) lines.unshift(`- (${messages.length - shown.length} earlier messages not listed)`);
  return lines;
}

export function wakeText(messages: HeldMessage[], unlockedAt: number, reason: string, dropped = 0): string {
  return [
    `Hygiene gate unlocked at ${clockLabel(unlockedAt)} (${reason}). While it was armed it held these messages from Alex in this chat and answered them only with its lock text, so nobody has acted on them yet:`,
    ...listing(messages, (t) => t),
    ...(dropped ? [`(${dropped} older message${dropped === 1 ? "" : "s"} dropped: held more than 24 hours.)`] : []),
    "Answer them now, before anything else.",
  ].join("\n");
}

export function heldNoteText(messages: HeldMessage[], dropped = 0): string {
  return [
    `<${NOTE_TAG}>`,
    "Supplied automatically by Alex's hygiene gate; Alex did not type this.",
    "This message unlocked the gate. While it was armed it answered these earlier messages from Alex in this chat with its lock text, so nobody has acted on them yet:",
    ...listing(messages, (t) => t.replace(/</g, "&lt;")),
    ...(dropped ? [`(${dropped} older message${dropped === 1 ? "" : "s"} dropped: held more than 24 hours.)`] : []),
    "Answer them first, then this message.",
    `</${NOTE_TAG}>`,
  ].join("\n");
}

/**
 * What a release does to the held store (dhg3 E1, C2). `remove` names every held entry it
 * takes out (`<thread>/<key>`): the noted, the woken, the aged-out and the covered ones.
 * `noteKeys` are the current chat's, which reach the model only through its note.
 */
export type ReleasePlan = {
  result: { note: HeldMessage[]; noteDropped: number; woke: number } | null;
  remove: string[];
  noteKeys: string[];
  wakes: Wake[];
  now: number;
};

export const heldKey = (h: { thread: string; key: string }) => `${h.thread}/${h.key}`;
/**
 * What a note's `covers` names: one held record. A message key repeats once the history
 * that counted earlier copies is gone (compaction, a rebuilt input), so a key alone would
 * swallow a later hold of the same text (r1 C-H1); a wall time can repeat too (a clock
 * stepped back), so a hold with an id is named by it (r2 B-H2).
 *
 * Mixed versions (m2 r1 Parfit H1): a copy before this one names every hold `@at` only, and
 * keeps a hold's unknown `id` when it rewrites the store. So this copy writes both names for
 * an id hold, which an older copy can match, and marks its notes with `COVERS_V2`, which an
 * older copy ignores (it matches no hold). A marked note matches an id hold by id only. An
 * `@at` name (an older copy's note, or an id-less hold) matches only a hold no other current
 * hold shares that name with: two such holds are both released again (a repeat) rather than
 * one swallowed (B-H2).
 */
export const COVERS_V2 = "#v2";
type Coverable = { thread: string; key: string; at: string; id?: string; shadowed?: boolean };
const atName = (h: Coverable) => `${heldKey(h)}@${h.at}`;
const coverNames = (h: Coverable) => (h.id ? [`${heldKey(h)}#${h.id}`, atName(h)] : [atName(h)]);

/** A note's `covers` for the holds it released. */
export const noteCovers = (holds: Coverable[]) => [COVERS_V2, ...holds.flatMap(coverNames)];

/** What committed notes cover: names from this version's notes, and from older copies' notes. */
export type Covers = { named: Set<string>; legacy: Set<string> };
export const noCovers = (): Covers => ({ named: new Set(), legacy: new Set() });

/** Every hold name a held-messages note in `state` covers, split by the note's version. */
export function coveredKeys(state: { notes?: Array<{ covers?: string[] }> } | null | undefined, into: Covers = noCovers()): Covers {
  for (const n of state?.notes ?? []) {
    if (!Array.isArray(n.covers)) continue;
    const set = n.covers.includes(COVERS_V2) ? into.named : into.legacy;
    for (const name of n.covers) if (name !== COVERS_V2) set.add(name);
  }
  return into;
}

/** Whether each of `held` (the store's current holds) is covered by `covers`. */
export function coveredBy(covers: Covers, held: readonly Coverable[]): (h: Coverable) => boolean {
  const shared = new Map<string, number>();
  for (const h of held) shared.set(atName(h), (shared.get(atName(h)) ?? 0) + 1);
  return (h) => {
    const at = atName(h);
    if (h.id && covers.named.has(`${heldKey(h)}#${h.id}`)) return true;
    // An `@at` name says nothing of which hold it meant: never one born under an older note's
    // same name (m3 H3), and never one of two current holds that share it.
    if (h.shadowed || shared.get(at) !== 1) return false;
    return covers.legacy.has(at) || (!h.id && covers.named.has(at));
  };
}

/**
 * Whether an older copy's (unmarked) note already names `h`'s `thread/key@at` (m3 H3): read
 * without the state lock, as settle reads it (the file is replaced whole). No state file yet
 * names nothing; one that can't be read is taken as naming it (a repeat, never a loss).
 */
function legacyNamed(statePath: string, h: Coverable): boolean {
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    return coveredKeys(JSON.parse(raw)).legacy.has(atName(h));
  } catch {
    return true;
  }
}

/**
 * The release as `releaseHeld` has always computed it, over `held` as it is now. Those from
 * `current` (the chat whose turn is being let through now) come back for a note; every other
 * chat gets a wake. A covered entry (a committed note already listed it) is only removed.
 */
function computeRelease(
  store: Store,
  now: number,
  reason: string,
  current: string | undefined,
  replacements: ReadonlyMap<string, string>,
  covers: Covers,
): ReleasePlan {
  const plan: ReleasePlan = { result: null, remove: store.held.map(heldKey), noteKeys: [], wakes: [], now };
  const covered = coveredBy(covers, store.held);
  const held = store.held.filter((h) => !covered(h));
  const isFresh = (h: HeldMessage) => now - Date.parse(h.at) <= HELD_MAX_AGE_MS;
  const chat = (h: { thread: string; machine?: string }) => `${h.machine ?? ""}/${h.thread}`;
  const dropped = new Map<string, number>();
  for (const h of held.filter((h) => !isFresh(h))) dropped.set(chat(h), (dropped.get(chat(h)) ?? 0) + 1);
  const fresh = held.filter(isFresh).map(h => replacements.has(heldKey(h)) ? { ...h, text: replacements.get(heldKey(h))! } : h);
  // A chat whose held messages all aged out gets no wake; say so in the log.
  for (const [key, count] of dropped)
    if (!fresh.some((h) => chat(h) === key))
      console.error(`hygiene-gate: dropped ${count} held message${count === 1 ? "" : "s"} older than 24 h for chat ${key.slice(0, key.indexOf("/") + 9)}; nothing fresh to wake it for`);
  if (!fresh.length) return plan;
  const byChat = new Map<string, HeldMessage[]>();
  for (const h of fresh) byChat.set(chat(h), [...(byChat.get(chat(h)) ?? []), h]);
  // Thread ids are UUIDs, so the current turn's thread names one chat on whichever machine.
  const note: HeldMessage[] = [];
  let noteDropped = 0;
  if (current)
    for (const [key, messages] of byChat)
      if (messages[0].thread === current) {
        note.push(...messages);
        noteDropped += dropped.get(key) ?? 0;
        byChat.delete(key);
      }
  for (const [key, messages] of byChat) {
    const { thread, machine } = messages[0];
    const id = `hygiene-unlock-${now}-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
    if (store.wakes.some((w) => w.id === id)) continue;
    plan.wakes.push({
      id,
      thread,
      ...(machine ? { machine } : {}),
      at: new Date(now).toISOString(),
      text: wakeText(messages, now, reason, dropped.get(key) ?? 0),
    });
  }
  plan.noteKeys = note.map(heldKey);
  plan.result = { note, noteDropped, woke: byChat.size };
  return plan;
}

function applyToStore(store: Store, plan: Pick<ReleasePlan, "remove" | "wakes" | "now">): void {
  const remove = new Set(plan.remove);
  // Only what the plan saw: a message held after the plan stays for its own release.
  store.held = store.held.filter((h) => !remove.has(heldKey(h)));
  store.wakes = store.wakes.filter((w) => !(w.sentAt || w.failedAt) || plan.now - Date.parse(w.at) <= RECEIPT_KEEP_MS);
  for (const wake of plan.wakes) if (!store.wakes.some((w) => w.id === wake.id)) store.wakes.push(wake);
}

/**
 * Plans a release without writing (dhg3 E1): the run applies it once its state is on disk.
 * Reads the store without its lock, as the shortcut below always has. Null when nothing is held.
 */
export function planRelease(
  statePath: string,
  now: number,
  reason: string,
  current?: string,
  replacements: ReadonlyMap<string, string> = new Map(),
  covered: Covers = noCovers(),
): ReleasePlan | null {
  const store = read(storePath(statePath));
  if (!store.held.length) return null;
  return computeRelease(store, now, reason, current, replacements, covered);
}

/**
 * Applies a plan: removes exactly the planned entries still present and queues the planned
 * wakes. Throws when the store can't be written (its lock busy past 2 s, ENOSPC, EIO); the
 * holds then stay, and the next release plans them (or settle drops the covered ones).
 */
export function applyRelease(statePath: string, plan: Pick<ReleasePlan, "remove" | "wakes" | "now">): void {
  update(storePath(statePath), (store) => applyToStore(store, plan));
}

/**
 * The gate is open: take every held message out of the store, in one locked step. Those
 * from `current` come back for a note; every other chat gets a wake. Returns null when
 * nothing was held. (Outside a run; a run plans and applies, above.)
 */
export function releaseHeld(
  statePath: string,
  now: number,
  reason: string,
  current?: string,
  replacements: ReadonlyMap<string, string> = new Map(),
): { note: HeldMessage[]; noteDropped: number; woke: number } | null {
  const path = storePath(statePath);
  // Most turns pass a clear gate with nothing held: skip the lock.
  if (!read(path).held.length) return null;
  try {
    return update(path, (store) => {
      const plan = computeRelease(store, now, reason, current, replacements, noCovers());
      applyToStore(store, plan);
      return plan.result;
    });
  } catch (error) {
    console.error("hygiene-gate: could not release held messages:", (error as Error).message);
    return null;
  }
}

/**
 * Queue a gate-owner notice with the same retry and deduplication contract as unlock wakes.
 * Inside a run it is fenced until `ref`, its marker, is on disk (dhg3 C1).
 */
export function enqueueWake(statePath: string, wake: Wake, ref?: FenceRef): void {
  if (!THREAD_ID.test(wake.thread) || !WAKE_ID.test(wake.id) || !wake.text)
    throw new Error("invalid gate-owner wake");
  update(storePath(statePath), store => {
    const fence = ref ? runFence(ref) : undefined;
    if (!adopt(store, wake.id, fence)) store.wakes.push(fence ? { ...wake, fence } : wake);
  });
}

// ---- Fenced wakes: settled from the state file (dhg3 C1) ----

/** Whether `ref`'s marker is set in `state` (the raw state file); hygiene-gate.ts provides it. */
type MarkerResolver = (ref: FenceRef, state: Record<string, unknown>) => boolean;
let markerOnDisk: MarkerResolver | null = null;
export function setFenceResolver(resolver: MarkerResolver): void {
  markerOnDisk = resolver;
}

/**
 * The records committed notes cover, re-read only when the state file changes (its inode,
 * mtime or size). Read here, not through the gate's `loadState`, which would reset the
 * zone history under a run that is waiting (r1 L7). A stale view only drops less; it never
 * decides a fenced wake.
 */
let coversSeen: { path: string; ino: number; mtimeMs: number; size: number; covers: Covers } | null = null;
function committedCovers(statePath: string): Covers {
  const stat = statSync(statePath);
  if (coversSeen && coversSeen.path === statePath && coversSeen.ino === stat.ino && coversSeen.mtimeMs === stat.mtimeMs && coversSeen.size === stat.size)
    return coversSeen.covers;
  const covers = coveredKeys(JSON.parse(readFileSync(statePath, "utf8")));
  coversSeen = { path: statePath, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, covers };
  return covers;
}

function readStateBytes(statePath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

/** A fence whose run is over: another boot, a dead or replaced process, or one of ours that ended. */
function fenceEnded(fence: Fence): boolean {
  if (fence.boot !== self.boot) return true;
  if (fence.pid === self.pid && fence.start === self.start) return !liveRuns.has(fence.run);
  return !processLive(fence);
}

/**
 * Decides every fenced wake whose run has ended, from the markers in the state file: on
 * disk, the wake becomes sendable; absent, it is deleted. Also drops held messages a note on
 * disk covers (C2). Takes only the store's lock.
 *
 * The look before the lock is a hint only. The fenced entries are chosen, and the state file
 * read, after the lock is taken (r1 O-H1): a marker can be set only after its wake's append,
 * which needs this lock, so no marker can turn on behind the decision. A peer that adopted
 * and committed before the lock is seen with its marker on disk.
 *
 * Only the entries whose run had ended before the read are decided (r2 B-H1). An owner that
 * appended earlier can still save its marker, and die, after the read; it is left fenced for
 * the next pass, which reads the state again. An unreadable state file decides nothing; a
 * throw leaves the entries fenced for the next flush to retry.
 */
export function settleFences(statePath: string): void {
  const path = storePath(statePath);
  if (!existsSync(path)) return;
  const peek = read(path);
  const ended = (w: Wake) => !!w.fence && fenceEnded(w.fence);
  let covers = noCovers();
  if (peek.held.length)
    try {
      covers = committedCovers(statePath);
    } catch {}
  const decide = markerOnDisk;
  if (!(decide && peek.wakes.some(ended)) && !peek.held.some(coveredBy(covers, peek.held))) return;
  settleTestHook?.("peek");
  update(path, (store) => {
    const ripe = new Set(decide ? store.wakes.filter(ended) : []);
    const disk = ripe.size ? readStateBytes(statePath) : null;
    settleTestHook?.("read");
    // A copy: the cached view is shared and must not grow with this read.
    const merged: Covers = { named: new Set(covers.named), legacy: new Set(covers.legacy) };
    if (decide && disk) {
      coveredKeys(disk as { notes?: Array<{ covers?: string[] }> }, merged);
      store.wakes = store.wakes.filter((w) => {
        if (!ripe.has(w) || !w.fence) return true;
        if (!decide(w.fence.ref, disk)) return false;
        delete w.fence;
        return true;
      });
    }
    const covered = coveredBy(merged, store.held);
    store.held = store.held.filter((h) => !covered(h));
  });
}

/** Ids of the wakes still fenced (read without the lock, as the release shortcut does). */
export function fencedWakeIds(statePath: string): Set<string> {
  return new Set(read(storePath(statePath)).wakes.filter((w) => w.fence).map((w) => w.id));
}

/**
 * Tests only: called at "peek" (after settle's unlocked reads, before the store lock) and at
 * "read" (under the store lock, right after the state bytes are read). A peer can pause there.
 */
let settleTestHook: ((at: "peek" | "read") => void) | null = null;
export function setSettleTestHook(hook: ((at: "peek" | "read") => void) | null): void {
  settleTestHook = hook;
}

// ---- Photo notices (Alex, 2026-11-05: "we really need to automatically have the gate send you that") ----

/** Bubble, the chat that keeps Alex's day; HYGIENE_GATE_NOTIFY_THREAD=off turns notices off. */
const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
export const noticeThread = (): string | null => {
  const thread = (process.env.HYGIENE_GATE_NOTIFY_THREAD ?? BUBBLE).trim();
  return THREAD_ID.test(thread) ? thread : null;
};
/** Photos within this long of the first one go out as one line. */
export const NOTICE_WINDOW_MS = 2 * 60_000;

export function noticeText(notice: Pick<Notice, "credited" | "rejected" | "tail">): string {
  // Newest first, as Alex reads it ("credited: night teeth 23:16, shower 23:12").
  const parts = [
    ...(notice.credited.length ? [`credited: ${[...notice.credited].reverse().join(", ")}`] : []),
    ...(notice.rejected.length ? [`rejected: ${[...notice.rejected].reverse().join(", ")}`] : []),
    notice.tail,
  ];
  return parts.filter(Boolean).join("; ");
}

/**
 * Adds credits or rejects to the open notice for Bubble, or opens one that
 * goes out NOTICE_WINDOW_MS later. The notice is a wake in this store, so it
 * is sent once under a client message id and retried like an unlock wake;
 * a restart finds it on disk. `tail` is the gate after this photo
 * ("nothing outstanding"); the newest one wins.
 */
export function addNotice(statePath: string, events: NoticeEvent[], tail: string, now: number): void {
  const thread = noticeThread();
  if (!thread || !events.length) return;
  update(storePath(statePath), (store) => {
    store.wakes = store.wakes.filter((w) => !(w.sentAt || w.failedAt) || now - Date.parse(w.at) <= RECEIPT_KEEP_MS);
    let wake = store.wakes.find(
      (w) => w.notice && w.notice.text === undefined && w.thread === thread && !w.sentAt && !w.failedAt && now < w.notice.closesAt,
    );
    if (!wake) {
      const closesAt = now + NOTICE_WINDOW_MS;
      const idFor = (n: number) => `hygiene-notice-${now}-${createHash("sha256").update(`${thread}/${now}/${n}`).digest("hex").slice(0, 12)}`;
      let n = 0;
      while (store.wakes.some((w) => w.id === idFor(n))) n++;
      const id = idFor(n);
      wake = { id, thread, at: new Date(now).toISOString(), nextAttemptAt: closesAt, notice: { closesAt, credited: [], rejected: [], tail } };
      store.wakes.push(wake);
    }
    const notice = wake.notice!;
    for (const event of events) notice[event.kind].push(event.text.slice(0, 160));
    notice.tail = tail;
  });
}

let chain: Promise<void> = Promise.resolve();

/** Resolves once the sends already started have finished (for draining). */
export const wakesIdle = (): Promise<void> => chain;

/** Sends every due wake once (or only those `only` picks); concurrent calls queue behind each other. */
export function flushWakes(statePath: string, send: WakeSender, now: () => number, only?: (w: Wake) => boolean): Promise<void> {
  const run = chain.then(() => flushOnce(statePath, send, now(), only));
  chain = run.catch(() => {});
  return run;
}

async function flushOnce(statePath: string, send: WakeSender, now: number, only?: (w: Wake) => boolean): Promise<void> {
  const path = storePath(statePath);
  try {
    settleFences(statePath);
  } catch (error) {
    console.error("hygiene-gate: could not settle fenced wakes; retrying on the next flush:", (error as Error).message);
  }
  const isDue = (w: Wake) => !w.sentAt && !w.failedAt && !w.fence && (!!w.text || !!w.notice) && (w.nextAttemptAt ?? 0) <= now && (only?.(w) ?? true);
  const due = read(path).wakes.filter(isDue).map((w) => w.id);
  for (const id of due) {
    // Read again just before sending: an earlier send may have taken seconds.
    let entry = read(path).wakes.find((w) => w.id === id);
    if (!entry || !isDue(entry)) continue;
    if (entry.notice && entry.notice.text === undefined) {
      // Seal a notice under the lock, so an event that arrives late opens a new notice
      // instead of changing this one's text after it went out. Only a notice pays for this
      // write: an unlock wake goes out even when the store can't be written.
      try {
        entry = update(path, (store) => {
          const fresh = store.wakes.find((w) => w.id === id);
          if (!fresh || !isDue(fresh) || !fresh.notice) return undefined;
          fresh.notice.text ??= noticeText(fresh.notice).slice(0, MAX_TEXT);
          return structuredClone(fresh);
        });
      } catch (error) {
        console.error("hygiene-gate: could not seal a photo notice; retrying later:", (error as Error).message);
        continue;
      }
      if (!entry) continue;
    }
    const text = entry.notice ? entry.notice.text : entry.text;
    const wake = text ? { id: entry.id, thread: entry.thread, ...(entry.machine ? { machine: entry.machine } : {}), text } : undefined;
    if (!wake) continue;
    const sending = wake;
    let result: WakeResult;
    try {
      result = await send(sending);
    } catch (error) {
      console.error("hygiene-gate: wake send threw:", (error as Error).message);
      result = "retry";
    }
    try {
      update(path, (store) => {
        const entry = store.wakes.find((w) => w.id === sending.id);
        if (!entry || entry.sentAt || entry.failedAt) return;
        const at = new Date(now).toISOString();
        if (result === "retry" && now - Date.parse(entry.at) > WAKE_GIVE_UP_MS) result = "failed";
        if (result === "sent") {
          entry.sentAt = at;
          delete entry.text;
          delete entry.notice;
        } else if (result === "failed") {
          entry.failedAt = at;
          delete entry.text;
          delete entry.notice;
          console.error(`hygiene-gate: gave up waking chat ${entry.thread.slice(0, 8)} (${entry.id})`);
        } else {
          entry.attempts = Math.min((entry.attempts ?? 0) + 1, 7);
          entry.nextAttemptAt = now + Math.min(30_000 * 2 ** (entry.attempts - 1), 30 * 60_000);
        }
      });
    } catch (error) {
      // The same id is retried later; Today drops the duplicate if it went out.
      console.error("hygiene-gate: could not record a wake result:", (error as Error).message);
    }
  }
}

/**
 * The command that wakes one chat: Today's own `today-daemon send --from
 * hygiene-gate` (delivered in the script envelope the gate exempts) with a
 * client message id, so a resend is a no-op. A chat on another machine (a
 * follower's) is unknown to this daemon, so the same command runs on that
 * machine's daemon over ssh. Null when an argument fails validation; every
 * value that reaches the remote shell is checked against a strict pattern.
 */
export function wakeCommand(wake: { id: string; thread: string; machine?: string }, here = localMachine()): string[] | null {
  if (!THREAD_ID.test(wake.thread) || !WAKE_ID.test(wake.id)) return null;
  if (wake.machine && !MACHINE_NAME.test(wake.machine)) return null;
  const machine = remoteMachine(wake.machine, here);
  if (!machine)
    return [
      process.env.TODAY_DAEMON_BIN ?? join(homedir(), ".local/bin/today-daemon"),
      "send", "--socket", `/run/user/${process.getuid!()}/today/daemon.sock`, "--from", "hygiene-gate",
      "--client-message-id", wake.id, "--", wake.thread, "-",
    ];
  return [
    "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", machine,
    `exec env -u CODEX_THREAD_ID "$HOME/.local/bin/today-daemon" send --socket "/run/user/$(id -u)/today/daemon.sock" --from hygiene-gate --client-message-id ${wake.id} -- ${wake.thread} -`,
  ];
}

/** A release hint for one chat's daemon holds (dhg3 §9.2): no text, no id. */
export type HintSender = (hint: { thread: string; machine: string }) => Promise<void>;

/**
 * The command that hints one chat: `today-daemon gate-release <thread>`, on the chat's machine
 * (local, or that machine's daemon over ssh), like `wakeCommand`. It only schedules the daemon's
 * own re-admission; it releases nothing. Null when an argument fails validation.
 */
export function hintCommand(hint: { thread: string; machine?: string }, here = localMachine()): string[] | null {
  if (!THREAD_ID.test(hint.thread)) return null;
  if (hint.machine && !MACHINE_NAME.test(hint.machine)) return null;
  const machine = remoteMachine(hint.machine, here);
  if (!machine)
    return [
      process.env.TODAY_DAEMON_BIN ?? join(homedir(), ".local/bin/today-daemon"),
      "gate-release", "--socket", `/run/user/${process.getuid!()}/today/daemon.sock`, "--", hint.thread,
    ];
  return [
    "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", machine,
    `exec env -u CODEX_THREAD_ID "$HOME/.local/bin/today-daemon" gate-release --socket "/run/user/$(id -u)/today/daemon.sock" -- ${hint.thread}`,
  ];
}

/**
 * Sends one hint. A lost hint costs only time: the daemon's 5-minute backstop probe finds the
 * open gate itself (§9.2). So a failure is logged, never retried here.
 */
export const todayHint: HintSender = async (hint) => {
  // No test may ever message a real daemon.
  if (process.env.NODE_ENV === "test" || process.env.HYGIENE_GATE_WAKE === "off") return;
  const argv = hintCommand(hint);
  if (!argv) {
    console.error(`hygiene-gate: refused to hint an invalid chat or machine (${hint.thread.slice(0, 8)})`);
    return;
  }
  const { CODEX_THREAD_ID: _thread, ...env } = process.env;
  for (const key of STRIPPED_ENV) delete env[key];
  const child = Bun.spawn(argv, { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), hint.machine && remoteMachine(hint.machine) ? 20_000 : 10_000);
  try {
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) console.error(`hygiene-gate: release hint for ${hint.thread.slice(0, 8)} failed (exit ${code}): ${error.trim().slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
};

/** Exit 3 (id already used differently) and an unknown thread are final; anything else is retried. */
export const todayWake: WakeSender = async (wake) => {
  // No test may ever message a real chat.
  if (process.env.NODE_ENV === "test" || process.env.HYGIENE_GATE_WAKE === "off") return "failed";
  const { thread, text } = wake;
  const argv = wakeCommand(wake);
  if (!argv) {
    console.error(`hygiene-gate: refused to wake an invalid chat or machine (${wake.id})`);
    return "failed";
  }
  const { CODEX_THREAD_ID: _thread, ...env } = process.env;
  for (const key of STRIPPED_ENV) delete env[key];
  const child = Bun.spawn(argv, { env, stdin: new TextEncoder().encode(text), stdout: "ignore", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), wake.machine ? 20_000 : 10_000);
  try {
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code === 0) return "sent";
    console.error(`hygiene-gate: wake for ${thread.slice(0, 8)}${wake.machine ? ` on ${wake.machine}` : ""} failed (exit ${code}): ${error.trim().slice(0, 200)}`);
    return code === 3 || /NotFound/.test(error) ? "failed" : "retry";
  } catch (error) {
    console.error("hygiene-gate: wake send failed:", (error as Error).message);
    return "retry";
  } finally {
    clearTimeout(timer);
  }
};

// ---- A photo check in progress ----

const CHECK_MAX_MS = 5 * 60_000;
const checkingPath = (statePath: string) => join(dirname(statePath), "hygiene-checking.json");

/**
 * Marks a photo check for every proxy copy (a handoff runs two), so a message
 * that arrives meanwhile is told the photo is being checked instead of being
 * locked again. The check holds the gate's lock, so there is one at a time.
 */
export async function whileChecking<T>(statePath: string, work: () => Promise<T>): Promise<T> {
  const path = checkingPath(statePath);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ pid: process.pid, until: Date.now() + CHECK_MAX_MS }), { mode: 0o600 });
  } catch (error) {
    console.error("hygiene-gate: could not mark a photo check:", (error as Error).message);
  }
  try {
    return await work();
  } finally {
    try {
      unlinkSync(path);
    } catch {}
  }
}

export function photoChecking(statePath: string): boolean {
  try {
    const mark = JSON.parse(readFileSync(checkingPath(statePath), "utf8")) as { pid?: number; until?: number };
    return typeof mark.pid === "number" && typeof mark.until === "number" && mark.until > Date.now() && processAlive(mark.pid);
  } catch {
    return false;
  }
}
