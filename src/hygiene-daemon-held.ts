/**
 * Daemon holds (dhg3 design-r5 §9.1, F7): an Antigravity message the gate held, owned by the
 * Today daemon. `{thread, machine, key: "cm:<dispatch>", since}`, never its text. Its own file,
 * so hygiene-wake.ts's `read`/`update` never see it: legacy holds, releases and wake flushes
 * cannot erase it, and the legacy listing never shows it. The daemon re-admits the message
 * itself (§9.2); an entry here is a release hint only.
 *
 * Written with temp-and-rename under its own lock: the admit route's A6 hold runs outside the
 * state lock by design (the checking reply answers at once), and A7's runs inside it, so the
 * state lock can't serve both without a self-deadlock.
 *
 * Each hold also carries the newest `generation` that held it and the store's `seq` at its last
 * write (M4, R2-M1). An admission reads the seq before it decides (`daemonHoldSeq`); its
 * non-held answer drops the hold only when no newer generation held it and no hold was written
 * after it began, so a late answer for an older generation, or a hold (A6 or A7) that raced the
 * decision, keeps the hint. A kept stale hint costs one re-admission; a lost one waits for the
 * daemon's own probe.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLock } from "./filelock";
import { THREAD_ID } from "./hygiene-wake";

export type DaemonHold = { thread: string; machine: string; key: string; since: string; generation?: number; seq?: number };
type Store = { held: DaemonHold[]; seq?: number };

export const daemonHeldPath = (statePath: string) => join(dirname(statePath), "hygiene-daemon-held.json");
/** §9.1: a hold is a hint for 24 h (`>=`, from `since`); after that the daemon's own age-out rules. */
export const DAEMON_HOLD_MS = 24 * 3_600_000;
const aged = (h: DaemonHold, now: number) => !(now - Date.parse(h.since) < DAEMON_HOLD_MS);

function readStore(statePath: string): Store {
  const path = daemonHeldPath(statePath);
  if (!existsSync(path)) return { held: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
  if (!raw || !Array.isArray(raw.held)) throw new Error("daemon-held store unreadable");
  return { held: raw.held, seq: Number.isSafeInteger(raw.seq) ? raw.seq : 0 };
}

export const readDaemonHeld = (statePath: string): DaemonHold[] => readStore(statePath).held;

/** The store's write sequence now; read before an admission decides. A read failure is 0 (drops nothing newer than an empty store). */
export function daemonHoldSeq(statePath: string): number {
  try {
    return readStore(statePath).seq ?? 0;
  } catch {
    return 0;
  }
}

function update(statePath: string, edit: (store: Store) => boolean): void {
  const path = daemonHeldPath(statePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    const store = readStore(statePath);
    if (!edit(store)) return;
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  });
}

/**
 * Records a daemon hold of `generation`; a re-admission of the same message keeps its first
 * `since` (§9.2) and its newest generation, and moves its seq on. Ages out holds of 24 h. Never throws.
 */
export function holdDaemon(statePath: string, hold: Omit<DaemonHold, "seq"> & { generation: number }, now = Date.parse(hold.since)): void {
  if (!THREAD_ID.test(hold.thread) || !hold.key.startsWith("cm:")) return;
  try {
    update(statePath, (store) => {
      const held = store.held;
      for (let i = held.length - 1; i >= 0; i--) if (aged(held[i], now)) held.splice(i, 1);
      const seq = (store.seq ?? 0) + 1;
      store.seq = seq;
      const known = held.find((h) => h.thread === hold.thread && h.key === hold.key);
      if (known) Object.assign(known, { generation: Math.max(known.generation ?? 0, hold.generation), seq });
      else held.push({ thread: hold.thread, machine: hold.machine, key: hold.key, since: hold.since, generation: hold.generation, seq });
      return true;
    });
  } catch (error) {
    // A hold is a release hint only; losing it must never break the gate's reply.
    console.error("hygiene-gate: could not record a daemon hold:", (error as Error).message);
  }
}

/** The holds still worth a hint at `now` (under 24 h). */
export const liveDaemonHolds = (held: DaemonHold[], now: number) => held.filter((h) => !aged(h, now));

/**
 * Drops a message's daemon hold once an admission of `generation`, begun at store seq `seq`,
 * answered anything but a hold (§9.2): only when the hold's generation is no newer and it was
 * not written after that admission began. Never throws.
 */
export function dropDaemonHold(statePath: string, thread: string, key: string, settled: { generation: number; seq: number }): void {
  try {
    if (!existsSync(daemonHeldPath(statePath))) return;
    update(statePath, (store) => {
      const at = store.held.findIndex((h) => h.thread === thread && h.key === key);
      if (at < 0) return false;
      const hold = store.held[at];
      if ((hold.generation ?? 0) > settled.generation || (hold.seq ?? 0) > settled.seq) return false;
      store.held.splice(at, 1);
      return true;
    });
  } catch (error) {
    console.error("hygiene-gate: could not drop a daemon hold:", (error as Error).message);
  }
}
