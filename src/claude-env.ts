/** Subscription subprocesses must not inherit API billing or another login. */
export const STRIPPED_ENV = ["CLAUDECODE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"];

/** What turns Claude Code's thinking off: the CLI's --effort has no level for it. */
export const THINKING_OFF_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_THINKING: "1",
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
  for (const key of Object.keys(THINKING_OFF_ENV)) delete out[key];
  return effort === "none" ? { ...out, ...THINKING_OFF_ENV } : out;
}
