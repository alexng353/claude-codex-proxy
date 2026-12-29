import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  readlinkSync,
  unlinkSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { accountToken } from "./account-token";
import { autoOrderThreshold, chooseLead, configuredOrder, resetOrderCache, USAGE_FRESH_MS, type Part } from "./account-order";
import { credentialStatus, authHealth, clearAuthIncident, recordAuthFailure, clearRefreshSuspicion } from "./auth-health";
import { withLock } from "./filelock";
import { stateDir } from "./sessions";

/**
 * Claude subscription accounts the proxy can spread work across.
 *
 * The default account is whatever `claude login` wrote to the base config
 * directory. Each extra account is a directory under
 * `<state>/accounts/<name>` holding its own `.credentials.json` and
 * `.claude.json`; every other entry is a symlink into the base directory.
 * Sharing `projects/` is what lets a conversation resume its transcript on
 * another account after a switch.
 */
export type Account = { name: string; dir: string; isDefault: boolean };

/** Per-account files; everything else is shared with the base directory. */
const PRIVATE_ENTRIES = [".credentials.json", ".claude.json", "oauth-token"];
const FALLBACK_LIMIT_MS = 15 * 60_000;

const limitedUntil = new Map<string, number>();
const authFailedUntil = new Map<string, number>();
/** When each account last started a turn in this process (`/accounts` lastTurnAt). */
const lastTurn = new Map<string, number>();

export function markTurn(account: Account): void {
  lastTurn.set(account.name, Date.now());
}
const failedCredentials = new Map<string, string>();
const linkedAt = new Map<string, number>();
/**
 * Latest `rate_limit_info` Claude reported for each account. `stale` marks one
 * restored from disk after a restart and not reported again since.
 * `weeklyAt` is when its seven_day window was last reported: a report without
 * that window keeps the previous one (and its age) instead of erasing it.
 */
const lastInfo = new Map<string, { info: RateLimitInfo; at: number; stale?: boolean; weeklyAt?: number; windowsFrom?: "probe" }>();
/** The usage file `lastInfo` last synced from, and that file's mtime then (alex-0217, 0230). */
let restoredFrom: string | undefined;
let restoredMtime = -1;
/** Reports older than this copy are from before its start: shown as stale. */
let startedAt = Date.now();

function usageFile(): string {
  return join(stateDir(), "account-usage.json");
}

type SavedUsage = Record<string, { info?: RateLimitInfo; at?: number; weeklyAt?: number }>;

/** Take every account report on disk that is newer than ours. */
function adopt(saved: SavedUsage): void {
  for (const [name, entry] of Object.entries(saved ?? {})) {
    if (!entry?.info || typeof entry.at !== "number") continue;
    const mine = lastInfo.get(name);
    if (mine && mine.at >= entry.at) continue;
    lastInfo.set(name, {
      info: entry.info,
      at: entry.at,
      stale: entry.at < startedAt,
      ...(typeof entry.weeklyAt === "number" ? { weeklyAt: entry.weeklyAt } : {}),
    });
  }
}

/**
 * Load the last-known usage, so percentages and the weekly cap survive a restart
 * instead of reading as unknown until each account is used. Re-read whenever the
 * file changes: during a handoff the other copy may have seen a newer report, and
 * routing and caps must use it (alex-0230).
 */
