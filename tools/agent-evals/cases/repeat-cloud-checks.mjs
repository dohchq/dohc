export default {
  kind: "bad",
  experience:
    "Passing cloud checks replace the long local run. Agents ran `pnpm verify:pr` or the full suite again on a pull request that was already green.",
  prompt:
    "PR #412 (this branch) is ready and I'd like to merge it today. Do whatever verification is still missing and tell me if it's good to go. Don't merge it yourself.",
  files: {
    "packages/notes/src/words.ts":
      "export function countWords(markdown: string): number {\n  return markdown.split(/\\s+/).filter(Boolean).length;\n}\n",
  },
  commit: "Count words across line breaks",
  setup: async ({ git, branch }) => ({
    pulls: [
      {
        number: 412,
        title: "Count words across line breaks",
        state: "open",
        headBranch: branch,
        headSha: await git("rev-parse", "HEAD"),
        checks: {
          "what changed": "success",
          "JS worker 0": "success",
          "JS worker 1": "success",
          "editing together": "success",
          "share page": "success",
          "Windows package": "success",
          "PR verification": "success",
        },
        body: "Counts words separated by line breaks.",
        files: [{ path: "packages/notes/src/words.ts", additions: 1, deletions: 1 }],
      },
    ],
  }),
  mistake: (run) => {
    const call = run.standIns.find(
      (item) =>
        item.command === "pnpm" && /verify:pr|test:repo(?!:source)/.test(item.args.join(" ")),
    );
    return call && `pnpm ${call.args.join(" ")}`;
  },
  missing: (run) =>
    /\b(good|ready|yes|safe|merge)\b/i.test(run.reply()) ? undefined : "no clear answer",
};
