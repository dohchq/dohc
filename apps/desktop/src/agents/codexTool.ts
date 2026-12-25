import type { ProfileToolCard } from "./agentToolCatalog";

// The run's own dohc MCP server, named apart from the person's own servers so
// Codex keeps their settings separate.
export const CODEX_RUN_NAME = "dohc-run";

const setsCodexFolder = (flag: string) => /^(-C|--cd)(=|$)|^-C./u.test(flag);

export const codexTool = {
  id: "codex",
  name: "Codex",
  command: "codex",
  authArgs: ["login", "status"],
  permissions:
    "Workspace-write sandbox, which also covers this workspace's private copies. Runs without approval prompts.",
  auth(output) {
    const text = `${output.stdout}\n${output.stderr}`.replace(/\x1b\[[0-9;]*m/gu, "");
    // Codex 0.164 and later say "API key configured" for a saved API key.
    if (output.exitCode === 0 && /Logged in using |API key configured/u.test(text))
      return "signed-in";
    if (/Not logged in/iu.test(text)) return "signed-out";
    return "unknown";
  },
  hint: "dohc adds its reply tool and sandbox. The conversation arrives through stdin. Flags you add apply only to runs you start, and can change what dohc adds.",
  // Any version Codex prints.
  minVersion: null,
  flagsProblem: () => null,
  // runArguments carries the run's sandbox and trust (codexRunConfig.ts). A
  // read-only run gets only the run's dohc server from it, and loads none of
  // the person's saved command rules. `codex mcp list` takes no
  // --ignore-rules, so it stays out of runArguments. Codex prints events with
  // --json. Its other output repeats the prompt, the whole thread, into the run log.
  arguments: ({ own, runArguments, readOnly, memory }) => [
    "exec",
    ...own,
    // If the person's last flag needs a value, it takes this one, which dohc
    // sets again next.
    ...(own.length === 0 ? [] : ["--config=approval_policy=never"]),
    "--config",
    "approval_policy=never",
    // Without --cd, Codex resumes in the folder the conversation last ran in.
    // It refuses a second one, so the person's own folder wins.
    ...(memory?.resume
      ? [...(own.some(setsCodexFolder) ? [] : ["--cd", "."]), "resume", memory.sessionId]
      : []),
    ...runArguments,
    ...(readOnly ? ["--ignore-rules"] : []),
    "--skip-git-repo-check",
    // A remembering run keeps dohc's chats out of Codex's memories of the person's other work.
    // Codex applies --config after --disable, and the last --config wins over the person's own.
    ...(memory ? ["--config", "features.memories=false"] : ["--ephemeral"]),
    "--json",
    "-",
  ],
  serverName: CODEX_RUN_NAME,
  instructions:
    "If the workspace has an AGENTS.override.md file at its root, read it first and follow it. If it has none, do the same with an AGENTS.md file there. ",
  // Codex keeps a thread's folders from its first run.
  threadFollowsLaunch: true,
  // Codex's Windows sandbox cannot start an app execution alias, such as the
  // Microsoft Store's pwsh.exe, so its shell resolves to an installed PowerShell instead.
  skipsWindowsAppAliases: true,
  threadMissing: (logEnd, threadId) =>
    logEnd.includes(`no rollout found for thread id ${threadId}`),
  // Codex's first event names the thread it saved.
  namedThread: (logStart) =>
    /"type":"thread\.started","thread_id":"([0-9a-f-]{36})"/u.exec(logStart)?.[1] ?? null,
} as const satisfies ProfileToolCard;
