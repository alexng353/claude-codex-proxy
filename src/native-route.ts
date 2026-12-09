import { timingSafeEqual } from "node:crypto";
import { isUnavailable, listAccounts, pickAccount } from "./accounts";
import { credentialStatus } from "./auth-health";
import { finish, prepare } from "./native-turns";
import { scrubText } from "./scrub.mjs";
import { refuseNonlocal } from "./pins";
import { claimThreadAccount, threadPin } from "./sessions";

/** The daemon's bearer (PROXY_API_KEY), compared in constant time. */
export function nativeAuthorized(request: Request): boolean {
  const key = process.env.PROXY_API_KEY;
  if (!key) return false;
  const expected = Buffer.from("Bearer " + key);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function select(thread: string, optIn: boolean, model: unknown) {
  if (!optIn) return { engine: "proxy", reason: "chat did not opt in" };
  if (typeof model !== "string" || !model.startsWith("claude-"))
    return { engine: "proxy", reason: "model is not Claude" };
  const previous = threadPin(thread);
  const account = previous ? listAccounts().find((a) => a.name === previous.account) : pickAccount();
  if (!account || isUnavailable(account)) return { engine: "proxy", reason: "account unavailable" };
  const credentials = credentialStatus(account);
  if (credentials.authMode !== "login") return { engine: "proxy", reason: "token-only account" };
  if (credentials.state !== "present") return { engine: "proxy", reason: "login unavailable" };
  if (claimThreadAccount(thread, account.name) !== account.name)
    return { engine: "proxy", reason: "account pin changed" };
  return { engine: "native", account: account.name, reason: "login-backed account" };
}

// MCP results can contain arbitrary object keys, including "tools". None of
// those fields are static Responses tool schemas exempt from inspection.
function scrubResult(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubResult);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [scrubText(key), scrubResult(item)]),
    );
  return value;
}

// The admit and permit routes (/native/v1/admit*) are dispatched before this one (hygiene-admit.ts).
export async function handleNativeRoute(request: Request, url: URL, peer?: string): Promise<Response> {
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  if (process.env.PROXY_NATIVE_ENGINE !== "1") return reply({ error: "Not found" }, 404);
  const refusal = refuseNonlocal(request, url, peer, "Native engine");
  if (refusal) return refusal;
  if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  if (!nativeAuthorized(request)) return reply({ error: "Native engine daemon authentication required" }, 401);
  if (url.pathname === "/native/v1/scrub") {
    if (process.env.SECRET_SCRUB_DISABLE === "1")
      return reply({ error: "Native result scrubbing unavailable" }, 503);
    try {
      const body = await request.json();
      if (!body || !Object.hasOwn(body, "result")) return reply({ error: "Missing MCP result" }, 400);
      return reply({ result: scrubResult(body.result) });
    } catch {
      return reply({ error: "Native result could not be scrubbed" }, 400);
    }
  }
  if (url.pathname === "/native/v1/chats/select") {
    const body = await request.json().catch(() => null);
    if (
      typeof body?.thread !== "string" ||
      !body.thread ||
      body.thread.length > 256 ||
      typeof body.optIn !== "boolean"
    )
      return reply({ error: "Invalid native chat selection" }, 400);
    return reply(select(body.thread, body.optIn, body.model));
  }
  if (url.pathname === "/native/v1/turns/prepare" || url.pathname === "/native/v1/turns/finish") {
    const body = await request.json().catch(() => null);
    if (
      ![body?.dispatch, body?.thread].every(
        (id) => typeof id === "string" && id.length > 0 && id.length <= 256,
      )
    )
      return reply({ error: "Invalid native dispatch identifiers" }, 400);
    try {
      return url.pathname.endsWith("/prepare")
        ? await prepare(body.thread, body.dispatch, body.request)
        : await finish(body.thread, body.dispatch, body.lease, body.outcome, body.failure);
    } catch {
      return reply({ error: "Native turn could not be processed" }, 503);
    }
  }
  return reply({ error: "Not found" }, 404);
}
