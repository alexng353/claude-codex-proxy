/**
 * Release permits and the hold marker (dhg3 design-r5 §4.3), the part a save needs.
 *
 * A permit lets one agy prompt reach agy's input while the gate authority vouched, at
 * grant time, that it may: G = 20 s from its grant on the boot clock, whether or not it is
 * ever committed. While one is open, a gate save that would make it wrong waits (staged
 * by hygiene-gate.ts) until the permits it conflicts with have closed.
 *
 * The file and its lock live beside the state file, so both proxy copies of a handoff see
 * them. Every section under the permit lock is synchronous (no await between lock and
 * unlock). Lock order: the state lock, then this one.
 *
 * M1 shipped the reader, the open test and the marker a waiting save sets. M2 adds what the
 * permit route (hygiene-gate.ts `permitRequest`) needs: grants, commit and abort, pruning
 * (E4), and the registered copies (E5). Nothing calls the route before M7.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryLock, unlock } from "./filelock";
import { monoMs, processLive, self, type ProcessId } from "./hygiene-run";

export const PERMIT_MS = 20_000;
/** A marker with no heartbeat for this long, or older than the cap, is dead (§4.3). */
export const MARKER_STALE_MS = 15_000;
export const MARKER_CAP_MS = 600_000;

export type Permit = {
  id: string;
  kind: "release" | "lookup";
  thread?: string;
  /** Image hashes the prompt carries: a save that withholds one of them conflicts (W3). */
  shas: string[];
  members?: string[];
  boot: string;
  grantedAtMono: number;
  grantedAtWall: number;
  by: ProcessId;
  closed?: boolean;
};
export type HoldMarker = ProcessId & { id: string; sinceMono: number; heartbeatMono: number; phase: "holding" | "draining"; holderIdle: boolean };
export type PermitCopy = ProcessId & { sinceMono: number; heartbeatMono: number };
export type PermitFile = { v: 2; permits: Permit[]; hold: HoldMarker | null; copies: PermitCopy[] };

export const permitsPath = (statePath: string) => join(dirname(statePath), "hygiene-permits.json");
export const permitLockPath = (statePath: string) => join(dirname(statePath), "hygiene-permits.lock");

const empty = (): PermitFile => ({ v: 2, permits: [], hold: null, copies: [] });

/** Test-only: runs before each permit-file read (a slow read in m3 H2's rows). */
let permitReadHook: (() => void) | null = null;
export const testOnlyPermitReadHook = (hook: (() => void) | null): void => {
  permitReadHook = hook;
};

/**
 * The permit file; empty when absent. An unparseable file throws, so a save cannot rename
 * past a permit it failed to read. A file of another version (a later milestone's, left by
 * a rollback) is logged and read as empty: M1 grants no permits, and treating it as one that
 * never closes would wedge every save (r1 L3).
 */
export function readPermits(statePath: string): PermitFile {
  permitReadHook?.();
  const path = permitsPath(statePath);
  if (!existsSync(path)) return empty();
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PermitFile>;
  if (!raw || typeof raw !== "object") throw new Error(`unreadable permit file ${path}`);
  if (raw.v !== 2) {
    console.error(`hygiene-permits: ${path} has version ${String(raw.v)}, not 2; read as no permits`);
    return empty();
  }
  return { v: 2, permits: raw.permits ?? [], hold: raw.hold ?? null, copies: raw.copies ?? [] };
}

