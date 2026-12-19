import { fenceAskRequest } from "./hygiene-gate";
import { ASK_HEADER } from "./hygiene-ask";
import { executeReservedAsk } from "./hygiene-ask-executor";
import { handleNativeRoute } from "./native-route";
import { nativeEngineAuthorized } from "./native-key";
import { handleAdmitRoute } from "./hygiene-admit";
import { handlePredictionRoute } from "./prediction-route";
import { accountStatus, usageHeaders } from "./accounts";
import { withAgentInstructions } from "./agent-identity";
import { handleAgentNamesRoute } from "./agent-names";
import { errorCategory, runClaude } from "./claude";
import { noteBlockedTasks } from "./blocked-tasks";
import { API_PREFIX, handleHygieneApi } from "./hygiene-api";
import { gateRequest, handleHygieneRoute } from "./hygiene-gate";
import {
  DEFER_HEADER,
  issueOutageTicket,
  receiveOutageTicket,
  GATE_ONLY_HEADER,
  HOP_HEADER,
  MACHINE_HEADER,
  loopResponse,
  remoteGate,
} from "./hygiene-remote";
import { PerpetualWaitAborted, perpetualStatus, preparePerpetualWaiting } from "./perpetual";
import { healthInfo } from "./handoff";
import { refuseNonlocal, handlePinsRoute } from "./pins";
import { preparePlateActivity } from "./plate-activity";
import { validateRequest } from "./request";
import { responseObject, streamResponse } from "./responses";
import { scrubRequest } from "./scrub.mjs";
import { noteReaderRun, scheduleSweep, wallToolCalls } from "./scratch-wall";
import { preloadSkills } from "./skill-preload";
import type { ProxyOutput, ResponsesRequest } from "./types";
import { lastZoneCheck } from "./zone-check";

const json = (value: unknown, status = 200) => Response.json(value, { status });
const error = (message: string, status = 400, code?: string) =>
  json({ error: { message, type: "invalid_request_error", ...(code ? { code } : {}) } }, status);

const modelCatalog = ["opus", "sonnet", "haiku"].map((model, index) => ({
  slug: model,
  display_name: `Claude ${model[0].toUpperCase()}${model.slice(1)}`,
  description: `Claude Code ${model} alias through the local subscription proxy`,
  default_reasoning_level: "none",
  supported_reasoning_levels: [],
  shell_type: "unified_exec",
  visibility: "list",
  supported_in_api: true,
  priority: 3 - index,
  availability_nux: null,
  upgrade: null,
  support_verbosity: false,
  default_verbosity: null,
  supports_parallel_tool_calls: true,
  apply_patch_tool_type: "freeform",
  include_skills_usage_instructions: true,
  include_plugin_usage_instructions: true,
  include_apps_usage_instructions: true,
  node_repl_auto_review_required: false,
  node_repl_disabled: false,
  supports_search_tool: true,
  truncation_policy: { mode: "bytes", limit: 100_000 },
  supports_image_detail_original: true,
  context_window: model === "haiku" ? 200_000 : 1_000_000,
  experimental_supported_tools: [],
  input_modalities: ["text", "image"],
  base_instructions:
    "You are a coding agent. Follow the instructions and use every supplied Codex tool when needed. Codex tools are available even when they are not registered as native tools in the underlying model runtime.",
}));

function authorized(request: Request): boolean {
  const apiKey = process.env.PROXY_API_KEY;
  if (!apiKey) return true;
  return request.headers.get("authorization") === `Bearer ${apiKey}`;
}

/** A reply the proxy writes itself (the hygiene gate), shaped like Claude's. */
const syntheticOutput = (text: string): ProxyOutput => ({
  text,
  toolCalls: [],
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
});

/**
 * The router's question for GPT turns: forward (possibly rewritten) or answer
 * with this response object. Claude turns are gated inside /v1/responses.
 */
