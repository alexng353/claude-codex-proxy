/** Immutable item appeals. Call state-changing functions under the gate's flock. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isSidePrompt, outstanding, slotLabel, turnMetadata, type GateState } from "./hygiene";
import { evaluateGym, missLocks } from "./gym";

import { scrubText } from "./scrub.mjs";
import type { ResponsesRequest } from "./types";

export function isAskSideRequest(request: ResponsesRequest): boolean {
  const kind = turnMetadata(request).requestKind;
  return isSidePrompt(request) || (!!kind && kind !== "turn") || (Array.isArray(request.input) && request.input.some(item => item?.type === "compaction_trigger"));
}

export const ASK_OWNER = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
export const ASK_HEADER = "x-hygiene-ask-reservation";
export const APPROVED_ASK_PROMPT_SHA256 = "f4e38aa1aea63f4c56729c2b12fb6e2f15a7b6494cf307edd025e683a8af50b2";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const iso = (at: number) => new Date(at).toISOString();
const ID = /^[a-zA-Z0-9_-]{1,96}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export type AskState = "queued" | "delivery-uncertain" | "delivered" | "delivery-failed" | "ruling-incomplete" | "ruling-failed" | "ruled" | "stale";
export type AskFailure = "provider" | "binding" | "budget" | "bad-call" | "interrupted";
export type AskBinding = { version: 1; askId: string; deliveryId: string; generation: number; owner: string; engineId: string; turnId: string };
export type AskDelivery = { id: string; generation: number; at: string; result?: "delivered" | "uncertain" | "failed"; nextAttemptAt?: number; failedAt?: string; completedAt?: string; failure?: AskFailure; retiredReservationHashes?: string[]; reservation?: { hash: string; expiresAt: number; binding?: AskBinding; running?: boolean; leaseUntil?: number } };
export type ItemAsk = {
  id: string; slot: string; label: string; occurrence: string; verb: "cancel" | "move" | "excuse"; reason: string;
  at: string; origin: { thread: string; machine?: string }; state: AskState; generation: number; deliveries: AskDelivery[];
  nextRunAt?: number; outcome?: "excuse" | "refuse" | "stale"; decidedAt?: string; auditReason?: string;
  receipt?: string; handoff?: { id: string; deliveredAt?: string }; fallbackKey: string;
};
export type AskCommand = { kind: "submit"; slot: string; verb: ItemAsk["verb"]; reason: string } | { kind: "status" } | { kind: "retry"; id: string };
export function parseAsk(text: string): AskCommand | null {
  const own = text.trim();
  if (/^ASK STATUS$/i.test(own)) return { kind: "status" };
  const retry = /^ASK RETRY ([a-zA-Z0-9_-]{1,96})$/i.exec(own);
  if (retry) return { kind: "retry", id: retry[1] };
  const submit = /^ASK ([a-zA-Z0-9_/-]{1,160}) (cancel|move|excuse):\s*([^\r\n][\s\S]*)$/i.exec(own);
  if (!submit || !submit[3].trim() || submit[3].trim().length > 500) return null;
  return { kind: "submit", slot: submit[1], verb: submit[2].toLowerCase() as ItemAsk["verb"], reason: submit[3].trim() };
}

/** One exact approved file; no embedded fallback instructions. */
export function askInstructions(): { text: string; sha256: string; approved: boolean } {
  const bytes = readFileSync(process.env.HYGIENE_ASK_RULES_FILE ?? join(import.meta.dir, "hygiene-ask-ruling.txt"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== APPROVED_ASK_PROMPT_SHA256) throw new Error("ASK ruling instructions hash mismatch");
  return { text: bytes.toString("utf8"), sha256, approved: (!process.env.HYGIENE_ASK_APPROVED_SHA256 || process.env.HYGIENE_ASK_APPROVED_SHA256 === sha256) };
}
function rollout(now: number): { consumers: Array<{ machine: string; url: string }> } | null {
  try {
    const prompt = askInstructions();
    if (!prompt.approved || !process.env.PROXY_API_KEY || !process.env.HYGIENE_ASK_REQUIRED_CONSUMERS) return null;
    const required = process.env.HYGIENE_ASK_REQUIRED_CONSUMERS.split(",").map(s => s.trim()).filter(Boolean);
    if (!["forge/today", "arch/today"].every(id => required.includes(id)) || !["forge/proxy", "arch/proxy"].every(prefix => required.some(id => id.startsWith(prefix)))) return null;
    const receipt = JSON.parse(readFileSync(process.env.HYGIENE_ASK_ROLLOUT_FILE!, "utf8"));
    if (receipt.version !== 1 || receipt.e2e !== true || receipt.promptSha256 !== prompt.sha256 || !(Date.parse(receipt.expiresAt) > now)) return null;
    const consumers: Array<{ machine: string; url: string }> = [];
    for (const id of required) {
      const entry = receipt.consumers?.find((c: any) => c.id === id && c.capability === "restricted-ask-v1" && c.carrier === "reservation-header-v2");
      if (!entry) return null;
      if (!id.includes("/proxy")) continue;
      const machine = id.split("/")[0];
      if (entry.machine !== machine || typeof entry.url !== "string") return null;
      const url = new URL(entry.url);
      if (url.origin !== "http://127.0.0.1:3456" || url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
      const endpoint = url.origin;
      if (!consumers.some(c => c.machine === machine && c.url === endpoint)) consumers.push({ machine, url: endpoint });
    }
    return consumers.length ? { consumers } : null;
  } catch { return null; }
}
export function askIntakeEnabled(now: number): boolean {
  return process.env.HYGIENE_ASK_INTAKE === "1" && rollout(now) !== null;
}
export function askCapability(now: number) {
  let promptSha256: string | null = null;
  try { promptSha256 = askInstructions().sha256; } catch {}
  return { version: 1, capability: "restricted-ask-v1", carrier: "reservation-header-v2", promptSha256, intake: askIntakeEnabled(now), consumers: rollout(now)?.consumers ?? [] };
}
export const askPending = (ask: ItemAsk) => ask.state !== "ruled" && ask.state !== "stale";
export const askDelivery = (ask: ItemAsk) => ask.deliveries.find(d => d.generation === ask.generation)!;
function occurrence(state: GateState, slot: string): string {
  if (slot.startsWith("gym/")) {
    const plan = state.gym?.plans.find(p => `gym/${p.id}` === slot);
    return hash(JSON.stringify(plan && { id: plan.id, start: plan.start, createdAt: plan.createdAt, log: plan.log }));
  }
  if (slot.startsWith("penance/")) return state.debts.find(d => `penance/${d.id}` === slot)?.ruledAt ?? "";
  const moves = (state.moves ?? []).filter(move => move.slot === slot);
  return moves.length ? `${slot}/${hash(JSON.stringify(moves))}` : slot;
}
export function askEligibility(state: GateState, slot: string, now: number): string | null {
  if (slot.startsWith("penance/")) {
    const debt = state.debts.find(d => `penance/${d.id}` === slot);
    const ruled = Date.parse(debt?.ruledAt ?? "");
    if (!debt || debt.status !== "penance" || debt.penance?.paidAt || !Number.isFinite(ruled) || now - ruled > 12 * 3_600_000) return "A penance ask requires an unpaid penance within 12 hours of its ruling; no ask allowance used.";
  }
  return outstanding(state, now).some(s => s.slot === slot) ? null : "That exact occurrence is not outstanding; no ask allowance used.";
}
function newDelivery(ask: Pick<ItemAsk, "id" | "generation">, now: number): AskDelivery {
  return { id: `hygiene-ask-${ask.id}-${ask.generation}`, generation: ask.generation, at: iso(now) };
}
export function admitAsk(state: GateState, command: Extract<AskCommand, { kind: "submit" }>, origin: ItemAsk["origin"], key: string, now: number): { ask?: ItemAsk; text: string } {
  if (!UUID.test(origin.thread)) return { text: "An item ask requires a known originating chat; no ask allowance used." };
  const ineligible = askEligibility(state, command.slot, now);
  if (ineligible) return { text: ineligible };
  const reason = scrubText(command.reason);
  const same = state.asks?.find(a => a.state !== "stale" && a.slot === command.slot && a.occurrence === occurrence(state, command.slot));
  if (same) return { ask: same, text: same.reason === reason && same.verb === command.verb ? askReceipt(same) : `Ask ${same.id} is immutable; use ASK STATUS. No additional allowance used.` };
  const recent = (state.asks ?? []).filter(a => now - Date.parse(a.at) < 600_000);
  const last = recent.reduce((max, a) => Math.max(max, Date.parse(a.at)), 0);
  const retryAt = Math.max(last + 60_000, recent.length >= 3 ? Date.parse(recent[recent.length - 3].at) + 600_000 : 0);
  if (retryAt > now) return { text: `Item ask limit; retry at ${iso(retryAt)}. Message remains held; no ask allowance used.` };
  const id = randomUUID();
  const ask: ItemAsk = { id, slot: command.slot, label: slotLabel(command.slot, state), occurrence: occurrence(state, command.slot), verb: command.verb, reason, at: iso(now), origin, state: "queued", generation: 1, deliveries: [], fallbackKey: key };
  ask.deliveries.push(newDelivery(ask, now));
  (state.asks ??= []).push(ask);
  return { ask, text: `Ask queued for Bubble about ${ask.label} (${ask.id}). Still locked; no bypass used.` };
}
export function askReceipt(ask: ItemAsk): string {
  if (ask.receipt) return ask.receipt;
  if (ask.state === "ruling-failed") return `Ruling failed for ${ask.id} / ${ask.slot}; waiting for Bubble's ruling. Still locked.`;
  if (ask.state === "ruling-incomplete") return `Ruling incomplete for ${ask.id} / ${ask.slot}; automatic retry ${ask.generation}/3 at ${iso(ask.nextRunAt!)}. Still locked.`;
  if (ask.state === "delivery-failed") return `Ask ${ask.id} about ${ask.slot} not delivered; use ASK RETRY ${ask.id}. Still locked.`;
  return `Ask ${ask.id} about ${ask.slot} is pending a ruling. Still locked.`;
}
export function askStatusText(state: GateState): string { return state.asks?.length ? state.asks.slice(-20).map(askReceipt).join("\n") : "No item asks."; }
export function finishAsk(state: GateState, deliveryId: string, failure: AskFailure, now: number): ItemAsk | undefined {
  const ask = state.asks?.find(a => a.deliveries.some(d => d.id === deliveryId));
  if (!ask || !askPending(ask)) return ask;
  const delivery = ask.deliveries.find(d => d.id === deliveryId)!;
  if (delivery.generation !== ask.generation || delivery.failedAt || delivery.completedAt) return ask;
  delivery.failedAt = iso(now);
  delivery.failure = failure;
  if (delivery.reservation) delete delivery.reservation.running;
  if (ask.generation >= 4) {
    ask.state = "ruling-failed";
    ask.handoff ??= { id: `hygiene-ask-handoff-${ask.id}` };
  } else {
    ask.state = "ruling-incomplete";
    ask.nextRunAt = now + [60_000,120_000,240_000][ask.generation - 1];
  }
  return ask;
}
export function reconcileAsks(state: GateState, now: number): void {
  for (const ask of state.asks ?? []) {
    if (!askPending(ask)) continue;
    // DELAY pauses a still-required photo; MOVE changes its identity permanently.
    // Remove only DELAY for the requiredness check, retaining proof/skip/stop rules.
    const requiredState = state.delay?.until ? { ...state, delay: { ...state.delay, until: null } } : state;
    // A gym miss that can still lock is not settled, even when it doesn't lock this moment (its
    // make-up is running, or the Uplifting read is stale): the ask waits (askJobs sends nothing
    // meanwhile), resumes when the lock is back, and goes stale once the plan is made up,
    // skipped or past its 24 h.
    const held =
      ask.slot.startsWith("gym/") &&
      evaluateGym(state.gym, now).some((r) => `gym/${r.plan.id}` === ask.slot && (r.status === "making-up" || (r.status === "missed" && missLocks(r, now))));
    if ((!held && askEligibility(requiredState, ask.slot, now)) || ask.occurrence !== occurrence(state, ask.slot)) {
      ask.state = "stale"; ask.outcome = "stale"; ask.decidedAt = iso(now); ask.receipt = `Ask ${ask.id} for ${ask.slot} is stale; occurrence changed or no longer eligible.`; continue;
    }
    const delivery = askDelivery(ask);
    if (delivery.reservation && !delivery.reservation.binding && delivery.reservation.expiresAt <= now) finishAsk(state, delivery.id, "binding", now);
    if (delivery.reservation?.leaseUntil && delivery.reservation.leaseUntil <= now) finishAsk(state, delivery.id, "interrupted", now);
    if (ask.state === "delivered" && !delivery.reservation?.binding && now - Date.parse(delivery.at) > 86_400_000) finishAsk(state, delivery.id, "binding", now);
    if (ask.state === "ruling-incomplete" && ask.nextRunAt! <= now) {
      ask.generation++; ask.state = "queued"; delete ask.nextRunAt; ask.deliveries.push(newDelivery(ask, now));
    }
  }
}
export function askJobs(state: GateState, now: number, machine: string) {
  const jobs = machine !== "forge" ? [] : (state.asks ?? []).filter(a => askPending(a) && !askEligibility(state, a.slot, now) && ["queued", "delivery-uncertain"].includes(a.state) && (askDelivery(a).nextAttemptAt ?? 0) <= now).map(a => ({ deliveryId: askDelivery(a).id, askId: a.id, generation: a.generation, owner: ASK_OWNER, slot: a.slot, label: a.label, verb: a.verb, reason: a.reason, origin: a.origin, marker: `[hygiene-ask-delivery:${askDelivery(a).id}]` }));
  const handoffs = machine !== "forge" ? [] : (state.asks ?? []).filter(a => a.state === "ruling-failed" && a.handoff && !a.handoff.deliveredAt).map(a => ({ deliveryId: a.handoff!.id, owner: ASK_OWNER, text: `ASK ${a.id} ${a.slot}` }));
  return { version: 1, jobs, handoffs };
}
export function deliveryResult(state: GateState, id: string, result: "delivered" | "uncertain" | "failed", now: number): boolean {
  for (const ask of state.asks ?? []) {
    if (ask.handoff?.id === id) { if (result === "delivered") ask.handoff.deliveredAt ??= iso(now); return true; }
    const delivery = ask.deliveries.find(d => d.id === id);
    if (!delivery) continue;
    if (!askPending(ask) || delivery.generation !== ask.generation || delivery.failedAt || delivery.reservation?.binding) return true;
    if (delivery.result === "delivered") return true;
    delivery.result = result;
    ask.state = result === "delivered" ? "delivered" : result === "failed" ? "delivery-failed" : "delivery-uncertain";
    return true;
  }
  return false;
}
export function retryAsk(state: GateState, id: string, now: number): string {
  const ask = state.asks?.find(a => a.id === id);
  if (!ask) return "Unknown item ask; no allowance used.";
  const delivery = askDelivery(ask);
  if (ask.state === "delivery-failed" && now >= (delivery.nextAttemptAt ?? 0)) { ask.state = "queued"; delete delivery.result; delivery.nextAttemptAt = now + 60_000; }
  return askReceipt(ask);
}
export function reserveAsk(state: GateState, body: any, now: number) {
  const ask = state.asks?.find(a => askDelivery(a).id === body.deliveryId);
  if (!ask || !askPending(ask) || !["queued", "delivered", "delivery-uncertain"].includes(ask.state) || body.generation !== ask.generation || body.owner !== ASK_OWNER || body.machine !== "forge") return null;
  const delivery = askDelivery(ask);
  if (delivery.reservation?.binding || askEligibility(state, ask.slot, now)) return null;
  if (delivery.reservation) (delivery.retiredReservationHashes ??= []).push(delivery.reservation.hash);
  const reservationToken = randomBytes(32).toString("base64url");
  const expiresAt = now + 120_000;
  delivery.reservation = { hash: hash(reservationToken), expiresAt };
  return { version: 1, reservationToken, headerName: ASK_HEADER, expiresAt: iso(expiresAt) };
}
export function authorizeAsk(state: GateState, body: any, now: number): { ask?: ItemAsk; binding?: AskBinding; error?: string } {
  if (typeof body.reservationToken !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(body.reservationToken)) return { error: "Item ask pending; invalid reservation." };
  const digest = hash(body.reservationToken);
  const ask = state.asks?.find(a => a.deliveries.some(d => d.reservation?.hash === digest || d.retiredReservationHashes?.includes(digest)));
  if (!ask) return { error: "Item ask pending; invalid reservation." };
  const delivery = askDelivery(ask);
  const reservation = delivery.reservation;
  if (!askPending(ask) || !reservation || reservation.hash !== digest || delivery.failedAt || delivery.completedAt) return { ask, error: askReceipt(ask) };
  if (reservation.expiresAt <= now) { if (!reservation.binding) finishAsk(state, delivery.id, "binding", now); return { ask, error: askReceipt(ask) }; }
  if (!UUID.test(body.threadId ?? "") || body.promptCacheKey !== body.threadId || typeof body.turnId !== "string" || !ID.test(body.turnId)) { if (!reservation.binding) finishAsk(state, delivery.id, "binding", now); return { ask, error: askReceipt(ask) }; }
  const binding: AskBinding = { version: 1, askId: ask.id, deliveryId: delivery.id, generation: ask.generation, owner: ASK_OWNER, engineId: body.threadId, turnId: body.turnId };
  if (reservation.binding && JSON.stringify(reservation.binding) !== JSON.stringify(binding)) return { ask, error: askReceipt(ask) };
  reservation.binding ??= binding;
  reservation.leaseUntil ??= now + 120_000;
  ask.state = "delivered"; delivery.result = "delivered";
  return { ask, binding };
}
export function boundAsk(state: GateState, binding: AskBinding): ItemAsk | undefined {
  const ask = state.asks?.find(a => a.id === binding?.askId);
  return ask && askPending(ask) && ask.generation === binding.generation && JSON.stringify(askDelivery(ask).reservation?.binding) === JSON.stringify(binding) && !askDelivery(ask).failedAt ? ask : undefined;
}
export function recentAskStatus(state: GateState, ask: ItemAsk, now: number) {
  const rows: Array<Record<string, unknown>> = [];
  for (const a of state.asks ?? []) if (now - Date.parse(a.at) <= 86_400_000) rows.push({ at: a.at, kind: "ASK", slots: [a.slot], outcome: a.outcome ?? a.state, source: "ask" });
  for (const d of state.debts) if (now - Date.parse(d.ruledAt ?? d.at) <= 86_400_000) rows.push({ at: d.ruledAt ?? d.at, kind: d.ruledAt ? "ruling" : "BYPASS", slots: (d.items ?? []).filter(s => typeof s === "string").slice(0, 20), outcome: d.status, source: d.source === "move" ? "move" : d.bedtime || d.kind === "adult-filter" ? "phone" : "hygiene", ...(d.reasonClass === "gate_fault" || d.reasonClass === "other" ? { reasonClass: d.reasonClass } : {}) });
  rows.sort((a,b) => String(a.at).localeCompare(String(b.at)));
  return { askId: ask.id, slot: ask.slot, eligible: !askEligibility(state, ask.slot, now), locks: outstanding(state, now).map(s => s.slot), recent: rows.slice(-10), truncated: rows.length > 10 };
}
