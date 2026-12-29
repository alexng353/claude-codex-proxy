import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The daemon's native-engine control bearer, for `/native/v1/*` (but the gate routes,
 * which take HYGIENE_GATE_KEY) and, during migration, the authority hops `/hygiene/native-gate` and
 * `/hygiene/native-delivery`.
 *
 * It is separate from PROXY_API_KEY because setting that one also makes every ordinary
 * model request need a bearer, which Codex and the router never send.
 *
 * When NATIVE_ENGINE_KEY is present in the environment it decides alone: empty or
 * whitespace-only fails closed with no fallback. When it is unset, PROXY_API_KEY is
 * used as before (it is unset on Forge and Arch, so that fails closed too).
 */
export const NATIVE_ENGINE_KEY_ENV = "NATIVE_ENGINE_KEY";

export function nativeEngineKey(): string | undefined {
  const key = process.env[NATIVE_ENGINE_KEY_ENV];
  if (key !== undefined) return key.trim().length > 0 ? key : undefined;
  const legacy = process.env.PROXY_API_KEY;
  return legacy && legacy.trim().length > 0 ? legacy : undefined;
}

/** True when `authorization` is exactly `Bearer <native engine key>`, compared in constant time. */
export function nativeEngineAuthorized(authorization: string | null): boolean {
  return matchesBearer(authorization, nativeEngineKey());
}

function matchesBearer(authorization: string | null, key: string | undefined): boolean {
  if (!key) return false;
  const expected = Buffer.from("Bearer " + key);
  const actual = Buffer.from(authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The follower can authenticate delivery without sending either local control key or the gate secret. */
export function nativeHopKey(): string | undefined {
  const key = process.env.HYGIENE_GATE_KEY;
  if (!key?.trim()) return undefined;
  return createHmac("sha256", key).update("today-native-hop-v1").digest("hex");
}

/** Authority first: retain the old bearer until every follower sends the derived credential. */
export function nativeHopAuthorized(authorization: string | null): boolean {
  return matchesBearer(authorization, nativeHopKey()) || nativeEngineAuthorized(authorization);
}
