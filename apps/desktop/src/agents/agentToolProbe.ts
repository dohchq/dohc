import { posix, win32 } from "node:path";
import { isInside, isInsideOrUnknownSync, type ContainmentStat } from "../security/pathContainment";
import {
  AGENT_TOOLS,
  PROFILE_TOOLS,
  type AgentToolDetection,
  type AgentToolId,
} from "./agentToolCatalog";

export interface ProbeOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}
export interface AgentProbeDependencies {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  workspaceRoot: string;
  realPath(path: string): string | null;
  stat: ContainmentStat;
  isExecutable(path: string): boolean;
  signal: AbortSignal;
  run(executable: string, args: readonly string[], signal: AbortSignal): Promise<ProbeOutput>;
  codexMayRunWithoutLogin(): boolean;
  // The version an executable reports. Without it, detection runs `--version`.
  version?(tool: AgentToolId, executable: string, signal: AbortSignal): Promise<string | null>;
}

// Only tools dohc can start are probed. Cursor's launcher alone takes seconds,
// and a tool dohc can't run has nothing to offer in Settings.
const PROBED_TOOLS = AGENT_TOOLS.filter((tool) =>
  (PROFILE_TOOLS as readonly string[]).includes(tool.id),
);

// Only absolute PATH entries and known user install locations participate.
// A workspace-local executable must never shadow an installed tool in a probe.
export function agentExecutableCandidates(
  tool: AgentToolId,
  deps: Pick<AgentProbeDependencies, "platform" | "env" | "home">,
): string[] {
  const windows = deps.platform === "win32";
  const path = windows ? win32 : posix;
  const entry = AGENT_TOOLS.find((item) => item.id === tool)!;
  const directories = (deps.env.Path ?? deps.env.PATH ?? "")
    .split(windows ? ";" : ":")
    .map((value) => value.replace(/^"(.*)"$/u, "$1"))
    .filter((value) => path.isAbsolute(value));
  directories.push(path.join(deps.home, ".local", "bin"));
  if (windows) {
    if (deps.env.APPDATA) directories.push(path.join(deps.env.APPDATA, "npm"));
    if (deps.env.LOCALAPPDATA)
      directories.push(path.join(deps.env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin"));
    if (deps.env.LOCALAPPDATA) directories.push(path.join(deps.env.LOCALAPPDATA, "cursor-agent"));
    if (deps.env.NVM_SYMLINK) directories.push(deps.env.NVM_SYMLINK);
  } else {
    directories.push(
      "/usr/local/bin",
      "/opt/homebrew/bin",
      path.join(deps.home, ".opencode", "bin"),
      path.join(deps.home, ".volta", "bin"),
      path.join(deps.home, ".npm-global", "bin"),
    );
  }
  if (deps.env.NVM_BIN) directories.push(deps.env.NVM_BIN);
  if (deps.env.VOLTA_HOME) directories.push(path.join(deps.env.VOLTA_HOME, "bin"));
  const extensions = windows
    ? (deps.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .filter((ext) => /^\.(exe|com|cmd|bat)$/iu.test(ext))
    : [""];
  const candidates = directories
    .filter((dir) => path.isAbsolute(dir))
    .flatMap((dir) => extensions.map((ext) => path.join(dir, `${entry.command}${ext}`)));
  if (tool === "cursor") {
    candidates.push(
      ...extensions.map((ext) => path.join(deps.home, ".local", "bin", `agent${ext}`)),
    );
  }
  return [...new Set(candidates)];
}

// The version a tool's --version printed, never its free-form output.
export function parseToolVersion(stdout: string): string | null {
  return /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/u.exec(stdout)?.[0] ?? null;
}

export function parseAgentAuth(tool: AgentToolId, output: ProbeOutput): AgentToolDetection["auth"] {
  return AGENT_TOOLS.find((item) => item.id === tool)!.auth(output);
}

export async function probeAgentTools(deps: AgentProbeDependencies): Promise<AgentToolDetection[]> {
  deps.signal.throwIfAborted();
  const path = deps.platform === "win32" ? win32 : posix;
  const canonicalWorkspace = deps.realPath(deps.workspaceRoot);
  const roots = [canonicalWorkspace ?? deps.workspaceRoot, deps.workspaceRoot];
  // Exact matches first, so stored spellings never need a stat.
  const exactlyInside = (candidate: string) =>
    roots.some((root) => isInside(root, candidate, path));
  const mayBeInside = (candidate: string) =>
    roots.some((root) => isInsideOrUnknownSync(root, candidate, deps.stat, path));
  const installedExecutable = (candidate: string): boolean => {
    if (!canonicalWorkspace || !path.isAbsolute(canonicalWorkspace) || exactlyInside(candidate))
      return false;
    if (!deps.isExecutable(candidate)) return false;
    const canonical = deps.realPath(candidate);
    return (
      canonical !== null &&
      path.isAbsolute(canonical) &&
      !exactlyInside(canonical) &&
      !mayBeInside(candidate) &&
      !mayBeInside(canonical)
    );
  };
  const reportedVersion = async (tool: AgentToolId, executable: string) => {
    if (deps.version) return deps.version(tool, executable, deps.signal);
    const output = await deps.run(executable, ["--version"], deps.signal);
    return output.exitCode === 0 ? parseToolVersion(output.stdout) : null;
  };
  // Join every started probe before reporting cancellation, so no probe outlives detection.
  const probes = await Promise.allSettled(
    PROBED_TOOLS.map(async (tool): Promise<AgentToolDetection> => {
      const executable = agentExecutableCandidates(tool.id, deps).find(installedExecutable) ?? null;
      const result: AgentToolDetection = {
        tool: tool.id,
        executable,
        version: null,
        auth: "unknown",
        probe: executable ? "failed" : "not-found",
      };
      if (!executable) return result;
      // Version and sign-in are checked side by side. Both settle before
      // detection returns, and a failed sign-in check keeps the version.
      const [version, auth] = await Promise.allSettled([
        reportedVersion(tool.id, executable),
        tool.authArgs ? deps.run(executable, tool.authArgs, deps.signal) : null,
      ]);
      if (version.status === "rejected") {
        if (!deps.signal.aborted) throw version.reason;
        return result;
      }
      if (!version.value) return result;
      result.version = version.value;
      result.probe = "detected";
      try {
        if (auth.status === "fulfilled" && auth.value)
          result.auth = parseAgentAuth(tool.id, auth.value);
        // Codex reports only a saved login. A key or another provider can still reach a model.
        if (tool.id === "codex" && result.auth === "signed-out" && deps.codexMayRunWithoutLogin())
          result.auth = "unknown";
      } catch {
        result.auth = "unknown";
      }
      return result;
    }),
  );
  deps.signal.throwIfAborted();
  return probes.map((probe) => {
    if (probe.status === "rejected") throw probe.reason;
    return probe.value;
  });
}
