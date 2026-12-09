/**
 * The gate's run: one `serialized` decision, as one unit (dhg3 design-r5 §4.4).
 *
 * Everything a run tells another party about the gate getting *better* (released holds,
 * unlock wakes, notices) waits until the run's state is on disk. A save that would make an
 * open release permit wrong is *staged* and committed once, at the run's end, after the
 * conflicting permits close. The run store carries what that needs across `await`s:
 * - `staged`: the state the run decided but has not renamed yet; the run's own reads see it;
 * - `effects`: what runs at the end: at DONE after a commit, at FAILED after a failed one;
 * - `policies`/`firstPolicy`: the error policy of the save site that staged first, so a
 *   commit failure ends the run the way that save's own `catch` would have (E2);
 * - `renames`: real renames this run made, for the log.
 *
 * This module knows nothing about the gate's state; hygiene-gate.ts drives it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";

/** What a commit failure turns into, per save site (§4.4.2). */
export type SavePolicy = { kind: "result"; value: unknown } | { kind: "swallow"; log: string };

/**
 * A deferred effect. `done` runs at DONE, after the run's state is on disk; `failed` runs at
 * FAILED instead (absent: dropped). Each is contained: a throw is logged and the next runs.
 */
export type RunEffect = { kind: "release" | "kick" | "hint"; done: () => void; failed?: () => void };

export type RunStore = {
  run: number;
  staged: object | null;
  /** Every object staged in this run, in order: each may carry its own photo notices. */
  stagedObjects: object[];
  /** Undefined until the run first stages; then that save's policy, or null for none. */
  firstPolicy: SavePolicy | null | undefined;
  policies: SavePolicy[];
  effects: RunEffect[];
  renames: number;
  /**
   * Set the moment the commit's rename returns: from then on the run's state is on disk, and
   * a later throw (a stat, a cache update, the permit unlock) cannot make it FAILED (r2 B-M1).
   */
  committed: boolean;
  /** Whether this run fenced (or adopted) a wake: only then do DONE and FAILED settle (r1 L5). */
  fenced: boolean;
};

const als = new AsyncLocalStorage<RunStore>();
let nextRun = 1;
/** This process's runs that have not reached DONE or FAILED. */
export const liveRuns = new Set<number>();

export const currentRun = (): RunStore | undefined => als.getStore();

export function newRun(): RunStore {
  const store: RunStore = { run: nextRun++, staged: null, stagedObjects: [], firstPolicy: undefined, policies: [], effects: [], renames: 0, committed: false, fenced: false };
  liveRuns.add(store.run);
  return store;
}

export const inRun = <T>(store: RunStore, work: () => Promise<T>): Promise<T> => als.run(store, work);
/** Runs `fn` outside any run, so a flush or timer it starts never inherits the run store. */
export const outsideRun = <T>(fn: () => T): T => als.exit(fn);

/**
 * The save inside `body` takes `policy` if its commit fails (§4.4.2). Only the four save
 * sites with a local `catch` use this; outside a run it only runs `body`.
 */
export function withSavePolicy<T>(policy: SavePolicy, body: () => T): T {
  const run = currentRun();
  if (!run) return body();
  run.policies.push(policy);
  try {
    return body();
  } finally {
    run.policies.pop();
  }
}

/** Records `state` as the run's staged state; the first staging takes the current policy. */
export function stage(run: RunStore, state: object): void {
  run.staged = state;
  if (!run.stagedObjects.includes(state)) run.stagedObjects.push(state);
  if (run.firstPolicy === undefined) run.firstPolicy = run.policies.at(-1) ?? null;
}

// ---- Process identity and the boot clock (E3, E4) ----

function readBootId(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return "unknown";
  }
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot); null when gone. */
export function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is parenthesised and may contain spaces.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

export type ProcessId = { boot: string; pid: number; start: string };
export const self: ProcessId = { boot: readBootId(), pid: process.pid, start: processStart(process.pid) ?? "unknown" };

/**
 * Milliseconds on the machine's suspend-inclusive clock (CLOCK_BOOTTIME): the first field of
 * /proc/uptime (proc(5): "including time spent in suspend"). The daemon reads the same clock,
 * so a permit's age means the same thing on both sides.
 */
export function monoMs(): number {
  return Math.round(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000) + monoShift;
}

/** Test-only: moves this process's view of the boot clock (a slow read in m3 H2's rows). */
let monoShift = 0;
export const testOnlyShiftMono = (ms: number | null): void => {
  monoShift = ms === null ? 0 : monoShift + ms;
};

/** Whether a process named by `id` is the same process and still running. */
export function processLive(id: ProcessId): boolean {
  if (id.boot !== self.boot) return false;
  if (id.pid === self.pid) return id.start === self.start;
  return processStart(id.pid) === id.start;
}

// ---- Test seams ----

export type RunTestHooks = {
  /** Called at the start of every save inside a run (a test can take the permit lock there). */
  beforeSave?: () => void;
  /** Awaited once at the start of a staged run's commit step. */
  beforeCommit?: () => void | Promise<void>;
  /** Called right before the commit's write; a throw is the commit failing. */
  commitWrite?: () => void;
  /** Called right after the state file's rename (a throw there happens after the commit). */
  afterRename?: () => void;
  /** Called right before the draining-marker write that follows a successful commit. */
  markerWrite?: () => void;
  /** Called right after the queue-empty step wrote the permit file that removed this process's own hold marker. */
  markerCleared?: () => void;
  /** Called right after a permit grant's write, under the permit lock (so grants and clears order exactly). */
  permitGranted?: () => void;
  /** Called at DONE before anything else (a peer process can be killed there, after its rename). */
  beforeDone?: () => void;
};
export let runTestHooks: RunTestHooks = {};
export function setRunTestHooks(hooks: RunTestHooks): void {
  runTestHooks = hooks;
}