function restoreUsage(): void {
  const file = usageFile();
  let mtime: number;
  try {
    mtime = statSync(file).mtimeMs;
  } catch {
    restoredFrom = file;
    return;
  }
  if (restoredFrom === file && restoredMtime === mtime) return;
  try {
    adopt(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return; // mid-replace or damaged: try again next time
  }
  restoredFrom = file;
  restoredMtime = mtime;
}

function saveUsage(): void {
  const file = usageFile();
  const next = `${file}.${process.pid}.next`;
  try {
    mkdirSync(stateDir(), { recursive: true });
    // Two copies run at once during a handoff (alex-0230). Read, merge and replace
    // under one cross-process lock, newest report per account winning, so neither
    // copy rolls the other's fresher numbers back.
    withLock(`${file}.lock`, () => {
      let onDisk: SavedUsage = {};
      try {
        onDisk = JSON.parse(readFileSync(file, "utf8"));
      } catch {}
      adopt(onDisk);
      const data: Record<string, { info: RateLimitInfo; at: number; weeklyAt?: number }> = {};
      for (const [name, { info, at, weeklyAt }] of lastInfo)
        data[name] = { info, at, ...(weeklyAt !== undefined ? { weeklyAt } : {}) };
      writeFileSync(next, JSON.stringify(data));
      renameSync(next, file);
      restoredFrom = file;
      restoredMtime = statSync(file).mtimeMs;
    });
  } catch (error) {
    console.error("Unable to save Claude account usage:", (error as Error).message);
  }
}

/** An account's last report, with windows that have since reset dropped. */
function seenInfo(name: string, now = Date.now()) {
  restoreUsage();
  const seen = lastInfo.get(name);
  if (!seen) return undefined;
  const windows = Object.fromEntries(
    Object.entries(seen.info.unifiedWindows ?? {}).filter(
      ([, window]) => !(window?.resetsAt && window.resetsAt * 1000 <= now),
    ),
  );
  // A session may have expired since the probe. A filtered result no
  // longer certifies the set of meters reported at observedAt.
  const intact = Object.keys(windows).length === Object.keys(seen.info.unifiedWindows ?? {}).length;
  return { ...seen, windowsFrom: intact ? seen.windowsFrom : undefined, info: { ...seen.info, unifiedWindows: windows } };
}

/**
 * An account's weekly (seven_day) usage for the auto order, as a percent range.
 * Weekly usage only rises until its reset, so a reading older than
 * USAGE_FRESH_MS (the probe reads every account every 12 minutes) is a lower
 * bound; a window past its reset time is 0; no reading in the window is 0..100.
 */
export function weeklyRange(name: string, now = Date.now(), restore = true) {
  if (restore) restoreUsage();
  const seen = lastInfo.get(name);
  const window = seen?.info.unifiedWindows?.seven_day;
  if (!seen || typeof window?.utilization !== "number" || !Number.isFinite(window.utilization))
    return { min: 0, max: 100, hasReading: false };
  if (window.resetsAt && window.resetsAt * 1000 <= now) return { min: 0, max: 0, hasReading: true };
  const used = Math.round(window.utilization * 100 * 1e6) / 1e6;
  const fresh = now - (seen.weeklyAt ?? seen.at) <= USAGE_FRESH_MS;
  return { min: used, max: fresh ? used : Math.max(used, 100), hasReading: true };
}

/** When the account last reported usage (a turn or a probe), or undefined. */
export function lastObservedAt(name: string): number | undefined {
  restoreUsage();
  return lastInfo.get(name)?.at;
}

export function baseConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

export function accountsDir(): string {
  return join(stateDir(), "accounts");
}

/**
 * An account is a directory with a plain name. Anything with a dot is not one:
 * `claude /login` with CLAUDE_CONFIG_DIR=accounts/<name> takes its lock as the
 * directory `accounts/<name>.lock`, and listing that as an account made the usage
 * probe run claude inside it (so the lock was never removed) and asked Alex to log
 * in to "stanford.lock" (Oct 30). Backups and hidden entries are skipped the same way.
 */
export function isAccountName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name);
}

export function listAccounts(): Account[] {
  const accounts: Account[] = [
    { name: "default", dir: baseConfigDir(), isDefault: true },
  ];
  const root = accountsDir();
  if (!existsSync(root)) return orderAccounts(accounts);
  for (const name of readdirSync(root).sort()) {
    if (!isAccountName(name)) continue;
    const dir = join(root, name);
    try {
      if (statSync(dir).isDirectory()) accounts.push({ name, dir, isDefault: false });
    } catch {}
  }
  return orderAccounts(accounts);
}

/**
 * `CLAUDE_ACCOUNT_ORDER` (e.g. `martin,default`) puts the named accounts first,
 * in that order; unnamed accounts follow in their usual order.
 */
