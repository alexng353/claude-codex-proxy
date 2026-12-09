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
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLock } from "./filelock";
import { THREAD_ID } from "./hygiene-wake";

export type DaemonHold = { thread: string; machine: string; key: string; since: string };
type Store = { held: DaemonHold[] };

export const daemonHeldPath = (statePath: string) => join(dirname(statePath), "hygiene-daemon-held.json");
/** §9.1: a hold is a hint for 24 h (`>=`, from `since`); after that the daemon's own age-out rules. */
export const DAEMON_HOLD_MS = 24 * 3_600_000;
const aged = (h: DaemonHold, now: number) => !(now - Date.parse(h.since) < DAEMON_HOLD_MS);

export function readDaemonHeld(statePath: string): DaemonHold[] {
  const path = daemonHeldPath(statePath);
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
  if (!raw || !Array.isArray(raw.held)) throw new Error("daemon-held store unreadable");
  return raw.held;
}

function update(statePath: string, edit: (held: DaemonHold[]) => boolean): void {
  const path = daemonHeldPath(statePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    const held = readDaemonHeld(statePath);
    if (!edit(held)) return;
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ held }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  });
}

/** Records a daemon hold; a re-admission of the same message keeps its first `since` (§9.2). Ages out holds of 24 h. Never throws. */
export function holdDaemon(statePath: string, hold: DaemonHold, now = Date.parse(hold.since)): void {
  if (!THREAD_ID.test(hold.thread) || !hold.key.startsWith("cm:")) return;
  try {
    update(statePath, (held) => {
      const before = held.length;
      for (let i = held.length - 1; i >= 0; i--) if (aged(held[i], now)) held.splice(i, 1);
      if (held.some((h) => h.thread === hold.thread && h.key === hold.key)) return held.length !== before;
      held.push({ thread: hold.thread, machine: hold.machine, key: hold.key, since: hold.since });
      return true;
    });
  } catch (error) {
    // A hold is a release hint only; losing it must never break the gate's reply.
    console.error("hygiene-gate: could not record a daemon hold:", (error as Error).message);
  }
}

/** The holds still worth a hint at `now` (under 24 h). */
export const liveDaemonHolds = (held: DaemonHold[], now: number) => held.filter((h) => !aged(h, now));

/** Drops a message's daemon hold once its admission answered anything but a hold (§9.2). Never throws. */
export function dropDaemonHold(statePath: string, thread: string, key: string): void {
  try {
    if (!existsSync(daemonHeldPath(statePath))) return;
    update(statePath, (held) => {
      const at = held.findIndex((h) => h.thread === thread && h.key === key);
      if (at < 0) return false;
      held.splice(at, 1);
      return true;
    });
  } catch (error) {
    console.error("hygiene-gate: could not drop a daemon hold:", (error as Error).message);
  }
}