async function hygieneGateEndpoint(request: Request, deferred = false): Promise<Response> {
  // A follower asking a follower: the remotes point at each other.
  if (request.headers.has(HOP_HEADER) && remoteGate()) return loopResponse();
  let body: ResponsesRequest;
  try {
    body = validateRequest(await request.json());
  } catch (cause) {
    return error((cause as Error).message);
  }
  // A follower proxy names its machine (validated where the hold is stored).
  const machine = request.headers.has(HOP_HEADER) ? request.headers.get(MACHINE_HEADER) ?? undefined : undefined;

  if (
    deferred &&
    (!request.headers.has(HOP_HEADER) ||
      !request.headers.has(GATE_ONLY_HEADER) ||
      !nativeEngineAuthorized(request.headers.get("authorization")))
  )
    return error("Authenticated gate-only hop required", 403);
  if (request.headers.has(ASK_HEADER)) {
    await fenceAskRequest(body);
    return json({ action: "respond", response: responseObject({ model: body.model, input: [] }, syntheticOutput("Item ask pending; this consumer cannot execute restricted rulings. Still locked.")), text: "Item ask pending; this consumer cannot execute restricted rulings. Still locked." });
  }
  const decision = await gateRequest(body, { machine, deferOutageDelivery: deferred });
  // Another proxy following this gate asks for the decision alone; it preloads its own skills
  // and keeps its own copy of the request when nothing changed.
  if (request.headers.has(GATE_ONLY_HEADER))
    return json(
      decision.action === "respond"
        ? { action: "respond", text: decision.text, ...(decision.restrictedAsk ? { restrictedAsk: true } : {}) }
        : {
            action: "forward",
            ...(decision.request === body ? {} : { request: decision.request }),
            ...(decision.gateUnavailable ? { gateUnavailable: true } : {}),
            ...(decision.gateUnavailable && deferred ? { deliveryTicket: issueOutageTicket(decision.request) } : {}),
          },
    );
  if (decision.action === "respond")
    return json({ action: "respond", response: responseObject(decision.restrictedAsk ? { model: body.model, input: [] } : body, syntheticOutput(decision.text)) });
  try {
    // GPT turns get a named chat's identity line in their instructions here (agent-identity.ts).
    const prepared = withAgentInstructions(preloadSkills(decision.request));
    return json(prepared === body ? { action: "forward" } : { action: "forward", request: prepared });
  } catch (cause) {
    // The router fails open on HTTP errors. A normal synthetic response keeps a
    // selected chat from reaching the model without its required skill.
    return json({ action: "respond", response: responseObject(body, syntheticOutput((cause as Error).message)) });
  }
}

