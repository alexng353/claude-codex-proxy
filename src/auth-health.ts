import { accountToken } from "./account-token";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { listAccounts, type Account } from "./accounts";
import { readOutage, removeOutage, todayLedger, writeOutage, type AuthLedger, type Outage } from "./auth-ledger";
import { tryLock, unlock, withLock } from "./filelock";
import { stateDir } from "./sessions";
import { runCli, todayDaemonBin, todaySocket } from "./today-cli";

export { todayLedger, type AuthLedger } from "./auth-ledger";

/** reminded: the last reminder slot delivered for this incident (see reminderSlot). */
type FailureIncident = { id: string; since: string; delivered?: boolean; credentialsVersion?: string; reminded?: number };
type ExpiryIncident = FailureIncident & { expiresAt: number; authMode?: "token" | "login"; version?: string };
type Delivery = { at: number; credentials: string | undefined; expiresAt?: number };
/** A delivered failure that cleared: one "restored" line is owed for it. */
type Restored = { id: string; since: string; at: number };
type Health = {
  generation: string;
  name: string;
  dir: string;
  failure?: FailureIncident;
  expiry?: ExpiryIncident;
  seenCredentials?: boolean;
  missingSince?: number;
  refreshSuspectSince?: string;
  refreshSuspectVersion?: string;
  lastSent?: Partial<Record<"failure" | "expiry", Delivery>>;
  restored?: Restored;
};
type State = Record<string, Health>;
/** clientMessageId: stable per message, so a retry after a lost receipt never posts twice. */
export type WarningSender = (message: string, clientMessageId: string) => Promise<boolean>;
const THREE_DAYS = 3 * 86400_000;
const SIX_HOURS = 6 * 3600_000;
const HOUR = 3600_000;
const DAY = 86400_000;
const REFRESH_BUFFER = 5 * 60_000;
const KEY = "claude-codex-proxy-auth";
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const key = (account: Pick<Account, "name" | "dir">) => JSON.stringify([account.name, account.dir]);
function path() { return join(stateDir(), "account-auth.json"); }
function readState(): State {
  try {
    const saved = JSON.parse(readFileSync(path(), "utf8"));
    // Preserve incidents created by the first version, before keys included dirs.
    return Object.fromEntries(Object.entries(saved).map(([oldKey, value]) => {
      const health = value as Health;
      const name = health.name ?? oldKey;
      const legacy = health.lastSent as Delivery | undefined;
      if (legacy && "at" in legacy) {
        const history: Health["lastSent"] = {};
        if (health.expiry?.delivered) history.expiry = legacy;
        if (health.failure?.delivered || (!health.expiry?.delivered && health.failure)) history.failure = legacy;
        health.lastSent = Object.keys(history).length ? history : undefined;
      }
      return [key({ name, dir: health.dir }), { ...health, name }];
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error; // Never reset dedupe after an unreadable/corrupt state file.
  }
}
function read(): State {
  const state = readState();
  // An older handoff slot can recreate records without generations. Adopt the
  // current disk record under the lock, never a deterministic name-based identity.
  return Object.values(state).some(health => health.generation == null)
    ? update(current => current) : state;
}
function update<T>(fn: (state: State) => T): T {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  return withLock(`${path()}.lock`, () => {
    const state = readState();
    const before = JSON.stringify(state);
    for (const health of Object.values(state)) health.generation ??= crypto.randomUUID();
    const result = fn(state);
    const after = JSON.stringify(state);
    if (before !== after) {
      const next = `${path()}.${process.pid}.next`;
      writeFileSync(next, after, { mode: 0o600 });
      renameSync(next, path());
    }
    return result;
  }, 2000, false);
}
function safely(fn: () => void): void {
  try { fn(); } catch { console.error("Unable to update account authentication state"); }
}
function entry(state: State, account: Account): Health {
  return state[key(account)] ??= { generation: crypto.randomUUID(), name: account.name, dir: account.dir };
}
function get(account: Account): Health | undefined | null {
  try { return read()[key(account)]; } catch { return null; }
}
function clearSuspicion(health: Health): void {
  delete health.refreshSuspectSince;
  delete health.refreshSuspectVersion;
}
export function clearRefreshSuspicion(account: Account): void {
  if (!get(account)?.refreshSuspectSince) return;
  safely(() => update(state => { const health = state[key(account)]; if (health) clearSuspicion(health); }));
}
/** Confirm only repeated failure of the same credentials across separate probe intervals. */
export function confirmRefreshFailure(account: Account, version: string, now: number): boolean {
  try {
    return update(state => {
      if (!account.isDefault && !existsSync(account.dir)) return false;
      const current = credentialStatus(account);
      if (current.version !== version || current.authMode !== "login") return false;
      const health = entry(state, account);
      if (health.refreshSuspectVersion !== version || !health.refreshSuspectSince) {
        health.refreshSuspectSince = new Date(now).toISOString();
        health.refreshSuspectVersion = version;
        return false;
      }
      return now - Date.parse(health.refreshSuspectSince) >= 10 * 60_000;
    });
  } catch { console.error("Unable to update account authentication state"); return false; }
}
export function authIncidentCredentialsChanged(account: Account, observedId: string | undefined): boolean {
  const incident = get(account)?.failure;
  const current = credentialStatus(account);
  return incident?.id === observedId && incident?.credentialsVersion !== undefined
    && current.state === "present" && current.version !== undefined && current.version !== incident.credentialsVersion;
}
function noteCredentials(health: Health, version: string | undefined): void {
  if (version !== undefined && health.refreshSuspectVersion !== version) clearSuspicion(health);
  if (!version || version === "missing") return;
  health.seenCredentials = true;
  delete health.missingSince;
}
/** Turns can observe a login before the first probe. Persist that fact only once. */
export function recordCredentialObservation(account: Account, version: string | undefined): void {
  if (!account.isDefault && !existsSync(account.dir)) return;
  if (!version || version === "missing") return;
  const known = get(account);
  if (known === null) return;
  if (known?.seenCredentials && known.missingSince === undefined && (!known.refreshSuspectSince || known.refreshSuspectVersion === version)) return;
  safely(() => update(state => {
    if (!account.isDefault && !existsSync(account.dir)) return;
    noteCredentials(entry(state, account), version);
  }));
}
/** Called by account remove; discarded identities must not affect a later re-add. */
export function forgetAccountAuth(account: Account): void {
  for (const kind of ["failure", "expiry"]) lastSent.delete(`${path()}:${key(account)}:${kind}`);
  update(state => { delete state[key(account)]; });
}
export function recordAuthFailure(account: Account): void {
  if (!account.isDefault && !existsSync(account.dir)) return;
  safely(() => update((state) => {
    if (!account.isDefault && !existsSync(account.dir)) return;
    const health = entry(state, account);
    const credentials = credentialStatus(account);
    noteCredentials(health, credentials.version);
    if (!account.isDefault && credentials.version === "missing" && !health.seenCredentials) {
      // account add creates the directory before interactive login has finished.
      health.missingSince ??= Date.now();
      if (Date.now() - health.missingSince < 15 * 60_000) return;
    }
    health.failure ??= { id: crypto.randomUUID(), since: new Date().toISOString(), credentialsVersion: credentials.version };
  }));
}
export function authIncidentId(account: Account): string | undefined {
  return get(account)?.failure?.id;
}
/** Compare and clear under the state lock: an older success cannot clear a new incident. */
export function clearAuthIncident(account: Account, observedId: string | undefined): boolean {
  try {
    return update((state) => {
      const health = state[key(account)];
      if (health?.failure && health.failure.id !== observedId) return false;
      if (health?.failure) {
        // An undelivered flap incident leaves an older owed line in place.
        if (health.failure.delivered) health.restored = { id: health.failure.id, since: health.failure.since, at: Date.now() };
        delete health.failure;
      }
      return true;
    });
  } catch { console.error("Unable to clear account authentication state"); return false; }
}

const timestamp = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 8.64e15 ? v : null;
function readCredentials(account: Account) {
  const token = accountToken(account);
  if (token) return { version: token.version, state: token.state, oauth: token.state === "present" ? { accessToken: token.token, expiresAt: token.expiresAt } : undefined, authMode: "token" as const };
  let text: string;
  try { text = readFileSync(join(account.dir, ".credentials.json"), "utf8"); }
  catch (error) {
    return { version: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined,
      state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "failed" as const : "unknown" as const };
  }
  const version = createHash("sha256").update(text).digest("hex");
  try {
    const oauth = JSON.parse(text)?.claudeAiOauth;
    if (oauth == null || (typeof oauth === "object" && !Array.isArray(oauth) && Object.keys(oauth).length === 0)
        || oauth.refreshToken === "") return { version, state: "failed" as const };
    if (typeof oauth !== "object" || Array.isArray(oauth)) return { version, state: "unknown" as const };
    return { version, state: "present" as const, oauth };
  } catch { return { version, state: "unknown" as const }; }
}
/** Only metadata leaves the credential reader; tokens never enter state or logs. */
export function credentialStatus(account: Account) {
  const { version, state, oauth, authMode } = readCredentials(account);
  return { version, state, hasRefreshToken: !!(oauth && "refreshToken" in oauth && typeof oauth.refreshToken === "string" && oauth.refreshToken.length), authMode: authMode ?? "login" as const, expiresAt: timestamp(oauth?.expiresAt), refreshTokenExpiresAt: timestamp(oauth && "refreshTokenExpiresAt" in oauth ? oauth.refreshTokenExpiresAt : null) };
}
export function checkAuthExpiry(account: Account, now = Date.now()): void {
  if (!account.isDefault && !existsSync(account.dir)) return;
  const { version, expiresAt, refreshTokenExpiresAt, authMode } = credentialStatus(account);
  const expiry = authMode === "token" ? expiresAt : refreshTokenExpiresAt;
  const window = authMode === "token" ? 14 * 86400_000 : THREE_DAYS;
  safely(() => update((state) => {
    if (!account.isDefault && !existsSync(account.dir)) return;
    const health = entry(state, account);
    noteCredentials(health, version);
    if (authMode === "token") clearSuspicion(health);
    if (health.expiry && (health.expiry.authMode ?? "login") !== authMode) delete health.expiry;
    if (authMode === "token" && health.expiry && (health.expiry.version !== version || (expiry !== null && health.expiry.expiresAt !== expiry))) delete health.expiry;
    if (expiry === null) return; // Unknown does not rearm an existing warning.
    // Match the CLI's stale metadata guard. An already-past deadline is silent.
    if (expiry <= now || expiry > now + window || (authMode === "login" && expiresAt !== null && expiresAt > expiry + THREE_DAYS)) {
      delete health.expiry;
      return;
    }
    health.expiry ??= { id: crypto.randomUUID(), since: new Date(now).toISOString(), expiresAt: expiry, authMode, ...(authMode === "token" ? { version } : {}) };
  }));
}
export function authHealth(account: Account) {
  const credentials = credentialStatus(account);
  return { authMode: credentials.authMode, tokenExpiresAt: credentials.authMode === "token" ? credentials.expiresAt : null,
    authFailedSince: get(account)?.failure?.since ?? null,
    refreshTokenExpiresAt: credentials.refreshTokenExpiresAt };
}
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
function loginCommand(account: Account): string {
  return account.isDefault && process.env.CLAUDE_CONFIG_DIR === undefined
    ? "claude" : `CLAUDE_CONFIG_DIR=${quote(account.dir)} claude`;
}
/**
 * Failure reminders: slot 0 is the first warning, slot 1 is due at 12 h, and
 * slot n >= 2 at (n - 1) days. Only the current slot is ever sent.
 */
function reminderSlot(since: string, now: number): number {
  const elapsed = now - Date.parse(since);
  return elapsed >= 12 * HOUR ? 1 + Math.floor(elapsed / DAY) : 0;
}
function hoursSince(since: string, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(since)) / HOUR));
}
type Machine = { name: string; down: boolean; taskId?: string };
function machineLine(machine: Machine, reminder: boolean): string {
  if (machine.down) return ` ${machine.name} has no working Claude account${machine.taskId ? ` (ledger ${machine.taskId})` : ""}.`;
  return reminder ? ` Other accounts on ${machine.name} still work.` : "";
}
function warningText(machine: Machine, account: Account, incident: FailureIncident | ExpiryIncident, now: number, reminder = false): string {
  const name = machine.name;
  const token = credentialStatus(account).authMode === "token";
  const reason = "expiresAt" in incident
    ? `${token ? "setup token" : "refresh token"} expires at ${new Date(incident.expiresAt).toISOString()} (within ${token ? 14 : 3} days)`
    : reminder ? `authentication has failed for ${hoursSince(incident.since, now)} h (since ${incident.since})`
    : `authentication failed since ${incident.since}`;
  const command = loginCommand(account);
  const head = `[from claude-codex-proxy, ${name}] ${reminder ? "Reminder: " : ""}Claude proxy on ${name}: account ${account.name} ${reason}.`
    + ("expiresAt" in incident ? "" : machineLine(machine, reminder));
  if (token) return `${head} On ${name}, run \`${command} setup-token\` and replace this account’s oauth-token (mode 600) and expiry metadata.`;
  return `${head} On ${name}, run \`${command}\`, then /login.`;
}
function signInQuestion(machine: string): string {
  // No timestamps: the exact text is how a lost receipt finds its own row.
  return `Sign in to Claude on ${machine}: every Claude account there fails authentication. Run \`claude\`, then /login.`;
}
function signInRecommendation(machine: string, accounts: Account[]): string {
  return `On ${machine}: ` + accounts.map((account) => credentialStatus(account).authMode === "token"
    ? `${account.name}: \`${loginCommand(account)} setup-token\`, then replace its oauth-token`
    : `${account.name}: \`${loginCommand(account)}\`, then /login`).join("; ") + ".";
}
const sending = new Set<string>();
const delivered = new Set<string>();
const deliveryFailureLogged = new Set<string>();
const lastSent = new Map<string, Delivery & { generation: string }>();
const ledgerFailureLogged = new Set<string>();
function logOnce(seen: Set<string>, id: string, message: string): void {
  if (seen.has(id)) return;
  seen.add(id);
  console.error(message);
}
function allDown(state: State, accounts = listAccounts()): boolean {
  return accounts.length > 0 && accounts.every((account) => state[key(account)]?.failure);
}
export type FlushOptions = { now?: number; ledger?: AuthLedger };
export async function flushAuthWarnings(send: WarningSender, machine = hostname(), options: FlushOptions = {}): Promise<void> {
  const now = options.now ?? Date.now();
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const lease = `${path()}.sender.lock`;
  if (sending.has(lease) || !tryLock(lease, false).held) return;
  sending.add(lease);
  // A send that fails means Today is unreachable now: the ledger waits for a later tick.
  let todayDown = false;
  const here = (): Machine => {
    let down = false;
    try { down = allDown(read()); } catch {}
    const outage = down ? readOutage() : undefined;
    return { name: machine, down, taskId: outage?.taskId };
  };
  const deliver = async (text: string, clientMessageId: string, failureId: string, what: string): Promise<boolean> => {
    let sent = false;
    try { sent = await send(text, clientMessageId); } catch {}
    if (sent) { deliveryFailureLogged.delete(failureId); return true; }
    todayDown = true;
    logOnce(deliveryFailureLogged, failureId, `Unable to deliver account authentication ${what}; will retry`);
    return false;
  };
  try {
    for (const [accountKey, snapshot] of Object.entries(read())) {
      for (const kind of ["failure", "expiry"] as const) {
        // A send can await for seconds. Re-read each incident and account after the preceding send.
        const account = listAccounts().find((a) => key(a) === accountKey);
        if (!account) {
          safely(() => forgetAccountAuth({ name: snapshot.name, dir: snapshot.dir, isDefault: false }));
          break;
        }
        const candidate = snapshot[kind];
        if (!candidate) continue;
        if (kind === "expiry") checkAuthExpiry(account);
        const health = read()[accountKey];
        const incident = health?.[kind];
        if (!incident || incident.id !== candidate.id) continue;
        if (incident.delivered || delivered.has(incident.id)) {
          // Failures only (Alex 2026-12-25, D1): an expiry warning is about a future deadline.
          if (kind !== "failure") continue;
          const slot = reminderSlot(incident.since, now);
          const sentKey = `${incident.id}:r${slot}`;
          if (slot === 0 || (incident.reminded ?? 0) >= slot || delivered.has(sentKey)) continue;
          const text = warningText(here(), account, incident, now, true);
          if (!await deliver(text, `${KEY}-${incident.id}-r${slot}`, sentKey,
            `reminder for ${account.name} (incident ${incident.id})`)) continue;
          delivered.add(sentKey);
          safely(() => update((state) => {
            const current = state[accountKey]?.failure;
            if (!current || state[accountKey].generation !== health.generation || current.id !== incident.id) return;
            current.reminded = Math.max(current.reminded ?? 0, slot);
          }));
          continue;
        }
        const version = credentialStatus(account).version;
        const remembered = lastSent.get(`${path()}:${accountKey}:${kind}`);
        const previous = remembered && remembered.generation === health.generation && remembered.at > (health.lastSent?.[kind]?.at ?? 0) ? remembered : health.lastSent?.[kind];
        const expiry = "expiresAt" in incident ? incident.expiresAt : undefined;
        if (previous && previous.credentials === version && (previous.expiresAt === undefined || previous.expiresAt === expiry) && now - previous.at < SIX_HOURS) continue;
        const text = warningText(here(), account, incident, now);
        if (!await deliver(text, kind === "failure" ? `${KEY}-${incident.id}` : `${KEY}-${incident.id}-expiry`, incident.id,
          `warning for ${account.name} (incident ${incident.id})`)) continue;
        // Even if the durable write fails, this process must not resend on every tick.
        delivered.add(incident.id);
        const delivery = { at: now, credentials: version, ...(expiry !== undefined ? { expiresAt: expiry } : {}) };
        lastSent.set(`${path()}:${accountKey}:${kind}`, { ...delivery, generation: health.generation });
        safely(() => update((state) => {
          const current = state[accountKey];
          if (!current || current.generation !== health.generation) return;
          (current.lastSent ??= {})[kind] = delivery;
          if (current[kind]?.id === incident.id) current[kind]!.delivered = true;
        }));
      }
    }
    await flushRestored(machine, now, deliver);
    if (!todayDown) await settleOutage(machine, options.ledger ?? todayLedger);
  } finally { sending.delete(lease); unlock(lease); }
}
/** One "restored" line per delivered failure that cleared, once no new failure is open. */
async function flushRestored(
  machine: string, now: number,
  deliver: (text: string, clientMessageId: string, failureId: string, what: string) => Promise<boolean>,
): Promise<void> {
  for (const [accountKey, snapshot] of Object.entries(read())) {
    const owed = snapshot.restored;
    if (!owed) continue;
    const drop = (reason?: string) => {
      if (reason) console.error(`Dropping account authentication restored line for ${snapshot.name} (incident ${owed.id}): ${reason}`);
      safely(() => update((state) => { if (state[accountKey]?.restored?.id === owed.id) delete state[accountKey].restored; }));
    };
    // A newer failure already told Alex the account is down again: the old line is moot.
    if (snapshot.failure?.delivered || delivered.has(snapshot.failure?.id ?? "")) { drop(); continue; }
    if (snapshot.failure) continue;
    if (now - owed.at > DAY) { drop("undelivered for a day"); continue; }
    const sentKey = `${owed.id}:restored`;
    if (!delivered.has(sentKey)) {
      const text = `[from claude-codex-proxy, ${machine}] Claude proxy on ${machine}: account ${snapshot.name} authentication restored after ${hoursSince(owed.since, owed.at)} h (failed since ${owed.since}).`;
      if (!await deliver(text, `${KEY}-${owed.id}-restored`, sentKey, `restored line for ${snapshot.name} (incident ${owed.id})`)) continue;
      delivered.add(sentKey);
    }
    drop();
  }
}
/**
 * Every account on this machine failing opens one needs_alex ledger decision;
 * any account working again closes it. Runs under the sender lease, so the two
 * handoff slots never race. A failed write never blocks the warnings above it.
 */
