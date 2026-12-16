import { z } from "zod";
import type { ProbeOutput } from "./agentToolProbe";
import { AgentModelId, withRunModel } from "./agentModels";
import { claudeCodeTool } from "./claudeCodeTool";
import { codexTool } from "./codexTool";
import { openCodeTool } from "./openCodeTool";

// The tools dohc starts with its own flags.
export const PROFILE_TOOLS = ["claude", "codex", "opencode"] as const;
export type ProfileTool = (typeof PROFILE_TOOLS)[number];

export const AgentModel = z.object({ tool: z.enum(PROFILE_TOOLS), id: AgentModelId });
export type AgentModel = z.infer<typeof AgentModel>;

// A tool's own id for a conversation: a UUID in Claude Code and Codex, and
// `ses_` and 26 letters and digits in OpenCode.
export const ToolSessionId = z.union([z.uuid(), z.string().regex(/^ses_[0-9A-Za-z]{26}$/u)]);

/** What dohc knows about a tool it detects. Settings and the renderer read it, so it needs no Node. */
export interface AgentToolCard {
  id: AgentToolId;
  name: string;
  command: string;
  authArgs: readonly string[];
  permissions: string;
  /** Whether the tool's sign-in check, run with authArgs, says it is signed in. */
  auth(output: ProbeOutput): AgentToolDetection["auth"];
}

/** A tool dohc starts with its own flags. Its Node side is its driver (agentToolDriver.ts). */
export interface ProfileToolCard extends AgentToolCard {
  id: ProfileTool;
  /** The line under the command field: what dohc adds when it starts the command. */
  hint: string;
  /** The oldest version dohc starts, or null for any version the tool prints. */
  minVersion: string | null;
  /** The first rule of this tool's that the person's own flags break, after the shared rules. */
  flagsProblem(flags: readonly string[]): string | null;
  /** The arguments after the program. `own` is already empty for a read-only run. */
  arguments(run: {
    own: readonly string[];
    runArguments: readonly string[];
    readOnly: boolean;
    shell: boolean;
    memory?: { sessionId: string; resume: boolean };
  }): string[];
  /** The name of dohc's MCP server in a run. */
  serverName: string;
  /** What the run's prompt says about the workspace's instruction files. */
  instructions: string;
  /** The workspace folder and launch flags pick the tool's thread, so changing them starts a new one. */
  threadFollowsLaunch: boolean;
  /** On Windows, the run leaves the app execution alias folders out of its PATH. */
  skipsWindowsAppAliases: boolean;
  /** The end of a resumed run's log, which this tool wrote, says it no longer has `threadId`. */
  threadMissing(logEnd: string, threadId: string): boolean;
  /** The id this tool gave a new thread, from the start of its log. Absent: dohc's own id stands. */
  namedThread?(logStart: string): string | null;
}

const PROFILE_TOOL_CARDS: Record<ProfileTool, ProfileToolCard> = {
  claude: claudeCodeTool,
  codex: codexTool,
  opencode: openCodeTool,
};

export function profileTool(tool: ProfileTool): ProfileToolCard {
  return PROFILE_TOOL_CARDS[tool];
}

const profileCard = (tool: string): ProfileToolCard | undefined =>
  (PROFILE_TOOLS as readonly string[]).includes(tool)
    ? PROFILE_TOOL_CARDS[tool as ProfileTool]
    : undefined;

export const AgentLaunchProfile = z
  .object({
    tool: z.enum(PROFILE_TOOLS),
    executable: z
      .string()
      .min(1)
      .max(2048)
      .refine(
        (value) => /^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(value) && !/[\r\n\0]/u.test(value),
        "Choose an absolute executable path.",
      ),
    // The person's own flags, at most as long as a typed command.
    arguments: z
      .array(z.string().refine((value) => !/[\r\n\0]/u.test(value)))
      .max(2048)
      .refine((values) => values.join(" ").length <= 4096)
      .optional(),
  })
  .strict()
  .refine((profile) => ownFlagsProblem(profile) === null);