/** `peer` is the socket's remote address (Bun's `server.requestIP`); /pins answers loopback peers only. */
export async function handleRequest(request: Request, peer?: string): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET")
    return json({ ...healthInfo(), zone: lastZoneCheck() });
  // Tailscale Serve exposes this port for Cairn. Anything that came through a
  // proxy hop may reach only the separately authenticated hygiene API.
  const forwarded = request.headers.has("x-forwarded-for") || request.headers.has("tailscale-user-login");
  const hygieneApi = await handleHygieneApi(request, url);
  if (hygieneApi) return hygieneApi;
  if (forwarded) return error(`Only ${API_PREFIX} is reachable from outside this machine`, 403);
  // dhg3 §1.1: before handleNativeRoute, which answers 404 without PROXY_NATIVE_ENGINE.
  const admit = await handleAdmitRoute(request, url, peer);
  if (admit) return admit;
  if (url.pathname.startsWith("/native/v1/")) return handleNativeRoute(request, url, peer);
  // Pins also accept their private token and validate the local HTTP envelope.
  const pins = await handlePinsRoute(request, url, peer);
  if (pins) return pins;
  const agentNames = await handleAgentNamesRoute(request, url, peer);
  if (agentNames) return agentNames;
  const prediction = await handlePredictionRoute(request, url, peer);
  if (prediction) return prediction;
  // The native authority hops take the native-engine key (native-key.ts), never
  // PROXY_API_KEY, so they come before the general check.
  if (["/hygiene/native-delivery", "/hygiene/native-gate"].includes(url.pathname)) {
    if (process.env.PROXY_NATIVE_ENGINE !== "1") return error("Not found", 404);
    const refusal = refuseNonlocal(request, url, peer, "Native hygiene authority", true);
    if (refusal) return refusal;
    if (
      !nativeEngineAuthorized(request.headers.get("authorization")) ||
      !request.headers.has(HOP_HEADER) ||
      remoteGate()
    )
      return error("Authenticated authority hop required", 403);

    if (request.method !== "POST") return error("Method not allowed", 405);
    if (url.pathname === "/hygiene/native-gate") {
      if (request.headers.get(DEFER_HEADER) !== "1") return error("Delivery mode required", 400);
      return hygieneGateEndpoint(request, true);
    }
    const body = await request.json().catch(() => null);
    if (
      typeof body?.ticket !== "string" ||
      body.ticket.length !== 36 ||
      !Array.isArray(body.keys) ||
      !body.keys.every((k: unknown) => typeof k === "string")
    )
      return error("Invalid delivery ticket", 400);
    try {
      return receiveOutageTicket(body.ticket, body.keys)
        ? json({ ok: true })
        : error("Unknown delivery ticket", 404);
    } catch {
      return error("Delivery marker persistence pending", 503);
    }
  }
  if (!authorized(request)) return error("Invalid API key", 401);
  if (url.pathname.startsWith("/hygiene/asks/v1/")) {
    if (!process.env.PROXY_API_KEY) return error("ASK administration requires a configured API key", 403);
    if (request.headers.has("origin")) return error("ASK administration refuses browser requests", 403);
  }
  if (url.pathname === "/accounts" && request.method === "GET")
    return json({ accounts: accountStatus() });
  if (url.pathname.startsWith("/perpetual/") && request.method === "GET") {
    const status = perpetualStatus(decodeURIComponent(url.pathname.slice("/perpetual/".length)));
    return status ? json(status) : error("No open perpetual chat with that id", 404);
  }
  if (url.pathname === "/hygiene/gate" && request.method === "POST")
    return hygieneGateEndpoint(request);
  const hygiene = await handleHygieneRoute(request, url);
  if (hygiene) return hygiene;
  if (url.pathname === "/v1/models" && request.method === "GET") {
    return json({
      models: modelCatalog,
      object: "list",
      data: modelCatalog.map((model) => ({
        id: model.slug,
        object: "model",
        created: 0,
        owned_by: "anthropic-subscription",
      })),
    });
  }
  if (url.pathname !== "/v1/responses" || request.method !== "POST")
    return error("Not found", 404);

  try {
    // Redact before anything else sees the request: prompts, cache hashes,
    // stored sessions, and Claude itself.
    const body = scrubRequest(validateRequest(await request.json()));
    const reservation = request.headers.get(ASK_HEADER);
    if (reservation !== null) {
      const receipt = await executeReservedAsk(body, reservation, request.signal);
      const response = responseObject({ model: body.model, input: [] }, syntheticOutput(receipt));
      return body.stream ? streamResponse(response) : json(response);
    }
    // Locked hygiene gate: answer here and never start Claude.
    const gate = await gateRequest(body);
    if (gate.action === "respond") {
      const response = responseObject(gate.restrictedAsk ? { model: body.model, input: [] } : body, syntheticOutput(gate.text));
      return body.stream ? streamResponse(response) : json(response);
    }
    // Counts Claude children told their encrypted task is unreadable. Without one
    // in the input this is a pure check; any recording runs after this request.
    void noteBlockedTasks(gate.request);
    // A reader with a declared scratch root: its run starts at first sight (scratch-wall.ts).
    noteReaderRun(gate.request);
    // Plate dashboard activity rides along on Alex's newest message (scoped threads only).
    const activity = await preparePlateActivity(gate.request);
    // Perpetual chats (src/perpetual) replace history with a summary view;
    // every other request goes to Claude exactly as before.
    const prepared = preloadSkills(activity.request);
    const perpetual = await preparePerpetualWaiting(prepared, { signal: request.signal });
    const claude = perpetual ? await perpetual.run(runClaude, request.signal) : await runClaude(prepared);
    // Scratch wall: a declared reader's /tmp writes are refused, and after its final
    // answer its /tmp leftovers are reported (never moved), off the request path.
    // Chats without a declared root: unchanged.
    const output = wallToolCalls(gate.request, claude);
    scheduleSweep(gate.request, output);
    activity.commit();
    const response = responseObject(body, output);
    const reply = body.stream ? streamResponse(response) : json(response);
    for (const [name, value] of Object.entries(usageHeaders(output.account)))
      reply.headers.set(name, value);
    // Claude's real tokens for callers that account per call (Today's memory
    // summaries); the body keeps its visible estimate. Non-streaming replies only:
    // Codex reads streams and never needs it. Perpetual chats also run summary
    // turns of their own that this request's tally does not hold, so none there.
    if (!body.stream && !perpetual && output.realUsage)
      reply.headers.set("x-proxy-usage", JSON.stringify(output.realUsage));
    return reply;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    // A handoff (alex-0230): 503 so Codex retries, reaching the copy that has the chat.
    const status = message.startsWith("Unsupported Claude")
      ? 400
      : cause instanceof PerpetualWaitAborted
        ? 503
        : 502;
    // The message may be CLI stderr; `code` is a fixed category word a caller can log
    // (today-daemon's memory summaries, memory-summary-haiku-502).
    return error(message, status, status === 502 ? errorCategory(cause) : undefined);
  }
}