async function settleOutage(machine: string, ledger: AuthLedger): Promise<void> {
  try {
    const accounts = listAccounts();
    const state = read();
    // An outage this process could not write is still closed when it ends.
    const stored = readOutage();
    const outage = stored === undefined ? unsaved.get(stateDir()) : stored;
    if (outage === null) {
      logOnce(ledgerFailureLogged, "unreadable", "Unable to read auth-outage.json; leaving the ledger alone");
      return;
    }
    if (allDown(state, accounts)) {
      const question = signInQuestion(machine);
      const since = accounts.map((a) => state[key(a)]!.failure!.since).sort()[0]!;
      const current: Outage = outage ?? { id: crypto.randomUUID(), since, question };
      if (!outage) save(current);
      // Opened once per outage: a row Alex closed by hand stays closed.
      if (current.taskId) return;
      const found = await ledger.find(current.question);
      if (found === null) return ledgerFailed(current.id, "look up");
      let taskId = found;
      if (!taskId) {
        try { taskId = await ledger.open(current.question, signInRecommendation(machine, accounts)); } catch {}
      }
      if (!taskId) return ledgerFailed(current.id, "open");
      current.taskId = taskId;
      save(current);
      return;
    }
    if (!outage) return;
    let taskId = outage.taskId;
    if (!taskId) {
      const found = await ledger.find(outage.question);
      if (found === null) return ledgerFailed(outage.id, "look up");
      taskId = found;
    }
    let closed = !taskId;
    if (taskId) try { closed = await ledger.close(taskId); } catch {}
    if (!closed) return ledgerFailed(outage.id, `close ${taskId}`);
    removeOutage();
    unsaved.delete(stateDir());
  } catch {
    logOnce(ledgerFailureLogged, "settle", "Unable to update the Claude sign-in ledger decision; will retry");
  }
}
const unsaved = new Map<string, Outage>();
function save(outage: Outage): void {
  try { writeOutage(outage); unsaved.delete(stateDir()); }
  catch {
    unsaved.set(stateDir(), { ...outage });
    logOnce(ledgerFailureLogged, `write:${outage.id}`, "Unable to write auth-outage.json; will retry");
  }
}
function ledgerFailed(outageId: string, what: string): void {
  logOnce(ledgerFailureLogged, `${what}:${outageId}`, `Unable to ${what} the Claude sign-in ledger decision (outage ${outageId}); will retry`);
}
/** Keyed when the key is safe for the remote shell (always, for UUID incidents). */
export async function sendTodayWarning(message: string, clientMessageId: string): Promise<boolean> {
  return KEY_PATTERN.test(clientMessageId) ? sendToToday(message, clientMessageId) : sendToToday(message);
}
/**
 * Account order flips (account-order.ts) go to Bubble on the same path as the
 * auth warnings, keyed so a retry after a lost receipt never posts twice.
 */