export type AgentLaunchProfile = z.infer<typeof AgentLaunchProfile>;

// The first rule the person's own flags break. Saving and each run refuse
// them. Own flags start with a flag, so none is read as a subcommand. A bare
// -- would turn dohc's flags after them into prompt text. Each tool then has
// its own rules.
export function ownFlagsProblem(profile: {
  tool: string;
  arguments?: readonly string[];
}): string | null {
  const flags = profile.arguments ?? [];
  if (flags.length > 0 && !/^-[^-]|^--./u.test(flags[0]!))
    return "The first word after the program must be a flag, such as --model.";
  if (flags.includes("--")) return "Its flags cannot include a bare --.";
  return profileCard(profile.tool)?.flagsProblem(flags) ?? null;
}

// How dohc starts an agent: a tool it knows, or the person's own command.
export const AgentLaunch = z.union([
  AgentLaunchProfile,
  z
    .object({
      command: z
        .string()
        .max(4096)
        .refine((value) => value.trim().length > 0, "Enter the command that starts your agent."),
    })
    .strict(),
]);
export type AgentLaunch = z.infer<typeof AgentLaunch>;

export function launchProfile(launch: AgentLaunch): AgentLaunchProfile | undefined {
  return "tool" in launch ? launch : undefined;
}

/**
 * What a typed command saves. Only detection picks a tool's program, so a
 * command keeps the current profile only while it starts that same program.
 * The rest are the person's own flags. Any other command runs as typed.
 */
export function launchFromCommand(
  command: string,
  current?: AgentLaunchProfile,
): AgentLaunch | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  let tokens: string[];
  try {
    tokens = tokenizeRunnerCommand(trimmed);
  } catch {
    return { command: trimmed };
  }
  const [executable = "", ...flags] = tokens;
  if (!current || executable !== current.executable) return { command: trimmed };
  const profile = AgentLaunchProfile.safeParse({
    tool: current.tool,
    executable,
    ...(flags.length > 0 ? { arguments: flags } : {}),
  });
  return profile.success ? profile.data : { command: trimmed };
}

/** Why a typed command that starts the tool's own program can't keep its profile, or null. */
export function commandFlagsProblem(command: string, current?: AgentLaunchProfile): string | null {
  if (!current) return null;
  try {
    const [executable, ...flags] = tokenizeRunnerCommand(command.trim());
    return executable === current.executable
      ? ownFlagsProblem({ tool: current.tool, arguments: flags })
      : null;
  } catch {
    return null;
  }
}

/** The line under a command field: what dohc adds when it starts the command. */
export function launchCommandHint(launch: AgentLaunch | null): string {
  const profile = launch ? launchProfile(launch) : undefined;
  return profile
    ? profileTool(profile.tool).hint
    : "dohc runs this command as typed. The conversation arrives through stdin.";
}
export type AgentToolId = "claude" | "codex" | "opencode" | "cursor";

// What a person reads when Restricted Mode holds an agent back: main's
// notice and the band in Chats.
export const AGENTS_RESTRICTED_MESSAGE =
  "In Restricted Mode, dohc does not start agents in this workspace.";

// dohc checks a tool's minVersion in Settings and again before each run.
export function supportsAgentProfile(tool: AgentToolId, version: string | null): boolean {
  const card = profileCard(tool);
  if (!card) return false;
  const least = card.minVersion;
  if (least === null) return version !== null;
  if (!version) return false;
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  const [minMajor, minMinor, minPatch] = least.split(".").map(Number) as [number, number, number];
  return major !== minMajor
    ? major > minMajor
    : minor !== minMinor
      ? minor > minMinor
      : patch >= minPatch;
}

