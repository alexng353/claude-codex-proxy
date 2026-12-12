/**
 * Who may use Bubble's tools: Bubble's Today chat, checked the same way at the gym
 * MCP tool and at the local route it reaches.
 *
 * `by` is `chat:<engine>`, the engine (Codex) thread id Codex stamps on each MCP
 * call as `_meta.threadId`. Today replaces Bubble's engine whenever it refreshes
 * Bubble's memory, so the engine is resolved through Today's database to the chat
 * it belongs to now, like the ask path (`manual-rule` in hygiene-gate.ts), and only
 * Bubble's Today thread passes. Bubble's Today id is no engine, so a literal
 * `chat:<Bubble's Today id>` resolves to nothing and is refused: every Bubble
 * record names the engine that made it.
 *
 * Bubble runs on Forge. Another machine's Today database has no Forge engines, so
 * there every caller is refused. An unreadable database refuses too.
 */
import { ownerIn, readTodayThreads } from "./today-threads";

export const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
/** Codex engine thread id shape. */
const CODEX_ENGINE = /^[A-Za-z0-9._:-]{1,80}$/;
/** Antigravity engine thread id shape (`<64-hex profile sha256>/<lowercase uuid>`). */
const ANTIGRAVITY_ENGINE = /^[0-9a-f]{64}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What callingChat (hygiene-mcp.ts) and bubbleRefusal accept as an engine stamp. */
export function isValidEngineId(id: unknown): id is string {
  return typeof id === "string" && (CODEX_ENGINE.test(id) || ANTIGRAVITY_ENGINE.test(id));
}

export type Refusal = { statusCode: 403 | 503; error: string };

/** Null when `by` is Bubble; else the refusal, starting with `refusal` ("only Bubble may ..."). */
export function bubbleRefusal(by: unknown, refusal: string): Refusal | null {
  const engine = typeof by === "string" && by.startsWith("chat:") ? by.slice(5) : "";
  if (!isValidEngineId(engine)) return { statusCode: 403, error: refusal };
  let threads;
  try {
    threads = readTodayThreads();
  } catch (cause) {
    console.error("hygiene: Today database unreadable; Bubble-only call refused:", (cause as Error).message);
    return { statusCode: 503, error: `${refusal}: Today's database can't be read, so the calling chat can't be checked; nothing changed` };
  }
  if (ownerIn(threads, engine) === BUBBLE) return null;
  if (engine === BUBBLE)
    return { statusCode: 403, error: `${refusal}: chat:${BUBBLE} is Bubble's Today id, not the calling engine Codex stamps` };
  return { statusCode: 403, error: refusal };
}