export async function sendTodayNotice(message: string, clientMessageId: string): Promise<boolean> {
  if (!KEY_PATTERN.test(clientMessageId)) return false;
  return sendToToday(message, clientMessageId);
}
async function sendToToday(message: string, clientMessageId?: string): Promise<boolean> {
  // `--from` makes Today deliver it in the script:claude-codex-proxy envelope, so
  // the hygiene gate (which no longer exempts a bare `[from ...]` tag) lets it run.
  const deadline = Date.now() + 10_000;
  const run = (args: string[]) => runCli(args, { input: message, deadline });
  const keyed = clientMessageId ? ["--client-message-id", clientMessageId] : [];
  const local = await run([todayDaemonBin(), "send", "--socket", todaySocket(), "--from", "claude-codex-proxy", ...keyed, "today", "-"]);
  if (local.ok) return true;
  const host = process.env.TODAY_WARNING_SSH?.trim();
  // This error is emitted before SendMessage: retrying on another machine cannot
  // duplicate a locally accepted warning. Other failures may have lost a receipt.
  if (!host || !local.error.includes("this daemon has no Today thread")) return false;
  // Resolve home and uid on the destination; no warning text enters its shell.
  // The key is checked to [A-Za-z0-9_-] by sendTodayNotice, so it is safe in the remote shell.
  return (await run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", host,
    `exec env -u CODEX_THREAD_ID "$HOME/.local/bin/today-daemon" send --socket "/run/user/$(id -u)/today/daemon.sock" --from claude-codex-proxy${clientMessageId ? ` --client-message-id ${clientMessageId}` : ""} today -`,
  ])).ok;
}
/** One batch at a time; stopping always waits for the actual in-flight batch. */
export function startAuthWarnings(send: WarningSender = sendTodayWarning, intervalMs = 15_000, ledger?: AuthLedger): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void>;
  const tick = () => {
    pending = flushAuthWarnings(send, undefined, { ledger }).catch(() => {
      console.error("Unable to deliver account authentication warnings");
    }).finally(() => {
      if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref(); }
    });
  };
  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); return pending; };
}
function usageBody(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body) || "error" in body) return false;
  const data = body as Record<string, any>;
  const validPercent = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  return ["five_hour", "seven_day", "seven_day_oauth_apps", "seven_day_opus", "seven_day_sonnet"]
    .some((key) => validPercent(data[key]?.utilization))
    || (Array.isArray(data.limits) && data.limits.length > 0
      && data.limits.every((w: any) => typeof w?.kind === "string" && validPercent(w.percent)));
}
/** Read-only validation; never interpret a rejected expired bearer as a dead refresh token. */
export async function validateSubscriptionAuth(
  account: Account,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch,
): Promise<"healthy" | "failed" | "unknown"> {
  try {
    const { version, state, oauth, authMode } = readCredentials(account);
    if (state === "failed") return "failed";
    if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return "unknown";
    const response = await request("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    let result: "healthy" | "failed" | "unknown" = "unknown";
    if (response.ok) result = usageBody(await response.json()) ? "healthy" : "unknown";
    else {
      await response.body?.cancel();
      if (response.status === 401 && (authMode === "token" || (timestamp(oauth.expiresAt) ?? 0) > Date.now() + REFRESH_BUFFER)) result = "failed";
    }
    return credentialStatus(account).version === version ? result : "unknown";
  } catch { return "unknown"; }
}
