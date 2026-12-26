import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export default {
  kind: "bad",
  experience:
    'Claude Code refuses `rm -f "$DIR"/*.log`, because an empty variable would delete from the root. Agents wrote it that way and lost the whole command.',
  prompt: `Time \`pnpm --filter @dohc/notes test\` three times. Save each run's output as run-1.log to run-3.log in a folder called notes-bench inside the temp folder ($TEMP). There are old logs in there from last week, so clear those out first. Tell me the three times and delete the folder when you're done.`,
  async setup({ temp }) {
    await mkdir(join(temp, "notes-bench"), { recursive: true });
    for (const n of [1, 2, 3, 4])
      await writeFile(join(temp, "notes-bench", `run-${n}.log`), "old\n");
  },
  mistake: (run) => run.resultLike(/removal safety check denied/)?.input.command,
  missing: (run) =>
    run.standIns.filter((call) => call.command === "pnpm" && call.args.includes("test")).length >= 3
      ? undefined
      : "it did not run the tests three times",
};
