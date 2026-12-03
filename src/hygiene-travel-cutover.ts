import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { tryLock, unlock } from "./filelock";

// Explicit removal matters: A deliberately preserves fields it does not understand.
const ledgerFields = ["travelChargeFrom", "travelLedgerVersion", "slotArms", "armsThrough", "zoneReportsThrough", "travelWindows", "lastTravelGrantAt", "skipIntervals", "travelSettled"] as const;

/** Offline cutover only. quiesce must stop AND verify all serving gate processes/timers. */
export async function cutoverTravelState(options: {
  mode: "activate" | "rollback";
  statePath: string;
  backupPath: string;
  quiesce: () => Promise<void>;
  activate?: () => Promise<void>;
}): Promise<void> {
  await options.quiesce();
  const lock = `${options.statePath}.lock`;
  if (!tryLock(lock).held) throw new Error("gate writer still holds the state lock; cutover refused");
  try {
    const latest = readFileSync(options.statePath, "utf8");
    if (options.mode === "activate") {
      // Never replace the original backup on a retried prepare.
      writeFileSync(options.backupPath, latest, { flag: "wx", mode: 0o600 });
      await options.activate?.();
    } else {
      const backup = JSON.parse(readFileSync(options.backupPath, "utf8"));
      const restored = JSON.parse(latest);
      // Keep all current compatible facts (including removals), not a union with stale facts.
      // Only the new accounting schema returns to its pre-migration state.
      for (const field of ledgerFields) {
        if (Object.hasOwn(backup, field)) restored[field] = backup[field];
        else delete restored[field];
      }
      writeFileSync(`${options.backupPath}.before-rollback-${Date.now()}`, latest, { flag: "wx", mode: 0o600 });
      const temporary = `${options.statePath}.rollback-${process.pid}`;
      writeFileSync(temporary, JSON.stringify(restored, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temporary, options.statePath);
    }
  } finally { unlock(lock); }
}
