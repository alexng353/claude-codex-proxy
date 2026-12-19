/**
 * Redact credentials from model-bound requests.
 *
 * Shell tracing and environment dumps can put real tokens into tool output,
 * and every later turn replays that output to the model. The scrubber removes
 * known values (read in memory from the configured env files) and common
 * token shapes before a request leaves this machine. It is plain JS so the
 * Node model router can import it next to context.mjs.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SPLIT = "\0__SCRUB_SPLIT__\0";
const MIN_VALUE_LENGTH = 8;
/** At most one retry of an unchanged failed secret file per this long. */
const RETRY_EVERY_MS = 60_000;
const SECRET_NAME =
  /(TOKEN|SECRET|PASSW(OR)?D|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SIGNING_?KEY|_PAT$|^PAT$|^KEY$|AUTH|CREDENTIAL|CLIENT_ID|ENDPOINT|DSN)/i;

/**
 * Keys in JSON/YAML/TOML credential files whose string values are secrets.
 * Matched on the lowercased key with separators removed, anchored at the end
 * so neighbours such as `tokenExpiresAt` or `token_type` stay out.
 */
const CREDENTIAL_KEY =
  /(?:token|secret|password|passwd|passphrase|apikey|accesskey|secretkey|privatekey|authkey|signingkey|credential)$|^(?:key|pat)$/;

