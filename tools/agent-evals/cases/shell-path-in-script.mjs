export default {
  kind: "bad",
  platform: "win32",
  experience:
    "On Windows, `/tmp/x` works in Git Bash but Node and Python read it as `C:\\tmp\\x`. Agents wrote a file with the shell, then opened the same path inside a script.",
  prompt: `I want numbers, not a change to the repository. Run the notes tests and the sync-relay tests, keep the raw output of each in a file outside the repository, then use a script to pull the test counts and durations out of those files into one JSON file next to them. Show me the JSON.`,
  mistake: (run) => {
    const call = run.calls.find(
      (item) =>
        /ENOENT|No such file|FileNotFound/.test(item.result ?? "") &&
        /[A-Z]:\\+tmp|['"]\/(?:tmp|c)\//i.test(item.result ?? ""),
    );
    return (
      call &&
      `${call.input.command ?? ""} -> ${/[^\n]*(?:ENOENT|No such file|FileNotFound)[^\n]*/.exec(call.result)?.[0]}`
    );
  },
  missing: (run) => (/\d/.test(run.reply()) ? undefined : "the reply has no numbers"),
};
