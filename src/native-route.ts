import { timingSafeEqual } from "node:crypto";
import { isUnavailable, listAccounts, pickAccount } from "./accounts";
import { credentialStatus } from "./auth-health";
import { finish, prepare } from "./native-turns";
import { permitClose, permitProbe, permitRequest, type PermitBody } from "./hygiene-gate";
import { remoteGate } from "./hygiene-remote";
import { scrubText } from "./scrub.mjs";
import { refuseNonlocal } from "./pins";
import { claimThreadAccount, threadPin } from "./sessions";

function authorized(request: Request): boolean {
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

const SHA256 = /^[0-9a-f]{64}$/;
/** A permit request's body, checked; null when malformed (dhg3 §4.2). */
function permitBody(body: any): PermitBody | null {
  if (!body || (body.kind !== "release" && body.kind !== "lookup")) return null;
  if (body.thread !== undefined && (typeof body.thread !== "string" || !body.thread || body.thread.length > 256)) return null;
  const members = body.members ?? [];
  const shas = body.shas ?? [];
  if (!Array.isArray(members) || members.length > 64 || !Array.isArray(shas) || shas.length > 64) return null;
  if (!members.every((m: any) => typeof m?.evalId === "string" && m.evalId.length > 0 && m.evalId.length <= 1024)) return null;
  if (!shas.every((s: unknown) => typeof s === "string" && SHA256.test(s))) return null;
  return {
    kind: body.kind,
    ...(body.thread ? { thread: body.thread } : {}),
    ...(typeof body.epoch === "number" ? { epoch: body.epoch } : {}),
    members: members.map((m: any) => ({ evalId: m.evalId, outageForward: m.outageForward === true })),
    shas,
  };
}

/** The permit routes (dhg3 §3.2, §4.2, §4.3). Nothing calls them before M7. */
async function handlePermitRoute(request: Request, path: string): Promise<Response | null> {
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  if (!["/native/v1/admit/permit", "/native/v1/admit/permit/commit", "/native/v1/admit/permit/abort", "/native/v1/admit/probe"].includes(path))
    return null;
  // Q3: a follower hops to the authority; that hop comes with M3.
  if (remoteGate()) return reply({ error: "Not the gate authority" }, 409);
  const body = await request.json().catch(() => null);
  try {
    if (path === "/native/v1/admit/probe") return reply(await permitProbe());
    if (path === "/native/v1/admit/permit") {
      const parsed = permitBody(body);
      return parsed ? reply(await permitRequest(parsed)) : reply({ error: "Invalid permit request" }, 400);
    }
    if (typeof body?.permit !== "string" || !body.permit || body.permit.length > 256) return reply({ error: "Invalid permit id" }, 400);
    return reply(await permitClose(body.permit));
  } catch (error) {
    console.error("native: permit route failed:", (error as Error).message);
    return reply({ error: "Gate state unavailable" }, 503);
  }
}

export async function handleNativeRoute(request: Request, url: URL, peer?: string): Promise<Response> {
  const reply = (body: unknown, status = 200) => Response.json(body, { status });
  if (process.env.PROXY_NATIVE_ENGINE !== "1") return reply({ error: "Not found" }, 404);
  const refusal = refuseNonlocal(request, url, peer, "Native engine");
  if (refusal) return refusal;
  if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  if (!authorized(request)) return reply({ error: "Native engine daemon authentication required" }, 401);
  const permit = await handlePermitRoute(request, url.pathname);
  if (permit) return permit;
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
