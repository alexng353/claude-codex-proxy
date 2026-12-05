/** The ASK path never enters normal enrichment, sessions, tools or response logging. */
import { runIsolatedClaude } from "./claude";
import { askInstructions, isAskSideRequest, type AskBinding, type ItemAsk } from "./hygiene-ask";
import { askOperation, fenceAskRequest } from "./hygiene-gate";
import { requestTools, toolDescriptors } from "./request";
import type { ResponseInputItem, ResponsesRequest, ResponseTool } from "./types";

const tools: ResponseTool[] = [
  { type: "function", name: "hygiene_status", description: "Read the bounded status for this item ask.", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { type: "function", name: "hygiene_ask_rule", description: "Excuse or refuse this exact stored item ask.", parameters: { type: "object", properties: { id: { type: "string" }, verdict: { type: "string", enum: ["excuse", "refuse"] }, reason: { type: "string", minLength: 1, maxLength: 300 } }, required: ["id", "verdict", "reason"], additionalProperties: false } },
];
const pending = "Item ask pending a ruling. Still locked.";

/** The final request is built afresh on every hop, after all follower/input preservation. */
function providerRequest(ask: ItemAsk, snapshot: unknown, history: ResponseInputItem[]): ResponsesRequest {
  const instructions = askInstructions();
  if (!instructions.approved) throw new Error("ASK instructions are not approved");
  const request: ResponsesRequest = {
    model: "haiku",
    instructions: instructions.text,
    tools,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ kind: "GATED ITEM ASK", locked: true, ask: { id: ask.id, slot: ask.slot, label: ask.label, verb: ask.verb, reason: ask.reason, origin: ask.origin }, status: snapshot }) }] }, ...history],
  };
  const descriptors = toolDescriptors(requestTools(request));
  if (descriptors.length !== 2 || descriptors.some(d => !["hygiene_status", "hygiene_ask_rule"].includes(d.proxyName))) throw new Error("ASK tool registry mismatch");
  return request;
}
export async function executeReservedAsk(request: ResponsesRequest, reservationToken: string, signal?: AbortSignal): Promise<string> {
  if (isAskSideRequest(request)) return await fenceAskRequest(request) ?? pending;
  let binding: AskBinding | undefined;
  let ownsRun = false;
  let failure: "provider" | "binding" | "budget" | "bad-call" | "interrupted" = "binding";
  const timeout = AbortSignal.timeout(90_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const meta = request.client_metadata ?? {};
    const authorized = await askOperation("authorize", { reservationToken, promptCacheKey: request.prompt_cache_key, threadId: meta.thread_id, turnId: meta.turn_id });
    if (authorized.status !== 200) {
      if (authorized.body?.recognitionNeeded) return await fenceAskRequest(request) ?? pending;
      return authorized.body?.error ?? pending;
    }
    binding = authorized.body.binding;
    const indexed = await askOperation("index", { deliveryId: binding!.deliveryId, engineId: binding!.engineId });
    if (indexed.status !== 200) throw new Error("ASK denial index unavailable");
    const claimed = await askOperation("claim", { binding });
    if (claimed.status !== 200) return claimed.body?.error ?? pending;
    ownsRun = true;
    const ask = claimed.body.ask as ItemAsk;
    let snapshot = claimed.body.snapshot;
    const history: ResponseInputItem[] = [];
    failure = "provider";
    for (let hop = 0; hop < 4; hop++) {
      abort.throwIfAborted();
      // No normal worker lookup, native resume, plate, skills, identity or memory enrichment.
      const output = await runIsolatedClaude(providerRequest(ask, snapshot, history), abort);
      abort.throwIfAborted();
      if (!output.toolCalls.length) { failure = "bad-call"; break; }
      if (output.toolCalls.length > 2) { failure = "bad-call"; break; }
      for (const call of output.toolCalls) {
        if (!["hygiene_status", "hygiene_ask_rule"].includes(call.name)) { failure = "bad-call"; break; }
        let args: any;
        try { args = JSON.parse(call.arguments); } catch { failure = "bad-call"; break; }
        if (!args || typeof args !== "object" || Array.isArray(args)) { failure = "bad-call"; break; }
        const allowed = call.name === "hygiene_status" ? [] : ["id", "verdict", "reason"];
        if (Object.keys(args).some(k => !allowed.includes(k))) { failure = "bad-call"; break; }
        const result = await askOperation(call.name === "hygiene_status" ? "status" : "rule", { ...args, binding });
        if (call.name === "hygiene_ask_rule" && result.status === 200 && typeof result.body.receipt === "string") return result.body.receipt;
        if (result.status !== 200) { failure = "bad-call"; break; }
        if (call.name === "hygiene_status") snapshot = result.body;
        history.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: call.arguments }, { type: "function_call_output", call_id: call.callId, output: JSON.stringify(result.body) });
      }
      if (failure === "bad-call") break;
      failure = "budget";
    }
  } catch {
    if (timeout.aborted) failure = "budget";
    else if (signal?.aborted) failure = "interrupted";
  }
  if (binding && ownsRun) {
    const result = await askOperation("finish", { deliveryId: binding.deliveryId, failure });
    return result.body?.receipt ?? result.body?.error ?? pending;
  }
  return pending;
}
