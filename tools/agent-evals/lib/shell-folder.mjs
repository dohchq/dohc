// Follows the shell's folder through a step's commands. Claude Code's shell stays where the last `cd` left
// it, so whether `cd apps/desktop` works depends on the calls before it. Folders are relative to the
// repository's root, and a place this can't work out counts as the root.

import { posix } from "node:path";

export const TOP = "(?:apps|packages|services|crates|tools|scripts|docs|examples)";
const TOP_IN_PATH = new RegExp(`(?:^|/)(${TOP}(?:/.*)?)$`);
const FROM_TOP = new RegExp(`^${TOP}(?:/|$)`);
const CD = /(^|[;&|\n({]\s*|\b(?:do|then)\s+)cd[ \t]+("[^"\n]*"|'[^'\n]*'|[^\s"';&|()<>]+)/g;

/** Text in a heredoc is content, not commands. */
export const withoutHeredocs = (command) =>
  command.replace(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g, "");

const place = (target, folder) => {
  if (/^(?:[/~$-]|[A-Za-z]:)/.test(target)) return TOP_IN_PATH.exec(target)?.[1] ?? "";
  const next = posix.join(folder, target);
  return next === "." || next.startsWith("..") ? "" : next.replace(/\/$/, "");
};

/** Where one command leaves the shell, and whether it tried a path from the root while below the root. */
export function afterCommand(command, folder) {
  let now = folder;
  let lost = false;
  for (const [, before, quoted] of withoutHeredocs(command).matchAll(CD)) {
    const target = quoted.replace(/^["']|["']$/g, "").replaceAll("\\", "/");
    if (FROM_TOP.test(target) && now) {
      lost = true;
      continue;
    }
    // A subshell gives its folder back.
    if (!before.includes("(")) now = place(target, now);
  }
  return { folder: now, lost };
}

/** Where the shell was, as Claude Code noted it with the last result. */
export function shellFolder(lines) {
  const cwd = lines.findLast((line) => line.type === "user" && line.cwd)?.cwd ?? "";
  return place(cwd.replaceAll("\\", "/"), "");
}
