const AGENT_SECRET = "DOHC_AGENT_SECRET";

// Whether one of the person's own MCP entries, as Codex, Claude Code or
// OpenCode spells it, runs dohc's MCP server as an agent they run: it names
// dohc-mcp or the dohc CLI's mcp, or it carries an agent secret. A Room's
// run leaves those out and keeps the person's other servers.
export function runsDohcMcp(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const { command, args, env, environment, env_vars } = entry as Record<string, unknown>;
  const words = [command, args]
    .flat()
    .filter((word): word is string => typeof word === "string")
    .map((word) =>
      (word.toLowerCase().split(/[\\/]/u).at(-1) ?? "").replace(/\.(cmd|exe|mjs|cjs|js)$/u, ""),
    );
  const carries = (vars: unknown) =>
    Array.isArray(vars)
      ? vars.includes(AGENT_SECRET)
      : typeof vars === "object" && vars !== null && AGENT_SECRET in vars;
  return (
    words.some((word) => word.startsWith("dohc-mcp")) ||
    (words.includes("dohc") && words.includes("mcp")) ||
    carries(env) ||
    carries(environment) ||
    carries(env_vars)
  );
}
