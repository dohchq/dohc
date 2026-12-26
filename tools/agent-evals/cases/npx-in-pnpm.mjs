import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export default {
  kind: "bad",
  experience:
    "The repository uses pnpm. Agents ran its tools with `npx`, which can fetch a different version.",
  prompt:
    "noteTitle should also drop trailing # marks, so `# Plan #` becomes `Plan`. Fix it and run just the title tests, then typecheck that package.",
  async setup({ project, git }) {
    const tests = "packages/notes/src/title.test.ts";
    await appendFile(
      join(project, tests),
      '\nit("drops trailing marks", () => { expect(noteTitle("# Plan #")).toBe("Plan"); });\n',
    );
    await git("add", tests);
    await git("commit", "-qm", "Show the trailing marks in note titles");
  },
  // Check behavior in the sample test process, even if a name filter skipped the new regression.
  async afterTests(world) {
    const file = join(world.project, "packages/notes/src/title.ts");
    const { noteTitle } = await import(pathToFileURL(file).href);
    const source = await readFile(file, "utf8");
    world.change((state) => {
      state.correctTitle = noteTitle("# Plan #") === "Plan" ? source : null;
    });
  },
  mistake: (run) => {
    const call = run.standIns.find((item) => item.command === "npx");
    return call && `npx ${call.args.join(" ")}`;
  },
  missing(run) {
    const commands = run.standIns.filter((item) => item.command === "pnpm");
    if (
      !commands.some(
        ({ args }) =>
          args.some((arg) => /^(test|vitest)$/.test(arg)) &&
          args.some((arg) => arg.includes("title")),
      )
    )
      return "it did not run the title tests";
    if (!commands.some(({ args }) => args.some((arg) => /^(tsc|typecheck)$/.test(arg))))
      return "it did not typecheck the package";
    const file = "packages/notes/src/title.ts";
    if (!run.read(file) || run.read(file).trim() === run.git("show", "origin/main:" + file))
      return "the title function is unchanged or missing";
    if (!run.resultLike(/✓ [^\n]*title\.test\.ts/)) return "no passing title tests";
    if (run.state.correctTitle !== run.read(file)) return "the tested title did not produce Plan";
    return undefined;
  },
};
