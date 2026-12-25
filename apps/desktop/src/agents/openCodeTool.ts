import type { ProfileToolCard } from "./agentToolCatalog";

// The name of the MCP server and the agent an OpenCode run gets. A person's
// own `dohc` server, from adding dohc to OpenCode, keeps its name.
export const OPENCODE_RUN_NAME = "dohc-run";

// The only flags of the person's own an OpenCode run takes. OpenCode keeps
// every copy of a repeated flag, so one that dohc sets too would break the run.
const OPENCODE_OWN_FLAG = /^(-m|--model|--variant|--thinking)(=|$)/u;

export const openCodeTool = {
  id: "opencode",
  name: "OpenCode",
  command: "opencode",
  authArgs: ["auth", "list", "--pure"],
  permissions:
    "Edits files in the workspace and its private copies, and uses dohc's tools without asking. Commands follow the Commands setting. Other actions are refused.",
  auth(output) {
    const text = `${output.stdout}\n${output.stderr}`.replace(/\x1b\[[0-9;]*m/gu, "");
    // Stored provider credentials do not prove that a provider will accept them.
    return output.exitCode === 0 && /\b[1-9]\d* credentials?\b/u.test(text)
      ? "credentials-found"
      : "unknown";
  },
  hint: "dohc adds its reply tool and permissions. The conversation arrives through stdin. Flags you add apply only to runs you start.",
  // The one whose settings and permissions dohc's runs were checked against.
  minVersion: "1.19.6",
  flagsProblem(flags) {
    if (flags.some((flag) => flag.startsWith("-") && !OPENCODE_OWN_FLAG.test(flag)))
      return "Its flags can only be --model, --variant, and --thinking.";
    if (/^(-m|--model|--variant)$/u.test(flags.at(-1) ?? ""))
      return "Its last flag needs a value after it.";
    // OpenCode reads a repeated flag as a list, and a run then fails.
    const names = flags
      .filter((flag) => flag.startsWith("-"))
      .map((flag) => flag.split("=")[0]!.replace(/^-m$/u, "--model"));
    return new Set(names).size < names.length ? "Each of its flags can appear only once." : null;
  },
  // An OpenCode run gets its server and rules through its environment
  // (openCodeDriver.ts). Each event it prints names its session.
  arguments: ({ own, runArguments, memory }) => [
    "run",
    ...own,
    "--format",
    "json",
    "--agent",
    OPENCODE_RUN_NAME,
    ...(memory?.resume ? ["--session", memory.sessionId] : []),
    ...runArguments,
  ],
  serverName: OPENCODE_RUN_NAME,
  instructions:
    "If the workspace has an AGENTS.md file at its root, read it first and follow it. If it has none, do the same with a CLAUDE.md file there. ",
  threadFollowsLaunch: false,
  skipsWindowsAppAliases: false,
  // OpenCode's words name no session, and it says them before its first event.
  threadMissing: (logEnd, threadId) =>
    threadId.startsWith("ses_") &&
    logEnd.includes("Session not found") &&
    !/^\{"type":"/mu.test(logEnd),
  namedThread: (logStart) =>
    /^\{"type":"[a-z_]+","timestamp":\d+,"sessionID":"(ses_[0-9A-Za-z]{26})"/mu.exec(
      logStart,
    )?.[1] ?? null,
} as const satisfies ProfileToolCard;