export function writePermits(statePath: string, file: PermitFile): void {
  const path = permitsPath(statePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/**
 * Milliseconds `permit` stays open from `mono` on this boot; 0 when closed. A permit from
 * an earlier boot was granted at least the current uptime ago, so it is open only while the
 * uptime is under G (E4).
 */
export function remainingMs(permit: Permit, mono = monoMs()): number {
  if (permit.closed) return 0;
  if (permit.boot !== self.boot) return Math.max(0, PERMIT_MS - mono);
  return Math.max(0, permit.grantedAtMono + PERMIT_MS - mono);
}

export const openPermits = (file: PermitFile, mono = monoMs()) => file.permits.filter((p) => remainingMs(p, mono) > 0);

export function markerLive(marker: HoldMarker | null, mono = monoMs()): marker is HoldMarker {
  if (!marker || !processLive(marker)) return false;
  return mono - marker.heartbeatMono < MARKER_STALE_MS && mono - marker.sinceMono < MARKER_CAP_MS;
}

export const ownMarker = (marker: HoldMarker | null) =>
  !!marker && marker.boot === self.boot && marker.pid === self.pid && marker.start === self.start;

/** A registered copy is live while its process is and its heartbeat is under 15 s old (§4.3). */
export const copyLive = (copy: PermitCopy, mono = monoMs()) => processLive(copy) && mono - copy.heartbeatMono < MARKER_STALE_MS;
const isSelf = (id: ProcessId) => id.boot === self.boot && id.pid === self.pid && id.start === self.start;

/**
 * Under the permit lock, before a write: drops closed and expired permits, dead copies and a
 * dead marker (logged). An earlier boot's permits stay until the uptime reaches G (E4): until
 * then one may still be open in real time. Returns whether the file changed.
 */
export function prune(file: PermitFile, mono = monoMs()): boolean {
  const before = JSON.stringify(file);
  file.permits = file.permits.filter((p) => remainingMs(p, mono) > 0);
  file.copies = file.copies.filter((c) => copyLive(c, mono));
  const hold = file.hold;
  if (hold && !markerLive(hold, mono)) {
    console.error(`hygiene-permits: removed a dead hold marker (pid ${(hold as HoldMarker).pid}, boot ${(hold as HoldMarker).boot.slice(0, 8)})`);
    file.hold = null;
  } else if (hold?.holderIdle && !file.copies.some((c) => !sameProcess(c, hold))) {
    // An idle holder keeps its marker only for registered copies (E5); the last one died
    // without unregistering, so nobody is left to clear it (r1 Parfit M1, Boole L1).
    console.error(`hygiene-permits: cleared an idle hold marker (pid ${hold.pid}): no live copy is registered`);
    file.hold = null;
  }
  return JSON.stringify(file) !== before;
}

const sameProcess = (a: ProcessId, b: ProcessId) => a.boot === b.boot && a.pid === b.pid && a.start === b.start;

/** Records a granted permit (§4.2 Q10). */
export function grantPermit(file: PermitFile, permit: Omit<Permit, "id" | "boot" | "grantedAtMono" | "grantedAtWall" | "by">, mono = monoMs()): Permit {
  const entry: Permit = { id: `${self.pid}-${mono}-${++markerSeq}`, ...permit, boot: self.boot, grantedAtMono: mono, grantedAtWall: Date.now(), by: { ...self } };
  file.permits.push(entry);
  return entry;
}

/** Commit or abort: the permit closes (§4.3). Only shortens a hold; false when unknown. */
export function closePermit(file: PermitFile, id: string): boolean {
  const permit = file.permits.find((p) => p.id === id);
  if (!permit) return false;
  permit.closed = true;
  return true;
}

/** This copy waits for the state lock: register it (once) so the marker outlives its queue (E5). */
export function registerCopy(file: PermitFile, mono = monoMs()): boolean {
  const mine = file.copies.find(isSelf);
  if (mine) {
    mine.heartbeatMono = mono;
    return true;
  }
  file.copies.push({ ...self, sinceMono: mono, heartbeatMono: mono });
  return true;
}

/** Another live copy than this one is registered (the marker must stay). */
export const otherCopyLive = (file: PermitFile, mono = monoMs()) => file.copies.some((c) => !isSelf(c) && copyLive(c, mono));

/**
 * This copy's queue is empty: unregister it, and clear the marker when that leaves no other
 * live copy and the holder is idle (or is this copy). Returns whether the file changed.
 */
export function unregisterCopy(file: PermitFile, mono = monoMs()): boolean {
  const before = file.copies.length;
  file.copies = file.copies.filter((c) => !isSelf(c));
  let changed = file.copies.length !== before;
  if (file.hold && !otherCopyLive(file, mono) && (ownMarker(file.hold) || file.hold.holderIdle)) {
    file.hold = null;
    changed = true;
  }
  return changed;
}

/** One non-blocking try (the synchronous save path never spins). */
export const tryPermitLock = (statePath: string): boolean => {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  return tryLock(permitLockPath(statePath), false).held;
};
export const releasePermitLock = (statePath: string): void => unlock(permitLockPath(statePath));

/**
 * The async callers' acquire: a try, then a 5 ms sleep, until it is ours. Throws after
 * `timeoutMs` (r1 L3): a commit waits under the state lock, so a lock nobody gives back must
 * end the run (FAILED), not the gate's queue.
 */
export const PERMIT_LOCK_TIMEOUT_MS = 60_000;
export async function acquirePermitLock(statePath: string, timeoutMs = PERMIT_LOCK_TIMEOUT_MS): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!tryPermitLock(statePath)) {
    if (Date.now() >= until) throw new Error(`permit lock ${permitLockPath(statePath)} busy for ${timeoutMs} ms`);
    await Bun.sleep(5);
  }
}

let markerSeq = 0;
/**
 * When this process's current hold epoch began (r3 Dirac L8). A marker it sets again after the
 * permit route removed it as dead keeps this start, so the 600 s cap can never reset into a
 * hold that never ends. Cleared when the process's queue empties (`endEpoch`).
 */
let epochSince: number | null = null;
export const endEpoch = (): void => {
  epochSince = null;
};

/**
 * Under the permit lock: make sure a live marker exists, ours unless another process's is
 * live, and refresh ours. Returns whether the file changed.
 */
export function ensureMarker(file: PermitFile, mono = monoMs()): boolean {
  if (markerLive(file.hold, mono) && !ownMarker(file.hold)) return false;
  if (ownMarker(file.hold) && markerLive(file.hold, mono)) {
    file.hold!.heartbeatMono = mono;
    file.hold!.holderIdle = false;
    return true;
  }
  file.hold = { ...self, id: `${self.pid}-${mono}-${++markerSeq}`, sinceMono: (epochSince ??= mono), heartbeatMono: mono, phase: "holding", holderIdle: false };
  return true;
}