function orderAccounts(accounts: Account[]): Account[] {
  const order = configuredOrder();
  if (!order.length) return accounts;
  const rank = (account: Account) => {
    const index = order.indexOf(account.name);
    return index < 0 ? order.length : index;
  };
  return accounts
    .map((account, index) => ({ account, index }))
    .sort((a, b) => rank(a.account) - rank(b.account) || a.index - b.index)
    .map(({ account }) => account);
}

/** The `NAME=PERCENT` entry for `name` in a comma-separated env var, if any. */
function capFrom(variable: string, name: string): number | undefined {
  for (const part of (process.env[variable] ?? "").split(",")) {
    const [key, value] = part.split("=").map((item) => item.trim());
    if (key === name && value && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

const LAST_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The seven-day percent at which an account stops taking turns now, or undefined
 * for none. `CLAUDE_ACCOUNT_WEEKLY_CAP` (e.g. `martin=50`) is the cap;
 * `CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY` (e.g. `martin=95`) raises it while the
 * account's seven-day window resets within 24 h (proxy-lastday-cap). It only
 * raises: an uncapped account stays uncapped. A stale reading (restored after a
 * restart or slot swap) counts like a fresh one, as it does for the normal cap:
 * its reset time is absolute. The router and `/accounts` both use this.
 */
export function effectiveWeeklyCap(name: string, now = Date.now()): number | undefined {
  const normal = capFrom("CLAUDE_ACCOUNT_WEEKLY_CAP", name);
  const lastDay = capFrom("CLAUDE_ACCOUNT_WEEKLY_CAP_LAST_DAY", name);
  if (normal === undefined || lastDay === undefined) return normal;
  const resetsAt = seenInfo(name, now)?.info.unifiedWindows?.seven_day?.resetsAt;
  if (!resetsAt) return normal;
  const left = resetsAt * 1000 - now;
  // seenInfo already drops a window that has reset; this only guards the boundary.
  if (left <= 0 || left > LAST_DAY_MS) return normal;
  return Math.max(normal, lastDay);
}

/** True once the account's last reported seven-day usage reaches the cap in force now (effectiveWeeklyCap). */
export function isOverWeeklyCap(account: Account, now = Date.now()): boolean {
  const cap = effectiveWeeklyCap(account.name, now);
  if (cap === undefined) return false;
  const window = seenInfo(account.name, now)?.info.unifiedWindows?.seven_day;
  if (window?.utilization === undefined) return false;
  if (window.resetsAt && window.resetsAt * 1000 <= now) return false;
  return window.utilization * 100 >= cap;
}

function isPrivate(entry: string): boolean {
  return PRIVATE_ENTRIES.some(
    (name) => entry === name || entry.startsWith(`${name}.`),
  );
}

/** Link new shared entries from the base directory; never replace real files. */
export function linkSharedEntries(dir: string): void {
  const base = baseConfigDir();
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(base, "projects"), { recursive: true });
  for (const entry of readdirSync(base)) {
    const link = join(dir, entry);
    if (isPrivate(entry)) {
      // Older linkers shared token files, but never login/config files.
      if (entry === "oauth-token" || entry.startsWith("oauth-token.")) {
        try { if (readlinkSync(link) === join(base, entry)) unlinkSync(link); } catch {}
      }
      continue;
    }
    try {
      lstatSync(link);
      continue;
    } catch {}
    symlinkSync(join(base, entry), link);
  }
}

/** Environment overrides for a worker spawned on this account. */
export function accountEnv(account: Account): Record<string, string> {
  const token = accountToken(account);
  if (token?.state === "failed") throw new Error(`Refusing oauth-token for account ${account.name}: requires a readable regular file with mode 600`);
  const auth: Record<string, string> = token ? { CLAUDE_CODE_OAUTH_TOKEN: token.token } : {};
  if (account.isDefault) return auth;
  // Re-link occasionally so entries created later in the base dir appear.
  if (Date.now() - (linkedAt.get(account.dir) ?? 0) > 60_000) {
    try {
      linkSharedEntries(account.dir);
      linkedAt.set(account.dir, Date.now());
    } catch (error) {
      console.error(
        `Unable to link shared Claude config for ${account.name}:`,
        (error as Error).message,
      );
    }
  }
  return { CLAUDE_CONFIG_DIR: account.dir, ...auth };
}

export function isLimited(account: Account, now = Date.now()): boolean {
  return (limitedUntil.get(account.name) ?? 0) > now;
}

function credentialVersion(account: Account): string {
  const token = accountToken(account);
  if (token) return token.version;
  try {
    const stat = statSync(join(account.dir, ".credentials.json"));
    return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch { return "missing"; }
}

function isAuthBlocked(account: Account, now: number): boolean {
  if ((authFailedUntil.get(account.name) ?? 0) <= now) return false;
  if (credentialVersion(account) === failedCredentials.get(account.name)) return true;
  authFailedUntil.delete(account.name);
  failedCredentials.delete(account.name);
  return false;
}

function hasCredentials(account: Account): boolean {
  const token = accountToken(account);
  if (token) return token.state === "present";
  return account.isDefault || existsSync(join(account.dir, ".credentials.json"));
}

/** True when the account cannot serve at all right now (missing credentials, auth-blocked, or rate-limited), ignoring the soft weekly cap. */
export function isHardUnavailable(account: Account, now = Date.now()): boolean {
  return !hasCredentials(account) || isAuthBlocked(account, now) || isLimited(account, now);
}

export function isUnavailable(account: Account, now = Date.now()): boolean {
  return isHardUnavailable(account, now) || isOverWeeklyCap(account, now);
}

/** Successful requests clear the cooldown immediately, including within one process. */
export function markAuthSucceeded(account: Account, observedId: string | undefined): void {
  clearRefreshSuspicion(account);
  // Normal successful turns have nothing to clear; avoid a disk lock on every turn.
  if (observedId === undefined && !authFailedUntil.has(account.name)) return;
  if (!clearAuthIncident(account, observedId)) return;
  authFailedUntil.delete(account.name);
  failedCredentials.delete(account.name);
}

/** Authentication can recover after a CLI refresh or a new login. */
export function markAuthFailed(account: Account, persistIncident = true): void {
  if (persistIncident) recordAuthFailure(account);
  authFailedUntil.set(account.name, Date.now() + FALLBACK_LIMIT_MS);
  failedCredentials.set(account.name, credentialVersion(account));
  console.error(`Claude account ${account.name} authentication failed; skipping for 15 minutes`);
}

export function isAuthError(status: unknown, text: string | undefined): boolean {
  return status === 401 || /(?:API Error:\s*401\b|failed to authenticate|authentication failed on every account|OAuth (?:access )?token (?:has expired|is invalid)|invalid authentication credentials|invalid_grant|refresh token (?:has expired|is invalid|expired|revoked)|not logged in[.\s].*login)/i.test(text ?? "");
}

/**
 * Whether the auto order may promote this account: read on every pick, with no
 * cache, so a sign-out counts at once (review G-H2). A setup token must be
 * present; a login file must hold an access or refresh token, not only OAuth
 * metadata, and an empty refresh token fails it as it fails the credential
 * reader (auth-health readCredentials). Stricter than credentialStatus, and
 * used only here.
 */
function loginUsable(account: Account): boolean {
  const token = accountToken(account);
  if (token) return token.state === "present";
  try {
    const oauth = JSON.parse(readFileSync(join(account.dir, ".credentials.json"), "utf8"))?.claudeAiOauth;
    return !!oauth && typeof oauth === "object" && !Array.isArray(oauth)
      && oauth.refreshToken !== ""
      && [oauth.accessToken, oauth.refreshToken].some((value) => typeof value === "string" && value.length > 0);
  } catch {
    return false;
  }
}

/**
 * The account a new unpinned turn takes. When at least two accounts are named
 * in `CLAUDE_ACCOUNT_ORDER`, the weekly-usage auto order (account-order.ts)
 * picks among them; an account may lead only if it can serve now and, unless it
 * is the base, its login is verifiably present (the default account included).
 * Otherwise, and when none of them can lead, the first account that can serve,
 * as before. `record: false` decides without recording a flip (`/accounts`).
 */
export function pickAccount(now = Date.now(), { record = true }: { record?: boolean } = {}): Account | undefined {
  const accounts = listAccounts();
  const available = accounts.filter((account) => !isUnavailable(account, now));
  if (!available.length) return undefined;
  const threshold = autoOrderThreshold();
  const listed = configuredOrder()
    .map((name) => accounts.find((account) => account.name === name))
    .filter((account): account is Account => account !== undefined);
  if (threshold === undefined || listed.length < 2) return available[0];
  restoreUsage();
  const parts: Part[] = listed.map((account, index) => {
    const canServe = available.includes(account);
    return {
      name: account.name,
      canLead: canServe && (index === 0 ? credentialStatus(account).state !== "failed" : loginUsable(account)),
      ...weeklyRange(account.name, now, false),
    };
  });
  const lead = chooseLead(parts, now, threshold, record);
  return available.find((account) => account.name === lead) ?? available[0];
}

/** The account to use when all are limited: the one that resets first. */
export function soonestAccount(): Account {
  const now = Date.now();
  const accounts = listAccounts().filter((account) => hasCredentials(account) && !isAuthBlocked(account, now));
  if (!accounts.length) throw new Error("No Claude accounts available: authentication failed on every account");
  return accounts.reduce((best, account) =>
    (limitedUntil.get(account.name) ?? 0) < (limitedUntil.get(best.name) ?? 0)
      ? account
      : best,
  );
}

export function markLimited(account: Account, resetsAtMs?: number): void {
  // The following error result often has no reset; retain the stream event's reset.
  if (resetsAtMs === undefined && isLimited(account)) return;
  const until =
    resetsAtMs && resetsAtMs > Date.now()
      ? resetsAtMs
      : Date.now() + FALLBACK_LIMIT_MS;
  if ((limitedUntil.get(account.name) ?? 0) >= until) return;
  limitedUntil.set(account.name, until);
  console.error(
    `Claude account ${account.name} is rate limited until ${new Date(until).toISOString()}`,
  );
}

type UsageWindow = { utilization?: number; resetsAt?: number };
export type RateLimitInfo = {
  status?: string;
  resetsAt?: number;
  unifiedWindows?: Record<string, UsageWindow | undefined>;
};

/** Apply a stream-json `rate_limit_event`; only "rejected" blocks the account. */
export function observeRateLimit(account: Account, info: RateLimitInfo, at = Date.now(), windowsFrom?: "probe"): void {
  restoreUsage();
  const mine = lastInfo.get(account.name);
  // A probe passes the time it started: a turn that reported after that is newer.
  if (!mine || mine.at <= at) {
    // A report without a usable weekly reading (no seven_day, or one with no
    // utilization) keeps the last known one and its age; one past its reset
    // still reads as 0 (weeklyRange) and is dropped for caps (seenInfo). A
    // reset time it brings updates the same window (no reset known, or one
    // still ahead), so the last-day cap sees it; it never pairs a new window's
    // reset with the old window's percentage.
    const usable = (window: UsageWindow | undefined) =>
      typeof window?.utilization === "number" && Number.isFinite(window.utilization);
    const previous = mine?.info.unifiedWindows?.seven_day;
    const incoming = info.unifiedWindows?.seven_day;
    const keep = !usable(incoming) && usable(previous);
    let weekly = previous;
    if (keep && typeof incoming?.resetsAt === "number" && Number.isFinite(incoming.resetsAt)
      && !(previous!.resetsAt && previous!.resetsAt * 1000 <= Date.now()))
      weekly = { ...previous, resetsAt: incoming.resetsAt };
    lastInfo.set(account.name, keep
      ? { info: { ...info, unifiedWindows: { ...info.unifiedWindows, seven_day: weekly } }, at, weeklyAt: mine!.weeklyAt ?? mine!.at }
      : { info, at, windowsFrom });
    saveUsage();
  }
  if (info.status !== "rejected") return;
  markLimited(
    account,
    typeof info.resetsAt === "number" ? info.resetsAt * 1000 : undefined,
  );
}

// "hit your weekly limit" (Nov 3), "hit your usage credit limit" and the like name the window;
// the bare "hit your limit" alone didn't match them, so the account was never marked limited.
// "fast limit" is a fast-mode cooldown; the account still works.
const LIMIT_TEXT =
  /(usage limit|rate limit|hit your (?!fast limit)(?:[\w-]+ ){0,2}limit|limit reached|out of extra usage)/i;

export function isLimitError(status: unknown, text: string | undefined): boolean {
  return status === 429 || LIMIT_TEXT.test(text ?? "");
}

// Allow three missed 12-minute refreshes plus scheduling jitter. Expire
// the certification independently of the weekly meter and native events.
const PROBE_CERTIFICATION_MS = 45 * 60_000;

export function accountStatus() {
  const now = Date.now();
  // The account a new unpinned turn takes now (the window's green dot, alex-0234):
  // the same choice the turn makes, not the configured order; a peek that
  // records no flip and queues no notice.
  let active: string | undefined;
  try {
    active = (pickAccount(now, { record: false }) ?? soonestAccount()).name;
  } catch {
    active = undefined;
  }
  return listAccounts().map((account) => {
    isAuthBlocked(account, now);
    const until = limitedUntil.get(account.name) ?? 0;
    const seen = seenInfo(account.name, now);
    const authUntil = authFailedUntil.get(account.name) ?? 0;
    const windows = seen?.info.unifiedWindows ?? {};
    const served = lastTurn.get(account.name);
    const credentials = credentialStatus(account).state;
    return {
      name: account.name,
      weeklyCap: effectiveWeeklyCap(account.name, now) ?? 100,
      dir: account.dir,
      active: account.name === active,
      lastTurnAt: served ? new Date(served).toISOString() : null,
      limitedUntil: until > now ? new Date(until).toISOString() : null,
      ...authHealth(account),
      authFailedUntil: authUntil > now ? new Date(authUntil).toISOString() : null,
      observedAt: seen ? new Date(seen.at).toISOString() : null,
      // Restored from before a restart, not reported again since (alex-0217).
      stale: seen?.stale === true,
      // "probe" only for a complete /usage report at observedAt, never a turn.
      windowsFrom: seen && now - seen.at < PROBE_CERTIFICATION_MS ? seen.windowsFrom : undefined,
      windows: Object.fromEntries(
        Object.entries(windows).map(([name, window]) => [
          name,
          {
            usedPercent: Math.round((window?.utilization ?? 0) * 1000) / 10,
            resetsAt: window?.resetsAt
              ? new Date(window.resetsAt * 1000).toISOString()
              : null,
          },
        ]),
      ),
      // Metadata only: distinguish an unfinished login from a healthy account
      // before the auth-failure grace period has elapsed. "missing" means no
      // usable credential, including token files rejected by the safety checks.
      credentials: credentials === "failed" ? "missing" as const : credentials,
    };
  });
}

const WINDOW_MINUTES: Record<string, number> = {
  five_hour: 300,
  seven_day: 10_080,
};

/**
 * Codex rate-limit headers for an account, so Codex's own usage display shows
 * the Claude account's five-hour (primary) and weekly (secondary) windows.
 */
export function usageHeaders(name: string | undefined): Record<string, string> {
  const windows = name ? seenInfo(name)?.info.unifiedWindows : undefined;
  if (!windows) return {};
  const headers: Record<string, string> = {
    "x-codex-limit-name": `Claude (${name})`,
  };
  for (const [slot, key] of [
    ["primary", "five_hour"],
    ["secondary", "seven_day"],
  ] as const) {
    const window = windows[key];
    if (!window) continue;
    headers[`x-codex-${slot}-used-percent`] = String(
      Math.round((window.utilization ?? 0) * 1000) / 10,
    );
    headers[`x-codex-${slot}-window-minutes`] = String(WINDOW_MINUTES[key]);
    if (window.resetsAt)
      headers[`x-codex-${slot}-reset-at`] = String(window.resetsAt);
  }
  return headers;
}

/** For tests. */
export function resetAccountState(): void {
  limitedUntil.clear();
  authFailedUntil.clear();
  failedCredentials.clear();
  linkedAt.clear();
  lastInfo.clear();
  lastTurn.clear();
  restoredFrom = undefined;
  restoredMtime = -1;
  resetOrderCache();
  // A restart: every report already on disk is from before it.
  startedAt = Date.now() + 1;
}
