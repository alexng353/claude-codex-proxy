import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./sessions";
import { runCli, todayDaemonBin, todaySocket } from "./today-cli";

/**
 * Where "every Claude account on this machine fails" becomes a needs_alex
 * decision in Today's task ledger. find: the open row with this exact question,
 * undefined when there is none, null when the ledger cannot be read now.
 */
export type AuthLedger = {
  find(question: string): Promise<string | undefined | null>;
  open(question: string, recommendation: string): Promise<string | undefined>;
  close(taskId: string): Promise<boolean>;
};

const TASK_ID = /^T\d+$/;
const tasks = (...args: string[]) => [todayDaemonBin(), "tasks", "--socket", todaySocket(), ...args];

/**
 * `today-daemon tasks decide` with no thread makes a decision owned by `cli`;
 * `tasks set` as that owner settles it. `decide` takes no idempotency key, so a
 * caller looks for its own open row before making another.
 */
export const todayLedger: AuthLedger = {
  async find(question) {
    const result = await runCli(tasks("recent", "--json", "--local"), { stdoutLimit: 16 * 1024 * 1024 });
    if (!result.ok) return null;
    try {
      const body = JSON.parse(result.stdout);
      const rows: any[] = (body?.machines ?? []).flatMap((machine: any) => machine?.tasks ?? []);
      const row = rows.find((task) => task?.source === "decision" && task?.owner === "cli"
        && task?.title === question && task?.status !== "done" && task?.status !== "cancelled");
      return typeof row?.id === "string" && TASK_ID.test(row.id) ? row.id : undefined;
    } catch { return null; }
  },
  async open(question, recommendation) {
    const result = await runCli(tasks("decide", "--question", question, "--recommend", recommendation), { stdoutLimit: 64 * 1024 });
    const id = result.ok ? /^(T\d+):/.exec(result.stdout.trim())?.[1] : undefined;
    return id;
  },
  async close(taskId) {
    if (!TASK_ID.test(taskId)) return false;
    const result = await runCli(tasks("set", taskId, "--status", "done", "--clear-decisions"), { stdoutLimit: 64 * 1024 });
    // Removed by hand counts as closed.
    return result.ok || result.error.includes(`no record ${taskId}`);
  },
};

/** One record per machine: the state dir is per machine and shared by both handoff slots. */
export type Outage = { id: string; since: string; question: string; taskId?: string };
const outagePath = () => join(stateDir(), "auth-outage.json");

/** undefined: no outage on record. null: unreadable, so nothing may replace it. */
export function readOutage(): Outage | undefined | null {
  try {
    const value = JSON.parse(readFileSync(outagePath(), "utf8"));
    return value && typeof value.id === "string" && typeof value.question === "string" ? value : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}
export function writeOutage(outage: Outage): void {
  const next = `${outagePath()}.${process.pid}.next`;
  writeFileSync(next, JSON.stringify(outage), { mode: 0o600 });
  renameSync(next, outagePath());
}
export function removeOutage(): void {
  rmSync(outagePath(), { force: true });
}