/** Token shapes that are secrets wherever they appear. */
const PATTERNS = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,251})\b/g, "github-token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "npm-token"],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, "huggingface-token"],
  [/\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, "aws-access-key-id"],
  [/\bkey-[0-9a-f]{32}\b/g, "mailgun-key"],
  [/\b[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{8}\b/g, "mailgun-key"],
  [/\bsk-(?:ant-[a-z0-9]+-|proj-)?[A-Za-z0-9_-]{32,}\b/g, "api-key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "slack-token"],
];

/**
 * `NAME=value`, `NAME: value` and `"NAME": "value"` where NAME looks like a
 * credential. This is what `set -x` prints for `export CF_API_TOKEN=...`, and
 * it covers prefixless tokens such as Cloudflare API tokens and R2/AWS
 * secret keys. The value must mix letters and digits so prose such as
 * `max_tokens: unlimited` is left alone.
 *
 * NAME is a whole word (the separator starts with a non-word character) with
 * a keyword after its first character. The lookahead checks the keyword
 * before NAME is matched: written as `[A-Za-z0-9_]*(?:TOKEN|...)[A-Za-z0-9_]*`
 * the regex backtracked through the word once per keyword in it, quadratic on
 * one long run (200k of `password`: 7.6 s on e55bfb3).
 */
const ASSIGNMENT =
  /\b(?=[A-Za-z_][A-Za-z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|_PAT|AUTH_KEY))([A-Za-z_][A-Za-z0-9_]*)(["']?\s*[=:]\s*["']?)([^\s"'`$\\,;)}\]]{12,})/gi;

const PRIVATE_KEY_MARKER = "[REDACTED:private-key]";
// The old patterns' header, anchored. "-----" can't be part of a label, so the
// label it matches is the whole `[A-Z0-9 ]` run and END labels compare exactly.
const ARMOR_HEADER = /[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/y;

/** `-----BEGIN <label>-----` or `-----END <label>-----` at `at`, or null. */
function armorLine(text, at, word) {
  ARMOR_HEADER.lastIndex = at + word.length;
  const match = ARMOR_HEADER.exec(text);
  return match && { label: match[0].slice(0, -5), end: ARMOR_HEADER.lastIndex };
}

/**
 * Whole armored private keys: each BEGIN through the first END with the same
 * label. The contract is the semantics of the e55bfb3 regex
 * /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY( BLOCK)?-----[\s\S]*?-----END \1PRIVATE KEY\2-----/g,
 * whose lazy body re-read the rest of the text for every unclosed BEGIN. Where
 * that engine gave up on huge input (Bun: no match, Node: RangeError), this
 * redacts.
 */
function redactArmoredKeys(text) {
  if (!text.includes("-----BEGIN ")) return text;
  const ends = new Map();
  for (let at = text.indexOf("-----END "); at >= 0; at = text.indexOf("-----END ", at + 1)) {
    const line = armorLine(text, at, "-----END ");
    if (!line) continue;
    let closing = ends.get(line.label);
    if (!closing) ends.set(line.label, (closing = { next: 0, spans: [] }));
    closing.spans.push([at, line.end]);
  }
  let out = "", copied = 0;
  for (let at = text.indexOf("-----BEGIN "); at >= 0;) {
    const line = armorLine(text, at, "-----BEGIN ");
    const closing = line && ends.get(line.label);
    if (closing) {
      // BEGINs are visited left to right, so the first END at or after each
      // one only moves forward.
      while (closing.next < closing.spans.length && closing.spans[closing.next][0] < line.end) closing.next++;
      if (closing.next < closing.spans.length) {
        out += text.slice(copied, at) + PRIVATE_KEY_MARKER;
        copied = closing.spans[closing.next][1];
        at = text.indexOf("-----BEGIN ", copied);
        continue;
      }
    }
    at = text.indexOf("-----BEGIN ", at + 1);
  }
  return copied === 0 ? text : out + text.slice(copied);
}

// Character classes of the truncated-armor regex, by UTF-16 code unit.
const SPACE = 1, LETTER = 2, NAME = 4, BASE64 = 8;
const ASCII_CLASS = new Uint8Array(128);
for (let code = 0; code < 128; code++) {
  const c = String.fromCharCode(code);
  ASCII_CLASS[code] = (/\s/.test(c) ? SPACE : 0) | (/[A-Za-z]/.test(c) ? LETTER : 0) |
    (/[A-Za-z-]/.test(c) ? NAME : 0) | (/[A-Za-z0-9+/=]/.test(c) ? BASE64 : 0);
}
/** `\s` outside ASCII: Unicode Zs, U+FEFF and the line and paragraph separators. */
function isWideSpace(code) {
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028 ||
    code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}
function charClass(text, r) {
  if (r >= text.length) return 0;
  const code = text.charCodeAt(r);
  return code < 128 ? ASCII_CLASS[code] : isWideSpace(code) ? SPACE : 0;
}

/**
 * A truncated PEM or PGP armor block still leaks its body; PGP armor may open
 * with `Comment: ...` header lines. The contract is the semantics of the
 * e55bfb3 regex
 * /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:\s*[A-Za-z][A-Za-z-]*: [^\n]*)*(?:\s*[A-Za-z0-9+/=]{16,})+/g,
 * which backtracked exponentially on `a: a: a: ...`. Where that engine gave up
 * on huge input (Bun: no match, Node: RangeError), this redacts.
 *
 * In that regex the whitespace and the header name can only match whole, so its
 * one real choice is where a header value ends, tried longest first. The match
 * from r therefore ends where the match from the rightmost successful value end
 * on that line does; with no header line at r, or none succeeding, it is the
 * body: the chain of whitespace-separated 16+ base64 runs from r. One
 * right-to-left pass computes this for every r.
 */
function redactTruncatedArmor(text) {
  if (!text.includes("-----BEGIN ")) return text;
  const headers = [];
  for (let at = text.indexOf("-----BEGIN "); at >= 0; at = text.indexOf("-----BEGIN ", at + 1)) {
    const line = armorLine(text, at, "-----BEGIN ");
    if (line) headers.push([at, line.end]);
  }
  if (headers.length === 0) return text;
  const n = text.length;
  const base = headers[0][1];
  const body = new Int32Array(n - base + 1); // match end of the body from r, or -1
  // Header ends rise left to right, so the pass meets them last to first.
  const stops = new Int32Array(headers.length); // match end from each header, or -1
  let pending = headers.length - 1;
  let run = n, word = n, next = n, nextRun = n;
  let lineHitAt = -1, lineHitEnd = -1; // rightmost success so far on r's line
  let headerEnd = -1; // match end through a header line at `next`, or -1
  for (let r = n; r >= base; r--) {
    const cls = charClass(text, r);
    if (r < n && text.charCodeAt(r) === 10) lineHitAt = lineHitEnd = -1;
    if (!(cls & BASE64)) run = r;
    if (!(cls & NAME)) word = r;
    if (!(cls & SPACE)) {
      next = r;
      nextRun = run;
      // `Name: ` holds no "\n", so the header value is on this line, right of r.
      headerEnd = -1;
      if (cls & LETTER && text.charCodeAt(word) === 58 && text.charCodeAt(word + 1) === 32 && lineHitAt >= word + 2)
        headerEnd = lineHitEnd;
    }
    let bodyEnd = -1;
    if (nextRun - next >= 16) {
      const more = nextRun < n ? body[nextRun - base] : -1;
      bodyEnd = more >= 0 ? more : nextRun;
    }
    body[r - base] = bodyEnd;
    const result = headerEnd >= 0 ? headerEnd : bodyEnd;
    if (result >= 0 && lineHitAt < 0) {
      lineHitAt = r;
      lineHitEnd = result;
    }
    if (pending >= 0 && headers[pending][1] === r) stops[pending--] = result;
  }
  let out = "", copied = 0;
  for (let index = 0; index < headers.length; index++) {
    const at = headers[index][0], stop = stops[index];
    if (at < copied || stop < 0) continue;
    out += text.slice(copied, at) + PRIVATE_KEY_MARKER;
    copied = stop;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

// OAuth assignments occur in shell traces, JSON and JSON serialized inside JSON.
// Parse the value as one word so redaction cannot consume code or leave a tail.
const OAUTH_NAME = "CLAUDE_CODE_OAUTH_TOKEN";
const OAUTH_MARKER = `[REDACTED:${OAUTH_NAME}]`;
function isOAuthToken(value) {
  return value.length >= 16 && /^[A-Za-z0-9_+/=-]+$/.test(value)
    && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value);
}
function oauthWord(text, start) {
  if (text.startsWith('\\"', start)) {
    const end = text.indexOf('\\"', start + 2);
    if (end < 0 || /[\r\n]/.test(text.slice(start, end))) return null;
    try {
      const value = JSON.parse(JSON.parse(`"${text.slice(start, end + 2)}"`));
      return { value, end: end + 2, quote: '\\"' };
    } catch { return null; }
  }
  let at = start, value = "", quote = "";
  while (at < text.length && !/[\s,;)}\]]/.test(text[at])) {
    const c = text[at];
    if (c === '"' || c === "'") {
      if (at === start) quote = c;
      const begin = at++;
      let part = "";
      while (at < text.length && text[at] !== c) {
        if (/[\r\n]/.test(text[at])) return null;
        if (c === '"' && text[at] === "\\") {
          if (at + 1 >= text.length || /[\r\n]/.test(text[at + 1])) return null;
          part += text.slice(at, at + 2); at += 2;
        } else part += text[at++];
      }
      if (text[at] !== c) return null;
      at++;
      if (c === '"') {
        try { part = JSON.parse(text.slice(begin, at)); } catch { return null; }
      }
      value += part;
    } else {
      // Expressions and property access are deliberately not token literals.
      if (c === '$' || c === '`' || c === '(') return null;
      if (c === "\\") {
        if (at + 1 >= text.length || /[\r\n]/.test(text[at + 1])) return null;
        value += text[at + 1]; at += 2;
      } else value += text[at++];
    }
  }
  return { value, end: at, quote };
}
function scrubOAuthAssignments(text) {
  const assignment = /\bCLAUDE_CODE_OAUTH_TOKEN(?:\\?["'])?[ \t]*[=:][ \t]*/g;
  let out = "", copied = 0;
  for (let match; (match = assignment.exec(text));) {
    const start = assignment.lastIndex;
    const word = oauthWord(text, start);
    if (!word || !isOAuthToken(word.value)) continue;
    out += text.slice(copied, start) + word.quote + OAUTH_MARKER + word.quote;
    copied = word.end;
    assignment.lastIndex = word.end;
  }
  return out + text.slice(copied);
}

function looksLikeToken(value) {
  return /[0-9]/.test(value) && /[A-Za-z]/.test(value) && !value.startsWith("[REDACTED");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseEnvBlock(block) {
  const vars = new Map();
  for (const entry of block.split("\0")) {
    const index = entry.indexOf("=");
    if (index > 0) vars.set(entry.slice(0, index), entry.slice(index + 1));
  }
  return vars;
}

/**
 * Source a shell env file in a clean zsh and return only the variables it
 * set. Sourcing (rather than parsing) resolves values assigned from other
 * variables. Tracing is forced off and output discarded so values never
 * reach a log. The values exist only in this process's memory.
 *
 * Throws when zsh does not finish cleanly (timeout, signal, a file that
 * exits), so the caller retries instead of taking the file as empty.
 * A nonzero `source` status alone is not a failure: it is the status of the
 * file's last command, and a healthy file can end in a false
 * `[[ ... ]] && export ...`.
 */
function loadShellFile(file) {
  const script = [
    "unsetopt xtrace verbose 2>/dev/null",
    "env -0",
    "print -rn -- $'\\0__SCRUB_SPLIT__\\0'",
    'source "$1" >/dev/null 2>&1 </dev/null',
    "env -0",
  ].join("\n");
  const result = spawnSync("zsh", ["-f", "-c", script, "zsh", file], {
    encoding: "utf8",
    env: { HOME: homedir(), PATH: "/usr/local/bin:/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
  });
  // The message names the file only: stdout holds secret values.
  if (result.status !== 0 || typeof result.stdout !== "string")
    throw new Error(`zsh could not source ${file}`);
  const at = result.stdout.indexOf(SPLIT);
  if (at < 0) throw new Error(`zsh output for ${file} was incomplete`);
  const before = parseEnvBlock(result.stdout.slice(0, at));
  const after = parseEnvBlock(result.stdout.slice(at + SPLIT.length));
  const added = new Map();
  for (const [name, value] of after)
    if (before.get(name) !== value && name !== "_") added.set(name, value);
  return added;
}

/** systemd EnvironmentFile / dotenv syntax: KEY=VALUE with optional quotes. */
function loadDotenvFile(file) {
  const vars = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    vars.set(match[1], value);
  }
  return vars;
}

/**
 * `# export NAME=value` lines in a shell file. A credential that was disabled
 * by commenting it out is still a credential until it is revoked, and copies
 * of it may sit in old transcripts or shell snapshots. Literal values only.
 */
function commentedExports(file) {
  const entries = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*#+\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=("[^"$`\\]*"|'[^']*'|[^\s"'$`\\]+)\s*$/.exec(line);
    if (match) entries.push([match[1], unquote(match[2])]);
  }
  return entries;
}

function unquote(value) {
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (/^'.*'$/.test(value)) return value.slice(1, -1);
  return value;
}

function isCredentialKey(key) {
  return CREDENTIAL_KEY.test(String(key).toLowerCase().replace(/[^a-z0-9]/g, ""));
}

/** Credential leaves of a parsed JSON document, keyed by their leaf name. */
export function credentialEntriesFromJson(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  return credentialEntriesFromJsonValue(root);
}

/** Credential entries of an already parsed JSON value. */
function credentialEntriesFromJsonValue(root) {
  const entries = [];
  const walk = (value, key) => {
    if (typeof value === "string") {
      if (key != null && isCredentialKey(key)) entries.push([key, value]);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
    } else if (value && typeof value === "object") {
      for (const [name, child] of Object.entries(value)) walk(child, name);
    }
  };
  walk(root, null);
  return entries;
}

/**
 * Credential `key: value` pairs from YAML such as gh's hosts.yml. This is a
 * line scanner, not a YAML parser: it reads scalar values on the key's own
 * line, which is how CLI tools write tokens.
 */
export function credentialEntriesFromYaml(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(?:-\s+)?(["']?)([A-Za-z0-9_.-]+)\1\s*:\s+(.+?)\s*$/.exec(line);
    if (!match || !isCredentialKey(match[2])) continue;
    const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')/.exec(match[3]);
    const value = quoted ? unquote(quoted[1]) : match[3].replace(/\s+#.*$/, "");
    entries.push([match[2], value]);
  }
  return entries;
}

/** Credential `key = "value"` pairs from TOML such as wrangler's config. */
export function credentialEntriesFromToml(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(["']?)([A-Za-z0-9_.-]+)\1\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/.exec(line);
    if (!match || !isCredentialKey(match[2])) continue;
    entries.push([match[2], unquote(match[3])]);
  }
  return entries;
}

/**
 * Armored private key files (envx keys, exported GPG subkeys). Each body line
 * becomes a literal, so a fragment such as `head -5 private.key` is redacted
 * even without the BEGIN line the token patterns key on. Public keys and
 * anything else yield nothing.
 */
export function credentialEntriesFromKeyFile(text) {
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(text)) {
    // A bare API key file (`~/.config/today/abliteration.key`, alex-0229): one
    // token on one line is that secret.
    const value = text.trim();
    return value.length >= 16 && /^[\x21-\x7e]+$/.test(value) ? [["API_KEY", value]] : [];
  }
  const entries = [];
  for (const line of text.split("\n")) {
    const body = line.trim();
    if (body.length >= 40 && /^[A-Za-z0-9+/=]+$/.test(body)) entries.push(["PRIVATE_KEY", body]);
  }
  return entries;
}

/**
 * All `[name, value]` pairs a credential file holds. Names may repeat. A
 * missing file (or a non-file) holds nothing; any other failure to read or
 * parse it throws, so the scrubber can retry rather than treat it as empty.
 */
export function readSecretEntries(file) {
  let stat;
  try {
    stat = statSync(file);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
  if (!stat.isFile()) return [];
  if (file.endsWith("/oauth-token")) {
    const value = readFileSync(file, "utf8").trim();
    return value ? [[OAUTH_NAME, value]] : [];
  }
  if (/\.(zsh|sh|bash)$/.test(file)) {
    const commented = commentedExports(file);
    let sourced;
    try {
      sourced = loadShellFile(file);
    } catch {
      // The commented exports were read without zsh, so they still count.
      throw new SecretLoadError(file, commented);
    }
    return [...sourced, ...commented];
  }
  if (/\.(json|toml|ya?ml|key|asc|pem)$/.test(file)) {
    const text = readFileSync(file, "utf8");
    // JSON.parse throws on a malformed file: a failed load, not an empty one.
    if (file.endsWith(".json")) return credentialEntriesFromJsonValue(JSON.parse(text));
    if (file.endsWith(".toml")) return credentialEntriesFromToml(text);
    if (/\.ya?ml$/.test(file)) return credentialEntriesFromYaml(text);
    return credentialEntriesFromKeyFile(text);
  }
  return [...loadDotenvFile(file)];
}

/**
 * A load that failed part-way. `entries` holds what was read anyway (the
 * commented exports of a shell file whose zsh failed). The message names the
 * file only.
 */
export class SecretLoadError extends Error {
  constructor(file, entries) {
    super(`could not load ${file}`);
    this.name = "SecretLoadError";
    this.entries = entries;
  }
}

/** {@link readSecretEntries}, but a failed read holds only what it got. */
export function loadSecretEntries(file) {
  try {
    return readSecretEntries(file);
  } catch (error) {
    return error instanceof SecretLoadError ? error.entries : [];
  }
}

/** Name -> value view of a credential file; the last value wins on repeats. */
export function loadSecretFile(file) {
  try {
    statSync(file);
  } catch {
    return new Map();
  }
  return new Map(loadSecretEntries(file));
}

/**
 * Expand `*` path segments (`accounts/*\/.credentials.json`). Missing
 * directories expand to nothing, so files that do not exist yet are harmless.
 */
export function expandSecretPaths(patterns) {
  const out = [];
  const expand = (base, segments) => {
    if (segments.length === 0) return out.push(base);
    const [segment, ...rest] = segments;
    if (!segment.includes("*")) return expand(join(base, segment), rest);
    const matcher = new RegExp(`^${segment.split("*").map(escapeRegExp).join(".*")}$`);
    let names = [];
    try {
      names = readdirSync(base).sort();
    } catch {
      return;
    }
    for (const name of names) if (matcher.test(name)) expand(join(base, name), rest);
  };
  for (const pattern of patterns) {
    if (!pattern.includes("*")) {
      out.push(pattern);
      continue;
    }
    const absolute = pattern.startsWith("/");
    expand(absolute ? "/" : "", pattern.split("/").filter(Boolean));
  }
  return out;
}

/** Whether a configured value is worth redacting by its literal text. */
export function isSecretValue(name, value) {
  if (typeof value !== "string" || value.length < MIN_VALUE_LENGTH) return false;
  if (SECRET_NAME.test(name)) return true;
  // Non-credential names in env files (ports, flags, paths) stay readable
  // unless the value itself is token-shaped.
  return (
    value.length >= 16 &&
    !value.startsWith("/") &&
    /^[A-Za-z0-9_\-+=/.]+$/.test(value) &&
    looksLikeToken(value)
  );
}

export function defaultSecretFiles(env = process.env) {
  if (env.SECRET_SCRUB_FILES != null)
    return env.SECRET_SCRUB_FILES.split(":").filter(Boolean);
  const home = homedir();
  const base = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  const state = env.PROXY_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(home, ".local/state"), "claude-codex-proxy");
  return [
    join(base, "oauth-token"),
    join(state, "accounts/*/oauth-token"),
    join(home, ".config/zsh/secrets.zsh"),
    join(home, ".config/spotlike/env"),
    join(home, ".config/gh/hosts.yml"),
    join(home, ".railway/config.json"),
    join(home, ".codex/auth.json"),
    join(home, ".local/state/today/codex-home/auth.json"),
    join(home, ".claude/.credentials.json"),
    join(home, ".local/state/claude-codex-proxy/accounts/*/.credentials.json"),
    join(home, ".config/.wrangler/config/default.toml"),
    join(home, ".config/agent-gate/client.json"),
    join(home, ".config/envx/keys/*/private.key"),
    // alex-0229: Today's abliteration.ai key (codex-model-router reads it).
    join(home, ".config/today/abliteration.key"),
    // agy-gate-route-key: dedicated bearer key for /native/v1/capabilities and /native/v1/admit*.
    join(home, ".config/hygiene-gate/key.env"),
    // native-claude-control-key: the daemon's bearer for the native engine routes.
    join(home, ".config/native-engine/key.env"),
  ];
}

/**
 * @param {{ files?: string[], refreshMs?: number, load?: (file: string) => Iterable<[string, string]>, now?: () => number, onLoadFailure?: (file: string) => void }} [options]
 */
export function createScrubber(options = {}) {
  const files = options.files ?? defaultSecretFiles();
  const refreshMs = options.refreshMs ?? 5000;
  const load = options.load ?? readSecretEntries;
  const now = options.now ?? Date.now;
  // Path only: an error from a parser can quote the file's contents.
  const onLoadFailure =
    options.onLoadFailure ??
    ((file) => console.warn(`[scrub] could not load ${file}; retrying on the next refresh`));
  // value -> names. Values are kept after rotation for the life of the
  // process, so a replayed transcript that still holds a retired token stays
  // redacted.
  const known = new Map();
  const labels = new Map();
  const stamps = new Map();
  // Files whose latest load threw -> { stamp, attemptAt }. They stay
  // unstamped so a later refresh reads them again: a stamp on a failed load
  // would leave their values unredacted until the file next changed. A load
  // runs on the request path and a shell load can block for its whole 5 s
  // timeout, so retries of unchanged failed files share one budget: one
  // retry per RETRY_EVERY_MS across all files, oldest attempt first. A file
  // that changed since it failed is read at once. Times are taken when a
  // load ends, not when it starts.
  const failing = new Map();
  let failureCount = 0;
  let retriedAt = -Infinity;
  let literal = null;
  let checkedAt = -Infinity;

  function stamp(file) {
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "missing";
    }
  }

  /** Load one file and learn its values. Returns whether any were new. */
  function loadFile(file, current) {
    let entries;
    let ok = true;
    try {
      entries = [...load(file)];
    } catch (error) {
      ok = false;
      // A partial load still teaches what it read; the file stays unstamped.
      entries = error instanceof SecretLoadError ? error.entries : [];
    }
    if (ok) {
      stamps.set(file, current);
      failing.delete(file);
    } else {
      failureCount++;
      // Forget the last good stamp: a later revert to that mtime and size
      // with new content must be read, not skipped as already loaded.
      stamps.delete(file);
      const wasFailing = failing.has(file);
      failing.set(file, { stamp: current, attemptAt: now() });
      if (!wasFailing) onLoadFailure(file);
    }
    let added = false;
    for (const [name, value] of entries) {
      if (!isSecretValue(name, value)) continue;
      const names = known.get(value) ?? new Set();
      if (names.has(name)) continue;
      names.add(name);
      known.set(value, names);
      labels.set(value, [...names].sort().join("|"));
      added = true;
    }
    return added;
  }

  function refresh() {
    if (now() - checkedAt < refreshMs) return;
    let changed = false;
    let retry = null;
    // Globs are re-expanded each refresh so a new account dir or key is seen.
    for (const file of expandSecretPaths(files)) {
      // Stat before reading: a change during the load is seen next refresh.
      const current = stamp(file);
      if (stamps.get(file) === current) continue;
      const failed = failing.get(file);
      if (failed && failed.stamp === current) {
        if (!retry || failed.attemptAt < retry.attemptAt) retry = { file, current, attemptAt: failed.attemptAt };
        continue;
      }
      if (loadFile(file, current)) changed = true;
    }
    if (retry && now() - retriedAt >= RETRY_EVERY_MS) {
      if (loadFile(retry.file, retry.current)) changed = true;
      retriedAt = now();
    }
    if (changed) {
      // Longest first so a value containing another is replaced whole.
      const values = [...known.keys()].sort((a, b) => b.length - a.length);
      literal = new RegExp(values.map(escapeRegExp).join("|"), "g");
    }
    // From the end of the refresh: a slow load must not make the next call
    // refresh (and maybe block) again straight away.
    checkedAt = now();
  }

  function scrub(text) {
    if (typeof text !== "string" || text.length < MIN_VALUE_LENGTH) return text;
    refresh();
    return scrubLoaded(text);
  }

  /** Scrub with the values already loaded; never refreshes. */
  function scrubLoaded(text) {
    if (typeof text !== "string" || text.length < MIN_VALUE_LENGTH) return text;
    let out = scrubOAuthAssignments(text);
    if (literal) out = out.replace(literal, (value) => `[REDACTED:${labels.get(value)}]`);
    out = redactTruncatedArmor(redactArmoredKeys(out));
    for (const [pattern, label] of PATTERNS)
      out = out.replace(pattern, `[REDACTED:${label}]`);
    out = out.replace(ASSIGNMENT, (whole, name, separator, value) =>
      name !== OAUTH_NAME && looksLikeToken(value) ? `${name}${separator}[REDACTED:${name}]` : whole,
    );
    return out;
  }

  /** Copy-on-write walk: returns the same object when nothing changed. */
  function scrubValue(value, key) {
    if (typeof value === "string") {
      if (key === OAUTH_NAME && isOAuthToken(value)) return OAUTH_MARKER;
      if (key === "encrypted_content" || value.startsWith("data:")) return value;
      return scrubLoaded(value);
    }
    if (Array.isArray(value)) {
      let copy = null;
      for (let index = 0; index < value.length; index++) {
        const next = scrubValue(value[index], key);
        if (next !== value[index]) {
          copy ??= value.slice();
          copy[index] = next;
        }
      }
      return copy ?? value;
    }
    if (value && typeof value === "object") {
      let copy = null;
      for (const name of Object.keys(value)) {
        // Tool schemas are static and large; credentials do not live there.
        if (name === "tools") continue;
        const next = scrubValue(value[name], name);
        if (next !== value[name]) {
          copy ??= { ...value };
          copy[name] = next;
        }
      }
      return copy ?? value;
    }
    return value;
  }

  return {
    scrub,
    // One refresh per request: a refresh per string could block on a slow
    // load several times in one request.
    scrubRequest: (request) => {
      refresh();
      return scrubValue(request, "");
    },
    /** Names only, for diagnostics. Never expose values. */
    names: () => {
      refresh();
      return [...new Set([...known.values()].flatMap((names) => [...names]))].sort();
    },
    /** Failed loads so far, and the files whose latest load failed. Paths only. */
    loadFailures: () => ({ count: failureCount, files: [...failing.keys()].sort() }),
  };
}

let shared = null;

/** Scrub a Responses request with the process-wide scrubber. */
export function scrubRequest(request) {
  if (process.env.SECRET_SCRUB_DISABLE === "1") return request;
  shared ??= createScrubber();
  return shared.scrubRequest(request);
}

export function scrubText(text) {
  if (process.env.SECRET_SCRUB_DISABLE === "1") return text;
  shared ??= createScrubber();
  return shared.scrub(text);
}