// dohc detects Cursor but does not start it yet.
const cursorTool = {
  id: "cursor",
  name: "Cursor",
  command: "cursor-agent",
  authArgs: ["status", "--format", "json"],
  permissions: "Not supported in dohc yet",
  auth(output) {
    try {
      const value: unknown = JSON.parse(output.stdout);
      if (typeof value === "object" && value !== null && "isAuthenticated" in value) {
        if (value.isAuthenticated === true && output.exitCode === 0) return "signed-in";
        if (value.isAuthenticated === false) return "signed-out";
      }
    } catch {
      /* Older versions may not support JSON status. */
    }
    return "unknown";
  },
} as const satisfies AgentToolCard;

export const AGENT_TOOLS = [
  claudeCodeTool,
  codexTool,
  openCodeTool,
  cursorTool,
] as const satisfies readonly AgentToolCard[];

// runArguments holds what one run adds: the dohc MCP server it replies
// through and anything else its tool needs. The person's own flags come right
// after the subcommand, so where they set an option dohc sets too, dohc's
// later one wins. A reply-only run leaves them out, as it leaves out the
// person's saved approvals and hooks. A model picked for the run replaces
// the one the person's flags set, and a reply-only run takes it too.
export function agentProfileArguments(
  profile: AgentLaunchProfile,
  runArguments: readonly string[] = [],
  readOnly = false,
  shell = false,
  memory?: { sessionId: string; resume: boolean },
  model?: string,
): string[] {
  const own = readOnly ? [] : (profile.arguments ?? []);
  return profileTool(profile.tool).arguments({
    own: model === undefined ? own : withRunModel(profile.tool, own, model),
    runArguments,
    readOnly,
    shell,
    memory,
  });
}

// Double quotes group, and a backslash escapes only a double quote or
// another backslash, so a Windows path reads as typed.
export function tokenizeRunnerCommand(command: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let inDoubleQuotes = false;
  let tokenStarted = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (character === '"') {
      inDoubleQuotes = !inDoubleQuotes;
      tokenStarted = true;
      continue;
    }
    if (character === "\\") {
      const next = command[index + 1];
      if (next === '"' || next === "\\") {
        token += next;
        tokenStarted = true;
        index += 1;
        continue;
      }
    }
    if (/\s/u.test(character) && !inDoubleQuotes) {
      if (tokenStarted) {
        tokens.push(token);
        token = "";
        tokenStarted = false;
      }
      continue;
    }
    token += character;
    tokenStarted = true;
  }
  if (inDoubleQuotes) {
    throw new Error("Runner command has an unterminated double quote.");
  }
  if (tokenStarted) tokens.push(token);
  if (tokens.length === 0 || !tokens[0]) {
    throw new Error("Configure a runner command before dispatching.");
  }
  return tokens;
}

// The text tokenizeRunnerCommand reads back as value. A backslash doubles
// only beside another backslash, before a double quote, or at the end.
function quoteRunnerToken(value: string): string {
  const escaped = value.replace(/\\+(?="|$)|\\{2,}|"/gu, (match) =>
    match === '"' ? '\\"' : match.repeat(2),
  );
  return value === "" || /[\s"]/u.test(value) ? `"${escaped}"` : escaped;
}

/** The command a person reads and edits. For a profile, dohc's own flags stay out of it. */
export function launchCommand(launch: AgentLaunch): string {
  return "tool" in launch
    ? [launch.executable, ...(launch.arguments ?? [])].map(quoteRunnerToken).join(" ")
    : launch.command.trim();
}

export const AgentToolDetection = z
  .object({
    tool: z.enum(["claude", "codex", "opencode", "cursor"]),
    executable: z.string().max(2048).nullable(),
    version: z.string().max(200).nullable(),
    auth: z.enum(["signed-in", "signed-out", "credentials-found", "unknown"]),
    probe: z.enum(["detected", "not-found", "failed"]),
  })
  .strict();
export type AgentToolDetection = z.infer<typeof AgentToolDetection>;

export const AgentToolsResult = z
  .object({
    workingDirectory: z.string().min(1).max(32768),
    tools: z.array(AgentToolDetection).max(4),
  })
  .strict();
export type AgentToolsResult = z.infer<typeof AgentToolsResult>;
