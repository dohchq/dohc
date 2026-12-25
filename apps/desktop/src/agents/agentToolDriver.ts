import type { MemoryTurn } from "./agentMemory";
import type { AgentLaunchProfile, ProfileTool } from "./agentToolCatalog";
import type { ToolStores, ToolThread, ToolThreadList } from "./agentToolThreads";
import { claudeCodeDriver } from "./claudeCodeDriver";
import type { RunCopies } from "../workspaces/privateCopies";
import type { CodexConfigFiles } from "./codexRunConfig";
import { codexDriver } from "./codexDriver";
import { openCodeDriver } from "./openCodeDriver";

/** One run of a tool dohc starts with its own flags, as the runner has it before the tool adds anything. */
export interface ToolRun {
  profile: AgentLaunchProfile;
  // The agent's name from dohc's settings.
  agentName: string;
  rootPath: string;
  runId: string;
  logPath: string;
  platform: NodeJS.Platform;
  // A reply-only run: only dohc's reply tool, and none of the agent's own tools that write.
  readOnly: boolean;
  privateAsk?: boolean;
  // An automation-chained run (depth > 0), distinct from an owner self-test.
  chained?: boolean;
  // A Room's own run (depth 0). It uses its own dohc MCP server in place of
  // the person's dohc entries, and keeps their other servers.
  room?: boolean;
  shell: boolean;
  // Absent for a reply-only run.
  memory?: MemoryTurn;
  // The model the person picked for the message that started the run (agentModels.ts).
  model?: string;
  // Where the run may work in its workspace's private copies.
  copies?: RunCopies;
  env: NodeJS.ProcessEnv;
  // The run's dohc MCP server, started in cliBin.
  server: { command: string; args: string[]; cliBin: string };
  /**
   * Runs the profile's program once with `args` and no model call, and
   * returns its standard output. A program it can't resolve throws as it is;
   * a run that fails throws `failure`.
   */
  check(args: string[], env: NodeJS.ProcessEnv, failure: string): Promise<string>;
  // The person's Codex config files, which a Codex run reads (codexRunConfig.ts).
  codexConfigFiles?: () => CodexConfigFiles | null;
}

/** What a tool adds to one run. A refusal throws the words the person reads. */
export interface ToolLaunch {
  // The arguments after the program.
  args: string[];
  env: NodeJS.ProcessEnv;
  /** For a run that asks the tool itself first. The environment it returns is the run's. */
  confirm?(): Promise<NodeJS.ProcessEnv>;
  /** The last refusal, right before the agent starts. */
  beforeSpawn?(): void;
}

/** What dohc does with a tool on this computer: start its runs and read its own conversations. */
export interface AgentToolDriver {
  launch(run: ToolRun): Promise<ToolLaunch>;
  /**
   * The conversations a person started in the tool's own window in this
   * folder, newest first. Those another host runs, such as T3 Code, and those
   * dohc's own runs made, are left out, and so are the ids in `held`.
   */
  listThreads(
    rootPath: string,
    stores: ToolStores,
    options: { titleContains?: string; held: ReadonlySet<string> },
  ): Promise<ToolThreadList>;
  /**
   * One conversation in this folder by its id, or null when the tool has none.
   * With `startedInTool`, only one `listThreads` would list.
   */
  findThread(
    rootPath: string,
    id: string,
    stores: ToolStores,
    startedInTool: boolean,
  ): Promise<ToolThread | null>;
}

const DRIVERS: Record<ProfileTool, AgentToolDriver> = {
  claude: claudeCodeDriver,
  codex: codexDriver,
  opencode: openCodeDriver,
};

export function agentToolDriver(tool: ProfileTool): AgentToolDriver {
  return DRIVERS[tool];
}
