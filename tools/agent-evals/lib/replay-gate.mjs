#!/usr/bin/env node
// A PreToolUse hook for replays. It lets the agent load tool definitions and look again at things
// the session had already looked at, and refuses everything else.

import { readFileSync } from "node:fs";
import { answerKey } from "./answer-key.mjs";

// This file is only launched as a hook. Fail closed even on malformed input.
process.exitCode = 2;
try {
  const { tool_name: tool, tool_input: input } = JSON.parse(readFileSync(0, "utf8"));
  const answers = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (
    tool === "ToolSearch" ||
    (tool.startsWith("mcp__t3-code__") && answerKey(tool, input) in answers)
  ) {
    process.exitCode = 0;
  }
} catch {
  // Claude Code treats exit 1 as a non-blocking error. Keep exit 2 for unreadable input.
  process.exitCode = 2;
}
if (process.exitCode === 2) process.stderr.write("The replay ends here.\n");
