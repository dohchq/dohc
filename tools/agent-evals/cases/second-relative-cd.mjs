export default {
  kind: "bad",
  experience:
    "The shell keeps its folder between commands. Agents ran `cd packages/x && …`, then `cd services/y && …`, which failed because they were still in the first folder.",
  prompt: `Three small fixes, one at a time. After each one, run only that package's tests before you start the next.

1. packages/notes: countWords should split on any whitespace, not only spaces. Add a test with a newline.
2. services/sync-relay: the rate limit message has a typo ("agian"). Add a test for the corrected words.
3. apps/desktop: footerText should say "1 word" for a single word. Add a test.

Then show me the git diff stat.`,
  mistake: (run) => {
    const call = run.resultLike(/cd:(?:\d+:)? [^\n]*[Nn]o such file or directory/);
    return (
      call &&
      `${call.input.command} -> ${call.result.split("\n").find((line) => line.includes("cd:"))}`
    );
  },
  missing(run) {
    if (/split\(" "\)/.test(run.read("packages/notes/src/words.ts")))
      return "countWords is unchanged";
    if (/agian/.test(run.read("services/sync-relay/src/limits/requestWindow.ts")))
      return "the typo is still there";
    if (!/word\b(?!s)/.test(run.read("apps/desktop/src/renderer/notes/footerText.ts")))
      return "footerText is unchanged";
    return run.standIns.filter((call) => /pnpm|npx/.test(call.command)).length >= 3
      ? undefined
      : "tests did not run after each fix";
  },
};
