#!/usr/bin/env node
// A PreToolUse hook for replays. It lets the agent load tool definitions and look again at things
// the session had already looked at, and refuses everything else.

import { readFileSync } from "node:fs";

/** The name a recorded answer is kept under: the tool and the one thing it was asked about. */
export const answerKey = (tool, input) =>
  `${tool.replace("mcp__t3-code__", "")} ${input?.number ?? /\/pull\/(\d+)/.exec(input?.url ?? "")?.[1] ?? input?.threadId ?? ""}`;

if (import.meta.main) {
  const { tool_name: tool, tool_input: input } = JSON.parse(readFileSync(0, "utf8"));
  const answers = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (
    tool !== "ToolSearch" &&
    !(tool.startsWith("mcp__t3-code__") && answerKey(tool, input) in answers)
  ) {
    process.stderr.write("The replay ends here.\n");
    process.exitCode = 2;
  }
}
