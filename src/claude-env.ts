/** Subscription subprocesses must not inherit API billing, another login, the gate route key or the native-engine key. */
export const STRIPPED_ENV = ["CLAUDECODE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "HYGIENE_GATE_KEY", "NATIVE_ENGINE_KEY"];

/**
 * CLI 2.1.302: MAX_THINKING_TOKENS selects disabled, but the model catalogue
 * otherwise promotes it to adaptive (Ijs/tJe). The capability override permits
 * the explicit disabled field. DISABLE_THINKING must be absent: it omits that
 * field too, letting the server choose its default. Server acceptance of the
 * override is a separate deployment check.
 */
export const THINKING_OFF_ENV: Record<string, string> = {
  CLAUDE_CODE_MODEL_CAPABILITIES: "-rejects_disabled_thinking",
  MAX_THINKING_TOKENS: "0",
};

/**
 * The child environment for `effort`: thinking off for "none" (Today's memory
 * summaries), and for every other effort without those variables, so a value the
 * proxy itself inherited never turns thinking off for a request that asked for it.
 * Workers and prediction forks both launch through it.
 */
export function withThinkingEnv(
  env: Record<string, string | undefined>,
  effort: string | undefined,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const key of [
    ...Object.keys(THINKING_OFF_ENV),
    "CLAUDE_CODE_DISABLE_THINKING",
    "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING",
  ]) delete out[key];
  return effort === "none" ? { ...out, ...THINKING_OFF_ENV } : out;
}
