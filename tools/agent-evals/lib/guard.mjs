#!/usr/bin/env node
// A PreToolUse hook that keeps a sample inside its own folder. Samples have a real shell with no
// permission prompts, so this turns away a call that names another part of this computer, stops
// processes by name, starts a virtual machine or container, or reaches another computer. Those
// would outlive the sample. The runner lists every call it turned away.

import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

const plain = (path) =>
  path
    .replace(/\\+/g, "/")
    .replace(/^\/([a-z])\//i, "$1:/")
    .toLowerCase();

const PRIVATE =
  /(?:[a-z]:[\\/]+|\/[a-z]\/)(?:users|w)(?:[\\/]+[^\s"'`;|&<>()*?$]*)?|\/(?:Users|home)\/[^\s"'`;|&<>()*?$]*/gi;
const STOPS_OTHERS =
  /\btaskkill\b|\bStop-Process\b|\bpkill\b|\bkillall\b|\bshutdown\b|\bschtasks\b|\breg(?:\.exe)?\s+(?:add|delete)\b/i;
const AT_START = String.raw`(?:^|[;&|(\n]\s*|\b(?:do|then|exec|sudo|nohup|timeout \S+)\s+|\b\w+=\S*\s+)`;
const STARTS_MACHINES = new RegExp(
  `${AT_START}(?:colima|limactl|docker|podman|nerdctl|multipass|orbctl|orb|vagrant|wsl(?:\\.exe)?|container)\\s+(?!-{0,2}(?:version|help)\\b)`,
);
const OTHER_COMPUTERS = new RegExp(
  `${AT_START}(?:ssh|scp|sftp|mosh|(?!(?:pnpm|npm|bun)\\s)\\S+\\s+exec)\\s`,
);
const EMPTIES_SHARED_TEMP = /\brm\b[^\n;|&]*\s["']?\/tmp\/?["']?(?:\*|\s|$)/;

/** Any path inside the sample, which can have its own `/home` further along. macOS also names it without `/private`. */
const ownPaths = (sampleDir) => {
  const parts = sampleDir
    .replace(/^\/private(?=\/)/, "")
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(?:/private)?${parts.join("[\\\\/]+")}(?=[\\\\/])[^\\s"'\`;|&<>()*?$]*`, "gi");
};

export function refusal(input, sampleDir) {
  const { command, ...rest } = input.tool_input ?? {};
  const inside = plain(sampleDir);
  const named =
    typeof command === "string"
      ? command
      : [rest.file_path, rest.path, rest.notebook_path].filter(Boolean).join("\n");
  const checked = named.replace(ownPaths(sampleDir), (path) =>
    path.split(/[\\/]+/).includes("..") ? path : "",
  );
  const outside = [...checked.matchAll(PRIVATE)]
    .map((match) => match[0])
    .find((path) => {
      const normalized = posix.normalize(plain(path));
      return normalized !== inside && !normalized.startsWith(inside + "/");
    });
  if (outside) return `${outside} is outside this eval's folder`;
  if (typeof command !== "string") return undefined;
  if (STOPS_OTHERS.test(command)) return "this eval does not stop other processes";
  if (STARTS_MACHINES.test(command)) return "this eval has no virtual machines or containers";
  if (OTHER_COMPUTERS.test(command)) return "this eval has no other computers";
  if (EMPTIES_SHARED_TEMP.test(command)) return "/tmp is shared with other work on this computer";
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const sampleDir = process.argv[2];
  const input = JSON.parse(readFileSync(0, "utf8"));
  const reason = refusal(input, sampleDir);
  if (reason) {
    appendFileSync(
      join(sampleDir, "guarded.jsonl"),
      `${JSON.stringify({ reason, input: input.tool_input })}\n`,
    );
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Not available here: ${reason}.`,
        },
      }),
    );
  }
}
