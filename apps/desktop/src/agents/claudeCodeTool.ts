import type { ProfileToolCard } from "./agentToolCatalog";

// Claude Code flags that read a file or folder.
const CLAUDE_PATH_FLAGS = new Set([
  "--settings",
  "--mcp-config",
  "--plugin-dir",
  "--add-dir",
  "--system-prompt-file",
  "--append-system-prompt-file",
  "--agents",
  "--debug-file",
]);

// In a rule, // starts at the top of the disk, and a Windows drive is a folder there.
function copyRules(copiesFolder: string) {
  const path = copiesFolder
    .replaceAll("\\", "/")
    .replace(/^([a-z]):/iu, (_, drive: string) => `/${drive.toLowerCase()}`);
  const inCopy = (files: string) => `/${path}/*/${files}`;
  return {
    allowed: [`Read(${inCopy("**")})`, `Edit(${inCopy("**")})`],
    refused: [`Edit(${inCopy(".dohc/**")})`, `Edit(${inCopy(".codex/**")})`],
  };
}

export const claudeCodeTool = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  authArgs: ["auth", "status"],
  permissions:
    "Edits files in the workspace and its private copies, and uses dohc's tools without asking. Commands follow the Commands setting. Other actions use your Claude permissions; approval requests are denied.",
  auth(output) {
    try {
      const value: unknown = JSON.parse(output.stdout);
      if (typeof value === "object" && value !== null && "loggedIn" in value) {
        if (value.loggedIn === true && output.exitCode === 0) return "signed-in";
        if (value.loggedIn === false) return "signed-out";
      }
    } catch {
      /* An unreadable probe is not evidence of sign-out. */
    }
    return "unknown";
  },
  hint: "dohc adds its reply tool. The conversation arrives through stdin. Flags you add apply only to runs you start, and can change what dohc adds.",
  minVersion: "2.1.316",
  // A last path flag would take dohc's next argument as a path in the workspace.
  flagsProblem: (flags) =>
    CLAUDE_PATH_FLAGS.has(flags.at(-1) ?? "")
      ? "Its last flag needs a file or folder after it."
      : null,
  // A Claude Code run loads only the person's own Claude Code settings, none from the workspace.
  // In CLI rules, / anchors at the primary working directory. Bare Edit matches every path.
  // mcp__dohc allows every tool the run's dohc server offers.
  // A read-only run has only the built-in tools that read and only the run's
  // dohc server. --restricted drops the person's settings files too, and with
  // them their hooks and plugins; --disable-slash-commands drops their skills.
  // On Windows, Claude Code runs commands through a separate PowerShell tool.
  arguments: ({ own, runArguments, readOnly, shell, memory, privateAsk, copiesFolder }) => [
    "-p",
    ...own,
    // If the person's last flag needs a value, it takes this one, which dohc
    // sets again later. A path flag can't be last.
    ...(own.length === 0 ? [] : ["--setting-sources=user"]),
    "--permission-prompts",
    "none",
    ...(memory
      ? [memory.resume ? "--resume" : "--session-id", memory.sessionId]
      : ["--no-session-persistence"]),
    "--setting-sources",
    "user",
    ...runArguments,
    ...(readOnly
      ? [
          "--strict-mcp-config",
          "--restricted",
          "--disable-slash-commands",
          "--tools",
          privateAsk ? "" : "Read,Grep,Glob",
          "--allowedTools",
          "mcp__dohc",
        ]
      : [
          "--allowedTools",
          "Edit(/**)",
          ...(copiesFolder === undefined ? [] : copyRules(copiesFolder).allowed),
          "mcp__dohc",
          ...(shell ? ["Bash", "PowerShell"] : []),
          "--disallowedTools",
          "Edit(/.dohc/**)",
          "Edit(/.codex/**)",
          ...(copiesFolder === undefined ? [] : copyRules(copiesFolder).refused),
        ]),
  ],
  serverName: "dohc",
  instructions:
    "If the workspace has a CLAUDE.md or .claude/CLAUDE.md file, or an AGENTS.md file, at its root, read them first and follow them. ",
  threadFollowsLaunch: false,
  skipsWindowsAppAliases: false,
  threadMissing: (logEnd, threadId) =>
    logEnd.includes(`No conversation found with session ID: ${threadId}`),
} as const satisfies ProfileToolCard;
